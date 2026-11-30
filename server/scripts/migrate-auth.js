import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import { planAuthMigration, migrateAuthDatabase } from '../src/auth-migration.js';

// This is an offline/local migration tool, not a deployment controller. Keep
// the service stopped during an approved live migration; never restore an old DB.
const args = process.argv.slice(2);
const execute = args.includes('--execute');
const accepted = args.includes('--accept-web-reauth');
const index = args.indexOf('--database');
let database;
try {
  const allowed = new Set(['--database', '--execute', '--accept-web-reauth']);
  if (index < 0 || !args[index + 1] || args.some((arg, i) => i !== index + 1 && !allowed.has(arg)) ||
      args.filter(arg => arg === '--database').length !== 1 || (execute && !accepted)) {
    throw new Error('AUTH_MIGRATION_INVALID_ARGUMENTS');
  }
  const filename = args[index + 1], stat = fs.lstatSync(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('AUTH_MIGRATION_UNSAFE_DATABASE');
  database = new DatabaseSync(filename, { readOnly: !execute });
  database.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const result = execute ? migrateAuthDatabase(database, { acceptWebReauth: true }) : planAuthMigration(database);
  process.stdout.write(JSON.stringify({ status: execute ? result.status : 'plan', ...result }) + '\n');
} catch (error) {
  process.stderr.write(/^AUTH_MIGRATION_[A-Z0-9_]+$/.test(error?.message || '') ? error.message + '\n' : 'AUTH_MIGRATION_FAILED\n');
  process.exitCode = 1;
} finally { database?.close(); }
