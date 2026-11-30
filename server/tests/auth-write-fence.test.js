import test from 'node:test';
import assert from 'node:assert/strict';
import { enterAuthTransaction, authTransactionOpen, runWithAppWriteContext,
  appWriteWasBlocked } from '../src/auth-write-fence.js';

process.env.NODE_ENV='test'; process.env.DATABASE_URL=':memory:';
process.env.ENCRYPTION_SECRET='synthetic-write-fence-secret';
process.env.AWS_EC2_METADATA_DISABLED='true';
const store=await import('../src/db.js');
store.initDatabase();

test('all application write helpers fail before SQLite while auth transaction is open; reads remain available',()=>{
  const release=enterAuthTransaction();
  try {
    assert.equal(authTransactionOpen(),true);
    for(const write of [()=>store.run('INVALID SQL MUST NOT BE PREPARED'),
      ()=>store.db.run('INVALID SQL MUST NOT BE PREPARED'),
      ()=>store.transaction(()=>assert.fail('must not run transaction body')),
      ()=>store.db.transaction(()=>assert.fail('must not run transaction body'))]) {
      assert.throws(write,/AUTH_DB_BUSY/);
    }
    assert.equal(store.queryOne('SELECT COUNT(*) AS n FROM users').n,0);
    assert.deepEqual(store.queryAll('SELECT id FROM users'),[]);
  } finally { release(); }
  assert.equal(authTransactionOpen(),false);
  assert.equal(store.run("INSERT INTO workspaces(id,name,created_at) VALUES('w_after_fence','Synthetic',?)",[new Date().toISOString()]).changes,1);
});
test('queued auth transactions and duplicate cleanup cannot prematurely reopen app writes',()=>{
  const first=enterAuthTransaction(), second=enterAuthTransaction();
  first(); first(); assert.equal(authTransactionOpen(),true);
  second(); second(); assert.equal(authTransactionOpen(),false);
});
test('busy outcome follows only the affected asynchronous request for safe retry classification',async()=>{
  const release=enterAuthTransaction();
  try {
    await runWithAppWriteContext(async()=>{
      assert.equal(appWriteWasBlocked(),false);
      await Promise.resolve();
      assert.throws(()=>store.run('INVALID SQL'),/AUTH_DB_BUSY/);
      assert.equal(appWriteWasBlocked(),true);
    });
    assert.equal(appWriteWasBlocked(),false);
    await runWithAppWriteContext(async()=>assert.equal(appWriteWasBlocked(),false));
  } finally { release(); }
});
