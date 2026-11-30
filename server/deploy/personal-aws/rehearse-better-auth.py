#!/usr/bin/python3
"""One-shot guest-only rehearsal; root receipt is minted only after real probes.

CLI: rehearse-better-auth.py CONTROLLER_PATH PAYLOAD_SHA NEW_RELEASE_SHA
No activation, service operation, provider request or production DB write.
An existing guest directory, timeout or ambiguous dispatch is never replayed.
"""
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import resource
import signal
import sqlite3
import stat
import subprocess
import sys

NODE_MARKER = b'EMBERSTAGE_GUEST_NODE_PASS\n'
NAMESPACE_MARKER = b'EMBERSTAGE_GUEST_NAMESPACE_PASS\n'
MAX_OUTPUT = 4096
TRANSPORT_TEST_SHA256 = 'a58ac5d513255e90a86c11432014305acad40f232c96847f4a310807be81bed9'
TRANSPORT_IMPORT = b"'../src/provider-transport.js'"


class RehearsalBlocked(Exception):
    pass


def require(ok):
    if not ok:
        raise RehearsalBlocked()


def bootstrap_safe(path):
    path = Path(path)
    require(path.is_absolute() and '..' not in path.parts)
    for p in [*reversed(path.parents), path]:
        s = p.lstat()
        require(s.st_uid == 0 and not s.st_mode & 0o022)
        require(stat.S_ISDIR(s.st_mode) if p != path else stat.S_ISREG(s.st_mode) and s.st_nlink == 1)
    return path


def controller(path):
    path = bootstrap_safe(path)
    spec = importlib.util.spec_from_file_location('guest_release_better_auth', path)
    module = importlib.util.module_from_spec(spec)
    # Do not create a pycache in the private controller tree.
    sys.dont_write_bytecode = True
    spec.loader.exec_module(module)
    return module


def clean_env(c, uid_seed):
    return {'PATH': str(c.NODE.parent) + ':/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C',
        'HOME': '/var/lib/emberstage/probe', 'AWS_EC2_METADATA_DISABLED': 'true',
        'NODE_ENV': 'production', 'APP_BASE_URL': c.ORIGIN, 'DATABASE_URL': str(c.DATABASE),
        'AUTH_SECRET': 'synthetic-auth-rehearsal-00000000000000000000000000000000',
        'ENCRYPTION_SECRET': 'distinct-synthetic-encryption-rehearsal-only',
        'AUTH_GOOGLE_CLIENT_ID': 'synthetic-google-client', 'AUTH_GOOGLE_CLIENT_SECRET': 'synthetic-google-secret',
        'AUTH_FACEBOOK_CLIENT_ID': 'synthetic-facebook-client', 'AUTH_FACEBOOK_CLIENT_SECRET': 'synthetic-facebook-secret',
        'AUTH_FACEBOOK_API_VERSION': 'v25.0', 'AUTH_TWITCH_CLIENT_ID': '', 'AUTH_TWITCH_CLIENT_SECRET': '',
        'SES_REGION': 'us-east-1', 'SES_FROM_EMAIL': 'rehearsal-sender@example.invalid',
        'REHEARSAL_SEED_ID': uid_seed}


def run(args, *, input=None, env=None, timeout=90):
    # New process group is owned by this dispatch. Termination/timeout kills the
    # group, including unshare's fork child; partial artifacts stay retained.
    process = subprocess.Popen(args, stdin=subprocess.PIPE if input is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env or {
            'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C', 'AWS_EC2_METADATA_DISABLED': 'true'},
        start_new_session=True, cwd='/')
    try:
        output, _ = process.communicate(input=input, timeout=timeout)
        require(process.returncode == 0 and len(output) <= MAX_OUTPUT)
        return output
    except BaseException:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()
        raise


def namespaces():
    return {name: os.stat('/proc/self/ns/' + name).st_ino for name in ('mnt', 'net', 'pid')}


def namespace_guard(c, launch):
    require(os.getuid() == os.geteuid() == 0 and os.getpid() == 1)
    actual = namespaces()
    require(set(launch['parent_namespaces']) == set(actual))
    require(all(actual[name] != launch['parent_namespaces'][name] for name in actual))
    # --mount-proc must provide a proc mount for this PID namespace, not a bind
    # of the host's proc. PID1 and the differing pid namespace are both required.
    mounts = Path('/proc/self/mountinfo').read_text().splitlines()
    require(any(line.split()[4] == '/proc' and line.split(' - ', 1)[1].split()[0] == 'proc' for line in mounts))
    require(all(not any(field.startswith(('shared:', 'master:')) for field in line.split(' - ', 1)[0].split()[6:])
        for line in mounts))
    require(Path('/proc/1/ns/pid').stat().st_ino == actual['pid'])
    routes = Path('/proc/net/route').read_text().splitlines()
    # Fresh namespaces can have no IPv4 FIB/header until loopback is raised.
    # Both empty and header-only mean no routes; never admit a route row.
    require(not routes or (len(routes) == 1 and routes[0].split() ==
        ['Iface', 'Destination', 'Gateway', 'Flags', 'RefCnt', 'Use', 'Metric',
         'Mask', 'MTU', 'Window', 'IRTT']))
    require([line.split(':', 1)[0].strip() for line in Path('/proc/net/dev').read_text().splitlines()
        if ':' in line] == ['lo'])
    identity = c.database_identity()
    require(identity == launch['clone_identity'] and identity != c.DB_IDENTITY)
    cfg = c.ENV.parent.stat()
    require([cfg.st_dev, cfg.st_ino] == launch['fake_config_identity'])
    require(c.DATABASE.stat().st_uid == launch['uid'] and stat.S_IMODE(c.DATABASE.stat().st_mode) == 0o600)
    require(c.DATABASE.stat().st_nlink == 1)


NODE_COMMON = r'''
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
console.log=console.info=console.warn=console.error=console.debug=()=>{};
const [oldServer,newServer,phase] = process.argv.slice(2);
const seedId=process.env.REHEARSAL_SEED_ID;
const seedEmail=seedId+'@example.invalid';
const password='Synthetic-rehearsal-password-0001!';
const dbpath=process.env.DATABASE_URL;
const root='/var/lib/emberstage/probe';
const mod=(server,name)=>import(pathToFileURL(server+'/src/'+name+'.js').href);
function privateJSON(name,data) {
  fs.writeFileSync(root+'/'+name,JSON.stringify(data),{mode:0o600,flag:'wx'});
}
async function request(server,method,url,body,cookie='',extra={}) {
  const encoded=body===undefined?'':JSON.stringify(body);
  const req=Readable.from(encoded?[Buffer.from(encoded)]:[]);
  req.method=method; req.url=url;
  req.headers={host:'account.emberstage.live',origin:process.env.APP_BASE_URL,
    'content-type':'application/json','content-length':String(Buffer.byteLength(encoded)),
    'user-agent':'synthetic-guest-rehearsal','sec-fetch-site':'same-origin',cookie,...extra};
  req.socket={encrypted:true,remoteAddress:'127.0.0.1'};
  const res=new EventEmitter();
  res.headers={}; res.statusCode=200; res.chunks=[]; res.writableEnded=false;
  res.setHeader=(name,value)=>{res.headers[name.toLowerCase()]=value;};
  res.getHeader=name=>res.headers[name.toLowerCase()];
  res.writeHead=(code,headers={})=>{res.statusCode=code; for(const [k,v] of Object.entries(headers)) res.setHeader(k,v); return res;};
  res.write=data=>{if(data)res.chunks.push(Buffer.from(data));return true;};
  res.end=data=>{res.write(data);res.writableEnded=true;res.emit('finish');};
  await server.handleRequest(req,res);
  assert.equal(res.writableEnded,true);
  const bytes=Buffer.concat(res.chunks).toString();
  let json; try {json=JSON.parse(bytes);} catch {}
  return {status:res.statusCode,headers:res.headers,json};
}
function cookies(response) {
  const set=response.headers['set-cookie'];
  return (Array.isArray(set)?set:[set]).filter(Boolean).map(v=>v.split(';',1)[0]).join('; ');
}
function csrf(cookie) {
  const token=/(?:^|; )_csrf=([^;]+)/.exec(cookie)?.[1];
  assert.ok(token); return token;
}
const open=()=>new DatabaseSync(dbpath);
try {
'''

NODE_SEED = r'''
  const {hashPassword}=await mod(oldServer,'crypto-utils');
  const db=open(); db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
  const now=new Date().toISOString();
  db.prepare(`INSERT INTO users(id,email,password_hash,has_password,email_verification_required,email_verified_at,created_at)
    VALUES(?,?,?,1,0,NULL,?)`).run(seedId,seedEmail,hashPassword(password),now);
  db.prepare('INSERT INTO workspaces(id,name,created_at) VALUES(?,?,?)').run(seedId+'-workspace','Synthetic guest only',now);
  db.prepare("INSERT INTO memberships(workspace_id,user_id,role) VALUES(?,?,'owner')").run(seedId+'-workspace',seedId);
  db.exec('COMMIT'); db.close();
'''

NODE_OLD = r'''
  const server=await mod(oldServer,'server');
  const login=await request(server,'POST','/api/auth/login',{email:seedEmail,password});
  assert.equal(login.status,200);
  const cookie=cookies(login);
  assert.match(cookie,/(?:^|; )session_id=/);
  const me=await request(server,'GET','/api/auth/me',undefined,cookie);
  assert.equal(me.status,200); assert.equal(me.json.user.id,seedId);
  assert.equal(me.json.user.emailVerificationRequired,false); assert.equal(me.json.user.emailVerified,false);
  const workspaces=await request(server,'GET','/api/workspaces',undefined,cookie);
  assert.equal(workspaces.status,200); assert.ok(workspaces.json.workspaces.some(w=>w.id===seedId+'-workspace'));
  const db=open();
  const user=db.prepare('SELECT email_verification_required,email_verified_at FROM users WHERE id=?').get(seedId);
  assert.equal(user.email_verification_required,0); assert.equal(user.email_verified_at,null);
  db.close(); privateJSON('old-cookie.json',{cookie});
'''

NODE_NEW = r'''
  // The only substituted application dependency is the staged mailer's send.
  // It captures a synthetic verification link without credential resolution.
  const {mailer}=await mod(newServer,'ses-mailer');
  const sent=[];
  mailer.send=async ({to,link})=>{assert.equal(to,seedId+'-signup@example.invalid');sent.push(link);};
  const server=await mod(newServer,'server');
  const oldCookie=JSON.parse(fs.readFileSync(root+'/old-cookie.json','utf8')).cookie;
  assert.equal((await request(server,'GET','/api/auth/me',undefined,oldCookie)).status,401);
  const initial=open(); initial.exec('DELETE FROM web_sessions'); initial.close();
  const login=await request(server,'POST','/api/auth/login',{email:seedEmail,password});
  assert.equal(login.status,200);
  const cookie=cookies(login); assert.match(cookie,/(?:^|; )__Secure-session_id=/);
  const secure=(Array.isArray(login.headers['set-cookie'])?login.headers['set-cookie']:[login.headers['set-cookie']])
    .find(v=>v.startsWith('__Secure-session_id='));
  assert.match(secure,/; Secure/); assert.match(secure,/; HttpOnly/); assert.match(secure,/; SameSite=Lax/i);
  const me=await request(server,'GET','/api/auth/me',undefined,cookie);
  assert.equal(me.status,200);assert.equal(me.json.user.id,seedId);
  assert.equal(me.json.user.emailVerificationRequired,false);assert.equal(me.json.user.emailVerified,false);
  const workspaces=await request(server,'GET','/api/workspaces',undefined,cookie);
  assert.equal(workspaces.status,200);assert.ok(workspaces.json.workspaces.some(w=>w.id===seedId+'-workspace'));
  assert.equal((await request(server,'POST','/api/auth/logout',{},cookie)).status,403);
  assert.equal((await request(server,'POST','/api/auth/logout',{},cookie,{'x-csrf-token':csrf(cookie)})).status,200);
  assert.equal((await request(server,'GET','/api/auth/me',undefined,cookie)).status,401);
  const cfg=await request(server,'GET','/api/auth/config'); assert.equal(cfg.status,200);
  assert.equal(cfg.json.google.enabled,true);assert.equal(cfg.json.facebook.enabled,true);assert.equal(cfg.json.twitch.enabled,false);
  assert.deepEqual(cfg.json.emailVerification,{required:true,available:true});
  assert.equal((await request(server,'GET','/api/auth/me')).status,401);
  assert.equal((await request(server,'GET','/api/auth/google/start',undefined,'',{'sec-fetch-site':'cross-site'})).status,403);
  for (const provider of ['google','facebook']) {
    const start=await request(server,'GET','/api/auth/'+provider+'/start');assert.equal(start.status,302);
    const auth=new URL(start.headers.location);
    assert.equal(auth.origin,provider==='google'?'https://accounts.google.com':'https://www.facebook.com');
    assert.equal(auth.searchParams.get('client_id'),'synthetic-'+provider+'-client');
    assert.equal(auth.searchParams.get('redirect_uri'),process.env.APP_BASE_URL+'/api/auth/callback/'+provider);
    assert.ok(auth.searchParams.get('state'));
    if(provider==='google') {assert.equal(auth.searchParams.get('code_challenge_method'),'S256');
      assert.ok(auth.searchParams.get('code_challenge'));assert.ok(auth.searchParams.get('nonce'));}
  }
  assert.equal((await request(server,'GET','/api/auth/twitch/start')).status,503);
  const signup=await request(server,'POST','/api/auth/register',{
    email:seedId+'-signup@example.invalid',password,workspaceName:'Synthetic signed signup'});
  assert.equal(signup.status,201);assert.equal(signup.json.verificationEmailSent,true);
  const pendingCookie=cookies(signup);const pendingCSRF=csrf(pendingCookie);
  const pending=await request(server,'GET','/api/auth/me',undefined,pendingCookie);
  assert.equal(pending.status,200);assert.equal(pending.json.user.emailVerificationRequired,true);
  const newId=pending.json.user.id;assert.notEqual(newId,seedId);
  const db=open();
  const memberships=db.prepare("SELECT workspace_id FROM memberships WHERE user_id=? AND role='owner'").all(newId);
  assert.equal(memberships.length,1);const workspaceId=memberships[0].workspace_id;
  assert.ok(db.prepare('SELECT id FROM workspaces WHERE id=?').get(workspaceId));
  assert.equal(db.prepare("SELECT count(*) AS n FROM auth_accounts WHERE user_id=? AND provider_id='credential'").get(newId).n,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM auth_sessions WHERE user_id=?').get(newId).n,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM email_verifications WHERE user_id=?').get(newId).n,1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM email_send_attempts WHERE user_id=?').get(newId).n,1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_records WHERE user_id=? AND action='auth.register'").get(newId).n,1);
  db.close();
  assert.equal((await request(server,'GET','/api/workspaces',undefined,pendingCookie)).status,403);
  assert.equal((await request(server,'GET','/api/workspaces/'+workspaceId+'/devices',undefined,pendingCookie)).status,403);
  assert.equal(sent.length,1);const link=new URL(sent[0]);assert.equal(link.origin,process.env.APP_BASE_URL);
  const token=new URLSearchParams(link.hash.slice(1)).get('verify-email');assert.match(token,/^[a-f0-9]{64}$/);
  assert.equal((await request(server,'GET','/api/auth/verify-email?token='+token,undefined,pendingCookie)).status,404);
  assert.equal((await request(server,'POST','/api/auth/verify-email',{token},pendingCookie)).status,403);
  const header={'x-csrf-token':pendingCSRF};
  assert.equal((await request(server,'POST','/api/auth/verify-email',{token:'0'.repeat(64)},pendingCookie,header)).status,400);
  assert.equal((await request(server,'POST','/api/auth/verify-email',{token},pendingCookie,header)).status,200);
  assert.equal((await request(server,'GET','/api/auth/me',undefined,pendingCookie)).status,401);
  const fresh=await request(server,'POST','/api/auth/login',{email:seedId+'-signup@example.invalid',password});
  assert.equal(fresh.status,200);const freshCookie=cookies(fresh);
  const verified=await request(server,'GET','/api/auth/me',undefined,freshCookie);
  assert.equal(verified.status,200);assert.equal(verified.json.user.id,newId);
  assert.equal(verified.json.user.emailVerificationRequired,false);assert.equal(verified.json.user.emailVerified,true);
  assert.equal((await request(server,'GET','/api/workspaces',undefined,freshCookie)).status,200);
  assert.equal((await request(server,'POST','/api/auth/verify-email',{token},freshCookie,{'x-csrf-token':csrf(freshCookie)})).status,400);
  privateJSON('new-outcome.json',{result:'PASS',legacy_login:true,unsigned_cookie_denied:true,
    csrf:true,provider_starts:true,pending_gates:true,confirmation:true,signup_atomic:true});
'''

NODE_END = r'''
  process.stdout.write('EMBERSTAGE_GUEST_NODE_PASS\n');process.exit(0);
} catch { process.exit(1); }
'''


def probe(c, launch, phase):
    code = NODE_COMMON + {'seed': NODE_SEED, 'old': NODE_OLD, 'new': NODE_NEW}[phase] + NODE_END
    args = ['/usr/bin/setpriv', '--reuid=' + str(launch['uid']), '--regid=' + str(launch['gid']),
        '--clear-groups', '--no-new-privs', '--', str(c.NODE), '--input-type=module', '-',
        str(c.ROOT / 'releases' / c.OLD / 'server'),
        str(c.ROOT / 'releases' / launch['new_release'] / 'server'), phase]
    require(run(args, input=code.encode(), env=clean_env(c, launch['seed_id'])) == NODE_MARKER)


def clone_backup(c, destination):
    c.write_new(destination, b'')
    with c.db_open(c.DATABASE) as db, sqlite3.connect(destination) as backup:
        c.db_preflight(db)
        db.backup(backup)
        c.db_integrity(backup)
    with destination.open('rb') as stream:
        os.fsync(stream.fileno())
    c.sync_dir(destination.parent)
    return c.digest(c.read(destination, c.MAX_DB, 0o600))


def adapt_transport_test(c, source, new):
    require(c.digest(source) == TRANSPORT_TEST_SHA256 and source.count(TRANSPORT_IMPORT) == 1)
    module = str(c.ROOT / 'releases' / new / 'server/src/provider-transport.js').encode()
    require(b"'" not in module and b'\n' not in module)
    replacement = b"'" + module + b"'"
    adapted = source.replace(TRANSPORT_IMPORT, replacement, 1)
    require(adapted.replace(replacement, TRANSPORT_IMPORT, 1) == source)
    return adapted


def transport_proof(c, launch, guest):
    # Check namespace/PID/private-proc/bind guards AGAIN immediately before
    # enabling only loopback. There is no external interface or route admission.
    namespace_guard(c, launch)
    candidates = (Path('/usr/sbin/ip'), Path('/usr/bin/ip'))
    ip = None
    for candidate in candidates:
        if os.path.lexists(candidate):
            resolved = candidate.resolve()
            require(resolved in candidates)
            ip = c.safe(resolved)
            break
    require(ip is not None)
    run([str(ip), 'link', 'set', 'lo', 'up'])
    namespace_guard(c, launch)
    source = c.read(guest / 'transport.source.js', mode=0o600)
    adapted = adapt_transport_test(c, source, launch['new_release'])
    probe = c.DATABASE.parent / 'probe'
    require(probe.stat().st_uid == launch['uid'] and stat.S_IMODE(probe.stat().st_mode) == 0o700)
    target = probe / 'transport.test.mjs'
    fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as stream:
        stream.write(adapted)
        os.fchmod(stream.fileno(), 0o600)
        os.fchown(stream.fileno(), launch['uid'], launch['gid'])
        stream.flush()
        os.fsync(stream.fileno())
    require(target.read_bytes() == adapted and target.stat().st_uid == launch['uid'])
    # The unchanged public test also imports 'undici'. Resolve it from the exact
    # staged dependency tree, not a host/global install or an edited import.
    deps = probe / 'node_modules'
    deps.mkdir(mode=0o700)
    run(['/usr/bin/mount', '--bind', str(c.ROOT / 'releases' / launch['new_release'] / 'server/node_modules'), str(deps)])
    output = run(['/usr/bin/setpriv', '--reuid=' + str(launch['uid']), '--regid=' + str(launch['gid']),
        '--clear-groups', '--no-new-privs', '--', str(c.NODE), '--test', '--test-reporter=dot', str(target)],
        env=clean_env(c, launch['seed_id']), timeout=90)
    require(b''.join(output.split()) == b'.' * 12)


def namespace_child(c, launch, guest):
    # This runs as PID1 only inside the freshly created namespaces.
    require(os.getuid() == os.geteuid() == 0)
    run(['/usr/bin/mount', '--make-rprivate', '/'])
    # The retained work lives underneath /etc/emberstage, which will be shadowed.
    # Keep a namespace-only root-private mount before covering that ancestor;
    # never keep an inherited host-directory FD/cwd in service-owned processes.
    c.safe('/mnt', directory=True)
    run(['/usr/bin/mount', '--bind', str(guest), '/mnt'])
    guest = c.safe('/mnt', directory=True, mode=0o700)
    run(['/usr/bin/mount', '--bind', str(guest / 'data'), str(c.DATABASE.parent)])
    run(['/usr/bin/mount', '--bind', str(guest / 'config'), str(c.ENV.parent)])
    namespace_guard(c, launch)
    require([c.DATABASE.stat().st_dev, c.DATABASE.stat().st_ino] != c.DB_IDENTITY)
    transport_proof(c, launch, guest)
    probe(c, launch, 'seed')
    original = guest / 'fixture-original.db'
    backup_sha = clone_backup(c, original)
    with c.db_open(original) as db:
        before = c.preserved_snapshot(db)
        ids = c.packed(c.user_ids(db))
        accounts = db.execute('SELECT COUNT(*) FROM users WHERE has_password != 0').fetchone()[0]
    c.write_new(guest / 'users.original.json', ids)
    fixture_state = {'final_backup_sha256': backup_sha, 'original_users_sha256': c.digest(ids),
        'migration_started': True}
    # The exact controller helper expects this backup name; retain both names as
    # separate root600 files, not a hardlink or a writable service-owned backup.
    c.write_new(guest / 'database.final.db', c.read(original, c.MAX_DB, 0o600))
    result = run(['/usr/bin/setpriv', '--reuid=' + str(launch['uid']), '--regid=' + str(launch['gid']),
        '--clear-groups', '--no-new-privs', '--', str(c.NODE),
        str(c.ROOT / 'releases' / launch['new_release'] / 'server/scripts/migrate-auth.js'),
        '--database', str(c.DATABASE), '--execute', '--accept-web-reauth'],
        env=clean_env(c, launch['seed_id']))
    require(c.parse(result).get('status') == 'migrated')
    with c.db_open(c.DATABASE, False) as db:
        require(c.preserved_snapshot(db, {n: v['columns'] for n, v in before.items()}) == before)
        require(db.execute('SELECT COUNT(*) FROM auth_migration').fetchone() == (1,))
        require(db.execute("SELECT COUNT(*) FROM auth_accounts WHERE provider_id='credential'").fetchone() == (accounts,))
        require(db.execute("""SELECT COUNT(*) FROM users u WHERE u.has_password != 0
            AND NOT EXISTS (SELECT 1 FROM auth_accounts a WHERE a.user_id=u.id
                AND a.provider_id='credential' AND a.account_id=u.id
                AND a.password='emberstage-v1:' || u.password_hash)""").fetchone() == (0,))
        require(db.execute("""SELECT COUNT(*) FROM account_identities i WHERE NOT EXISTS (
            SELECT 1 FROM auth_accounts a WHERE a.user_id=i.user_id
                AND a.provider_id=i.provider AND a.account_id=i.subject)""").fetchone() == (0,))
        require(c.user_ids(db) == json.loads(ids))
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('BEGIN IMMEDIATE')
        db.execute('DELETE FROM web_sessions')
        db.commit()
        require(db.execute('SELECT COUNT(*) FROM web_sessions').fetchone() == (0,))
    probe(c, launch, 'old')
    c.rollback_users_safe(guest, fixture_state)  # actual helper, clone DB only
    probe(c, launch, 'new')
    with c.db_open(c.DATABASE) as db:
        columns = {'device_sessions': before['device_sessions']['columns']}
        require(c.preserved_snapshot(db, columns)['device_sessions'] == before['device_sessions'])
        require(db.execute('SELECT COUNT(*) FROM web_sessions').fetchone() == (0,))
        require(len(set(c.user_ids(db)) - set(json.loads(ids))) == 1)
    require(c.digest(c.read(guest / 'database.final.db', c.MAX_DB, 0o600)) == backup_sha)
    require(c.read(guest / 'users.original.json', mode=0o600) == ids)
    blocked = False
    try:
        c.rollback_users_safe(guest, fixture_state)
    except c.Blocked:
        blocked = True
    require(blocked)
    c.write_new(guest / 'namespace-outcome.json', c.packed({'result': 'PASS',
        'isolation': isolation(launch['uid']), 'checks': checks()}))
    print(NAMESPACE_MARKER.decode().strip(), flush=True)


def isolation(uid):
    return {'network_namespace': True, 'mount_namespace': True, 'pid_namespace': True,
        'private_proc': True, 'mount_make_rprivate': True, 'fake_config_bound': True,
        'clone_db_bound': True, 'service_uid': uid, 'clean_environment': True}


def checks():
    return {'migration': True, 'legacy_rows_preserved': True, 'device_sessions_preserved': True,
        'legacy_web_sessions_revoked': True, 'old_code_retained_db': True,
        'google_facebook_enabled': True, 'twitch_disabled': True, 'ses_required_available': True,
        'anonymous_me_401': True, 'new_user_rollback_block': True, 'provider_transport_bounds': True}


def host_binding(c):
    # Hash-only inspection; never parse or copy the host's real runtime secrets.
    require(c.current() == c.OLD)
    database = {}
    for suffix in ('', '-wal'):
        path = Path(str(c.DATABASE) + suffix)
        if not os.path.lexists(path):
            require(suffix == '-wal')
            database[suffix] = None
            continue
        before = path.lstat()
        require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1 and not before.st_mode & 0o022
            and before.st_size <= c.MAX_DB and before.st_uid == c.DATABASE.stat().st_uid)
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        try:
            require(os.fstat(fd) == before)
            sha = hashlib.sha256()
            with os.fdopen(fd, 'rb', closefd=False) as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b''):
                    sha.update(block)
            keys = ('st_dev', 'st_ino', 'st_size', 'st_mtime_ns', 'st_ctime_ns', 'st_uid', 'st_gid', 'st_mode', 'st_nlink')
            identity = [getattr(before, key) for key in keys]
            require(identity == [getattr(os.fstat(fd), key) for key in keys]
                == [getattr(path.lstat(), key) for key in keys])
            database[suffix] = {'identity': identity, 'sha256': sha.hexdigest()}
        finally:
            os.close(fd)
    return {'current': c.current(), 'protected': c.protected(), 'database_identity': c.database_identity(),
        'database': database,
        'env': c.metadata(c.ENV), 'env_identity': [c.ENV.stat().st_dev, c.ENV.stat().st_ino]}


def load_bound_state(c, path, payload, new):
    c.pins_ready()
    require(re.fullmatch('[a-f0-9]{64}', payload) and re.fullmatch('[a-f0-9]{64}', new))
    require(payload == c.PAYLOAD_SHA256)
    work = c.safe(c.RETENTION / payload, directory=True, mode=0o700)
    state = c.parse(c.read(work / 'journal.json', mode=0o600))
    require(state.get('phase') == 'staged_guest_rehearsal_required' and state.get('old_release') == c.OLD
        and state.get('payload_sha256') == payload and state.get('new_release') == new)
    require(state.get('controller_sha256') == c.digest(c.read(path)))
    require(c.digest(c.read(Path(__file__).absolute())) == c.REHEARSAL_RUNNER_SHA256)
    require(c.database_identity() == c.DB_IDENTITY == state['database_identity'])
    require(c.protected() == state['protected'] and c.metadata(c.ENV) == state['old_env_metadata'])
    require([c.ENV.stat().st_dev, c.ENV.stat().st_ino] == state['original_env_identity'])
    require(c.read(work / 'fence', mode=0o600) == state['fence'].encode())
    require(c.digest(c.read(work / 'database.stage.db', c.MAX_DB, 0o600)) == state['stage_backup_sha256'])
    require(c.digest(c.read(work / 'database.rehearsal.db', c.MAX_DB, 0o600)) == state['clone_sha256'])
    require(c.digest(c.read(work / 'payload.json', 16 * c.MAX)) == payload)
    old = c.load_release(c.ROOT / 'releases' / c.OLD, c.DEPENDENCIES, c.BASE_MANIFEST_SHA256)
    content = c.apply_payload(old, c.parse(c.read(work / 'payload.json', 16 * c.MAX)))
    archive, sums = c.archive_bytes(content)
    require(c.digest(archive) == new and c.read(work / 'release.tar', 32 * c.MAX) == archive)
    require(c.digest(sums) == state['new_manifest_sha256'])
    require(c.load_release(c.ROOT / 'releases' / new, c.NEW_DEPENDENCIES) == content)
    # No ambient .env or npm config may provide keys to clean-environment probes.
    require(all(not os.path.lexists(c.ROOT / 'releases' / release / 'server' / name)
        for release in (c.OLD, new) for name in ('.env', '.npmrc')))
    c.no_armed_transactions(exclude=work / 'journal.json')
    return work, state


def mint_receipt(c, work, state, outcome):
    require(outcome == {'result': 'PASS', 'isolation': isolation(state['service_uid']), 'checks': checks()})
    receipt = {'bindings': c.receipt_bindings(state), **outcome}
    target = work / 'rehearsal-parent.receipt.json'
    raw = c.packed(receipt)
    c.write_new(target, raw)
    sha = c.digest(raw)
    c.validate_receipt(state, target, sha)
    return target, sha


def execute(c, path, payload, new):
    work, state = load_bound_state(c, path, payload, new)
    before = host_binding(c)
    guest = work / 'guest'
    require(not os.path.lexists(guest) and not os.path.lexists(work / 'rehearsal-parent.receipt.json'))
    guest.mkdir(mode=0o700)
    c.sync_dir(work)  # immediately retained one-shot fence before any child
    # Public sidecar only; source hash is checked before mount shadowing and the
    # exact bytes are retained root600 for the isolated child.
    sidecar = Path(__file__).absolute().with_name('provider-transport.test.js')
    transport_source = c.read(sidecar)
    require(c.digest(transport_source) == TRANSPORT_TEST_SHA256)
    c.write_new(guest / 'transport.source.js', transport_source)
    uid = int(run(['/usr/bin/id', '-u', 'emberstage']).strip())
    gid = int(run(['/usr/bin/id', '-g', 'emberstage']).strip())
    require(uid == state['service_uid'] and uid > 0 and gid > 0)
    require(run([str(c.NODE), '--version']).strip() == b'v24.22.3')
    data = guest / 'data'
    data.mkdir(mode=0o750)
    data.chmod(0o750)  # root's private umask must not silently turn this into 700
    c.write_new(data / c.DATABASE.name, c.read(work / 'database.rehearsal.db', c.MAX_DB, 0o600))
    require(c.digest(c.read(data / c.DATABASE.name, c.MAX_DB, 0o600)) == state['clone_sha256'])
    (data / 'probe').mkdir(mode=0o700)
    for p in (data / c.DATABASE.name, data / 'probe', data):
        os.chown(p, uid, gid)
    config = guest / 'config'
    config.mkdir(mode=0o700)
    synthetic = clean_env(c, 'rehearsal_legacy_' + state['fence'][:24])
    c.write_new(config / c.ENV.name, ''.join(k + '=' + v + '\n' for k, v in sorted(synthetic.items())).encode())
    launch = {'uid': uid, 'gid': gid, 'seed_id': synthetic['REHEARSAL_SEED_ID'],
        'new_release': new, 'parent_namespaces': namespaces(),
        'clone_identity': [(data / c.DATABASE.name).stat().st_dev, (data / c.DATABASE.name).stat().st_ino],
        'fake_config_identity': [config.stat().st_dev, config.stat().st_ino]}
    require(launch['clone_identity'] != c.DB_IDENTITY)
    c.write_new(guest / 'launch.json', c.packed(launch))
    require(run(['/usr/bin/unshare', '--mount', '--net', '--pid', '--fork', '--mount-proc', '--',
        '/usr/bin/python3', str(Path(__file__).absolute()), '--namespace', str(path),
        str(guest)], timeout=240) == NAMESPACE_MARKER)
    # Both original staged SQLite artifacts remain private and byte-exact. The
    # live service/code/env/protected configuration have never been switched.
    require(host_binding(c) == before)
    _, latest = load_bound_state(c, path, payload, new)
    require(latest == state)
    outcome = c.parse(c.read(guest / 'namespace-outcome.json', mode=0o600))
    target, sha = mint_receipt(c, work, state, outcome)
    print('EMBERSTAGE_BETTER_AUTH_REHEARSAL_PASS', flush=True)
    print('RECEIPT_SHA256=' + sha, flush=True)
    print('RECEIPT_PATH=' + str(target), flush=True)
    return 0


def interrupted(signum, frame):
    raise RehearsalBlocked()


def main(args=None):
    args = sys.argv[1:] if args is None else args
    try:
        require(sys.platform == 'linux' and os.getuid() == os.geteuid() == 0)
        require(len(args) == 3)
        os.umask(0o077)
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, interrupted)
        if args[0] == '--namespace':
            c = controller(args[1])
            guest = c.safe(args[2], directory=True, mode=0o700)
            launch = c.parse(c.read(guest / 'launch.json', mode=0o600))
            namespace_child(c, launch, guest)
            return 0
        path = bootstrap_safe(args[0])
        c = controller(path)
        c.identity_proof()
        lock = c.safe('/run/emberstage-static-release.lock', mode=0o600)
        with lock.open('r+b') as stream:
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return execute(c, path, args[1], args[2])
    except BaseException:
        print('EMBERSTAGE_BETTER_AUTH_REHEARSAL_BLOCK_RECONCILE_REQUIRED', flush=True)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
