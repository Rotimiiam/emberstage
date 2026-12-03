import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { Kysely } from 'kysely';
import { kyselyAdapter } from '@better-auth/kysely-adapter';
import { NodeSqliteDialect } from '@better-auth/kysely-adapter/node-sqlite-dialect';
import { hashPassword } from 'better-auth/crypto';
import { enterAuthTransaction, authTransactionOpen } from './auth-write-fence.js';

// This wraps the PUBLIC adapter transaction/create boundary. It does not replace
// the framework's schema mapper, password lifecycle, OAuth or session internals.
export function createProvisionedAuthDatabase({ filename, connection: injectedConnection,
  reserveVerification, verificationAvailable = () => false, sendVerification = async () => false }) {
  const connection = injectedConnection || new DatabaseSync(filename);
  connection.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0;');
  if (!injectedConnection && filename !== ':memory:') connection.exec('PRAGMA journal_mode=WAL;');
  const kysely = new Kysely({ dialect: new NodeSqliteDialect({ database: connection }) });
  const nativeFactory = kyselyAdapter(kysely, { type: 'sqlite', transaction: true });
  const requests = new AsyncLocalStorage();

  function provision(user) {
    const request = requests.getStore();
    if (!request) throw new Error('AUTH_PROVISIONING_REQUIRED');
    const stored = connection.prepare('SELECT * FROM users WHERE id=?').get(user.id);
    if (!stored) throw new Error('AUTH_PROVISIONING_REQUIRED');
    const verified = stored.auth_email_verified === 1;
    if (!verified && (!verificationAvailable() || typeof reserveVerification !== 'function')) {
      request.businessError = 'VERIFICATION_EMAIL_UNAVAILABLE';
      throw new Error('VERIFICATION_EMAIL_UNAVAILABLE');
    }
    const workspaceName = request.workspaceName || `${stored.email.split('@')[0]}'s Workspace`;
    if (!workspaceName || workspaceName.length > 128) throw new Error('AUTH_REQUEST_DENIED');
    const workspaceId = `w_${crypto.randomBytes(24).toString('hex')}`;
    const now = new Date().toISOString();
    connection.prepare('INSERT INTO workspaces(id,name,created_at,slug) VALUES (?,?,?,?)')
      .run(workspaceId, workspaceName, now, workspaceId);
    connection.prepare(`INSERT INTO memberships(workspace_id,user_id,role,id,created_at)
      VALUES (?,?,'owner',?,?)`).run(workspaceId, user.id, `mem_${workspaceId}_${user.id}`, now);
    let token = null;
    if (!verified) {
      try { token = reserveVerification(user.id, connection); }
      catch (error) {
        if (['VERIFICATION_EMAIL_UNAVAILABLE', 'VERIFICATION_EMAIL_RATE_LIMITED'].includes(error?.message)) {
          request.businessError = error.message;
          throw new Error(request.businessError);
        }
        throw error;
      }
    }
    connection.prepare('INSERT INTO audit_records(id,workspace_id,user_id,action,details,created_at) VALUES (?,?,?,?,?,?)')
      .run(`aud_${crypto.randomBytes(24).toString('hex')}`, workspaceId, user.id, 'auth.register', '{}', now);
    const result = { userId: user.id, email: stored.email, token,
      workspace: { id: workspaceId, name: workspaceName }, committed: false };
    request.provisioned.push(result);
    return result;
  }

  const database = options => {
    const adapter = nativeFactory(options);
    const nativeRootCreate = adapter.create.bind(adapter);
    adapter.create = args => {
      if (args.model === 'user') throw new Error('AUTH_TRANSACTION_REQUIRED');
      return nativeRootCreate(args);
    };
    const nativeTransaction = adapter.transaction.bind(adapter);
    adapter.transaction = async callback => {
      const release = enterAuthTransaction();
      const pending = [];
      try {
        const result = await nativeTransaction(async transaction => {
          const nativeCreate = transaction.create.bind(transaction);
          transaction.create = async args => {
            const created = await nativeCreate(args);
            if (args.model === 'user') pending.push(provision(created));
            if (args.model === 'account' && args.data.providerId === 'credential') {
              connection.prepare('UPDATE users SET has_password=1 WHERE id=?').run(args.data.userId);
            }
            return created;
          };
          return callback(transaction);
        });
        for (const item of pending) item.committed = true;
        return result;
      } finally { release(); }
    };
    return adapter;
  };

  return {
    connection, database,
    // Prehash before invoking the mapped framework request. Its password hook
    // never performs scrypt while holding the shared SQLite writer fence.
    async passwordHash(password) {
      const request = requests.getStore();
      if (request?.passwordHash && request.password === password) return request.passwordHash;
      if (authTransactionOpen()) throw new Error('AUTH_PASSWORD_PREHASH_REQUIRED');
      return hashPassword(password);
    },
    async runRequest({ password, workspaceName } = {}, action) {
      const request = { password, workspaceName, provisioned: [], passwordHash: password === undefined ? null : await hashPassword(password) };
      return requests.run(request, async () => {
        let response;
        try { response = await action(); }
        catch (error) { if (!request.businessError) throw error; }
        for (const item of request.provisioned) {
          if (!item.committed || !item.token) continue;
          try { item.verificationEmailSent = await sendVerification(item.email, item.token); }
          catch { item.verificationEmailSent = false; }
        }
        return { response, businessError: request.businessError, provisioned: request.provisioned.filter(item => item.committed) };
      });
    },
    async close() { await kysely.destroy(); },
  };
}
