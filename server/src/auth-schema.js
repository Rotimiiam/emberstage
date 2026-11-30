// Fixed schema for the pinned Better Auth release. Never run its generic
// migrator against the application's populated users table.
export const AUTH_FRAMEWORK_VERSION = '1.7.29';
export const AUTH_SCHEMA_VERSION = 1;
export const LEGACY_PASSWORD_PREFIX = 'emberstage-v1:';

export const authModels = {
  user: {
    modelName: 'users',
    fields: { name: 'auth_name', email: 'auth_email', emailVerified: 'auth_email_verified',
      image: 'auth_image', createdAt: 'created_at', updatedAt: 'auth_updated_at' },
    additionalFields: {
      legacyEmail: { type: 'string', fieldName: 'email', required: false, input: false, returned: false },
      legacyPasswordHash: { type: 'string', fieldName: 'password_hash', defaultValue: '', input: false, returned: false },
      hasPassword: { type: 'number', fieldName: 'has_password', defaultValue: 0, input: false, returned: false },
      verificationRequired: { type: 'number', fieldName: 'email_verification_required', defaultValue: 1, input: false, returned: false },
      verifiedAt: { type: 'date', fieldName: 'email_verified_at', required: false, input: false, returned: false }
    }
  },
  session: {
    modelName: 'auth_sessions',
    fields: { userId: 'user_id', expiresAt: 'expires_at', createdAt: 'created_at',
      updatedAt: 'updated_at', ipAddress: 'ip_address', userAgent: 'user_agent' },
    additionalFields: { csrfSecret: { type: 'string', fieldName: 'csrf_secret', required: true, input: false, returned: false } }
  },
  account: {
    modelName: 'auth_accounts',
    fields: { userId: 'user_id', accountId: 'account_id', providerId: 'provider_id',
      accessToken: 'access_token', refreshToken: 'refresh_token', idToken: 'id_token',
      accessTokenExpiresAt: 'access_token_expires_at', refreshTokenExpiresAt: 'refresh_token_expires_at',
      createdAt: 'created_at', updatedAt: 'updated_at' },
    additionalFields: { issuer: { type: 'string', fieldName: 'issuer', required: true, input: false, returned: false } }
  },
  verification: {
    modelName: 'auth_verifications',
    fields: { expiresAt: 'expires_at', createdAt: 'created_at', updatedAt: 'updated_at' }
  }
};

export function createAuthSchema(connection) {
  const columns = new Set(connection.prepare('PRAGMA table_info(users)').all().map(c => c.name));
  for (const definition of ['auth_name TEXT', 'auth_email TEXT',
    'auth_email_verified INTEGER NOT NULL DEFAULT 0', 'auth_image TEXT', 'auth_updated_at TEXT']) {
    if (!columns.has(definition.split(' ')[0])) connection.exec(`ALTER TABLE users ADD COLUMN ${definition}`);
  }
  connection.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_auth_email ON users(auth_email);
    CREATE TABLE IF NOT EXISTS auth_accounts (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL, provider_id TEXT NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      issuer TEXT NOT NULL, password TEXT, scope TEXT,
      access_token TEXT, refresh_token TEXT, id_token TEXT,
      access_token_expires_at TEXT, refresh_token_expires_at TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(provider_id, account_id),
      CHECK(access_token IS NULL AND refresh_token IS NULL AND id_token IS NULL),
      CHECK(provider_id = 'credential' OR password IS NULL)
    );
    CREATE INDEX IF NOT EXISTS idx_auth_accounts_user ON auth_accounts(user_id);
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      csrf_secret TEXT NOT NULL, expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      ip_address TEXT, user_agent TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
    CREATE TABLE IF NOT EXISTS auth_verifications (
      id TEXT PRIMARY KEY, identifier TEXT NOT NULL, value TEXT NOT NULL,
      expires_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_auth_verifications_identifier ON auth_verifications(identifier);
    CREATE TABLE IF NOT EXISTS auth_migration (
      id INTEGER PRIMARY KEY CHECK(id = 1), schema_version INTEGER NOT NULL,
      framework_version TEXT NOT NULL, migrated_at TEXT NOT NULL,
      legacy_digest TEXT NOT NULL, session_cutover TEXT NOT NULL CHECK(session_cutover = 'web-reauth')
    );
  `);
}

export function assertAuthReady(connection) {
  try {
    const row = connection.prepare('SELECT * FROM auth_migration WHERE id=1').get();
    if (row?.schema_version !== AUTH_SCHEMA_VERSION || row?.framework_version !== AUTH_FRAMEWORK_VERSION ||
        row?.session_cutover !== 'web-reauth' || connection.prepare(`SELECT id FROM users WHERE
          auth_email IS NULL OR auth_name IS NULL OR auth_updated_at IS NULL LIMIT 1`).get()) {
      throw new Error();
    }
  } catch { throw new Error('AUTH_MIGRATION_REQUIRED'); }
}
