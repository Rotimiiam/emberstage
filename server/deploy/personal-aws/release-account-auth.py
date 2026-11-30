#!/usr/bin/python3
"""Exact guest-only Google/Facebook cutover; explicit finalize, retained rollback.

--execute PAYLOAD_FILE PAYLOAD_SHA256 (stage/snapshot ONLY)
--activate PAYLOAD_SHA256 NEW_RELEASE_SHA256 (after parent isolated staged smoke)
--finalize PAYLOAD_SHA256 NEW_RELEASE_SHA256 (explicit parent verification only)
--rollback PAYLOAD_SHA256 NEW_RELEASE_SHA256

Payload {"files": {name: {"before_sha256": hash/null, "content": text}
or {"before_sha256": hash, "changes": [{"before": text, "after": text}]}}}.
Backend changes must be canonical difflib.SequenceMatcher(None, old.splitlines(
keepends=True), new.splitlines(keepends=True), autojunk=False).get_grouped_opcodes(
n=3) from afa3f31^ -> afa3f31. Each group uses old[first[1]:last[2]] and
new[first[3]:last[4]]; sequential unique replacements.
Full new module/UI bytes are pinned to afa3f31/8645baa. No dependencies installed.
Never replay ambiguous dispatch; all transaction artifacts remain on the guest.
"""
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import resource
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request

OLD = '8674b919daa1abf1651baf142d3133f1ba634cedd84d86a05adc8fc836e44054'
BASE_MANIFEST_SHA256 = '2b13d52201a4625e822eff4f2615784340e885c8982a2807b6193f6713a2b643'
DEPENDENCIES = 'aa140309070baa0789fb9cd71ab968656b32d0756a1632663cd0216340e1b82a'
ACCOUNT, INSTANCE, EIP = '962379336291', 'i-0c84a5d8668e47d8b', '54.166.237.147'
ORIGIN = 'https://account.emberstage.live'
ROOT = Path('/opt/emberstage')
ENV = Path('/etc/emberstage/runtime.env')
STAGING = Path('/etc/emberstage/account-auth-staging')
RECEIPTS = Path('/run/emberstage-account-auth')
RETENTION = ENV.parent / 'account-auth-transactions'  # same filesystem as ENV
DATABASE = Path('/var/lib/emberstage/emberstage.db')
NODE = Path('/opt/node-v24.22.3-linux-x64/bin/node')
PREFIX = 'EMBERSTAGE_ACCOUNT_AUTH_RELEASE_'
PAYLOAD_SHA256 = 'ef70440e60612db5ccb7e6706789cb13b91938a31c66b1a241a5ddd020461658'
CONTENT_HASHES = {
    'server/src/account-auth.js': 'e2c9daf2204f82895110f252066eb2e4ffa83600e6a5867b12e1d3e11d8b33f8',
    'server/public/app.html': 'ced8c6f3919fe3291bdca0bd4ce2cd56dca0042bd9cc1853e426755403aeff59',
    'server/public/app.css': '318f1b812e4b2327e9d88b3081b44f182c4f647e40591495715523ce667b20aa',
    'server/public/app.js': 'd35b6fe02eee5546b15309e2240a6bc746513743ae596e36936cfe5e1ea6464e'}
CHANGE_HASHES = {
    'server/src/config.js': '31caf1c5d86742aafdb55e828156af0546d2e1867048106651d40ce52dae7a12',
    'server/src/db.js': 'af763370d3d895de039a35255d8928985174af1c73a4842619ffc576ad52f8c2',
    'server/src/server.js': '87d7c528db16e44f3a7f57de9fd180d6be8358b91b7f82978465f527f0b37aed'}
BEFORE_HASHES = {
    'server/src/account-auth.js': None,
    'server/src/config.js': 'a3c1a720449dfc77cdf9c73bbb6e28ee624b9b1d6894dc26548bbba6780844d5',
    'server/src/db.js': 'c8fee934fa41ecb1114453e498a095fd8f9148481ba4a9ab1defddf8db417c82',
    'server/src/server.js': 'debd793a994cdb1967ec72ba01d0aede25533b35ed0691275120bc717f23a844',
    'server/public/app.html': '3077c6841c957da7f24743a536d9e59673779c417c7bb90520a2db75a95bd29b',
    'server/public/app.css': '6b4bf2be5d431e7c73551db06277c17364f01c0bbccdf8749b1bb34aa12f95f3',
    'server/public/app.js': '281ccdc415b78e2186538aea7b825e65796753dd6f89b8d18cc90fd08b669222'}
ALLOWED = set(CONTENT_HASHES) | set(CHANGE_HASHES)
CLIENT_IDS = {'google': '743673482671-03qrb6e8s91ltg1inr793nmiqp6j5b20.apps.googleusercontent.com',
              'facebook': '1131786916500340'}
ENV_KEYS = {f'AUTH_{p.upper()}_CLIENT_{s}' for p in CLIENT_IDS for s in ('ID', 'SECRET')}
PROTECTED = ['/etc/nginx/nginx.conf', '/etc/nginx/emberstage-tls.conf',
    '/etc/systemd/system/emberstage.service', '/etc/systemd/system/emberstage.service.d/ses.conf',
    '/etc/systemd/system/emberstage-backup.service', '/etc/systemd/system/emberstage-backup.timer',
    '/usr/local/sbin/emberstage-backup']
TERMINAL = {'finalized_after_explicit_parent_verification', 'rolled_back_live_db_retained',
            'failed_before_mutation'}
ARMED = {'staged_source_verify_required', 'rollback_armed', 'new_code_env_current_rollback_armed',
         'prepared_cutover_verify_required_rollback_armed', 'blocked_reconcile_required'}
MAX = 4 * 1024 * 1024


class Blocked(Exception):
    pass


def require(ok):
    if not ok:
        raise Blocked()  # never include values or subprocess diagnostics


def digest(data):
    return hashlib.sha256(data).hexdigest()


def packed(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


def parse(data):
    def unique(pairs):
        out = {}
        for k, v in pairs:
            require(k not in out)
            out[k] = v
        return out
    result = json.loads(data, object_pairs_hook=unique)
    require(type(result) is dict)
    return result


def safe(path, directory=False, mode=None, missing=False):
    path = Path(path)
    require(path.is_absolute() and '..' not in path.parts)
    for p in [*reversed(path.parents), path]:
        if missing and not os.path.lexists(p):
            continue
        s = p.lstat()
        require(s.st_uid == 0 and not s.st_mode & 0o022)
        require(stat.S_ISDIR(s.st_mode) if p != path or directory else stat.S_ISREG(s.st_mode))
        if p == path:
            require(directory or s.st_nlink == 1)
            require(mode is None or stat.S_IMODE(s.st_mode) == mode)
    return path


def read(path, limit=MAX, mode=None):
    path = safe(path, mode=mode)
    before = path.stat()
    require(before.st_size <= limit)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        require(os.fstat(fd) == before)
        data = os.read(fd, limit + 1)
        require(len(data) <= limit)
        # atime may change; all other identity/content timestamps must remain exact.
        for after in (os.fstat(fd), path.stat()):
            require(all(getattr(before, k) == getattr(after, k) for k in
                ('st_dev', 'st_ino', 'st_uid', 'st_gid', 'st_mode', 'st_nlink', 'st_size', 'st_mtime_ns', 'st_ctime_ns')))
        safe(path, mode=mode)
        return data
    finally:
        os.close(fd)


def metadata(path):
    data = read(path)
    s = Path(path).stat()
    return {'uid': s.st_uid, 'gid': s.st_gid, 'mode': stat.S_IMODE(s.st_mode),
            'mtime_ns': s.st_mtime_ns, 'sha256': digest(data)}


def sync_dir(path):
    fd = os.open(safe(path, directory=True), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_new(path, data, mode=0o600, meta=None):
    path = Path(path)
    safe(path.parent, directory=True)
    require(not os.path.lexists(path))
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    try:
        with os.fdopen(fd, 'wb') as stream:
            stream.write(data); stream.flush()
            os.fchmod(stream.fileno(), mode)
            if meta:
                os.fchown(stream.fileno(), meta['uid'], meta['gid'])
                os.utime(stream.fileno(), ns=(meta['mtime_ns'], meta['mtime_ns']))
            os.fsync(stream.fileno())
    finally:
        sync_dir(path.parent)
    if meta:
        require(metadata(path) == meta)


def atomic_env(data, stage, meta):
    safe(ENV, mode=0o600)
    require(ENV.parent.stat().st_dev == Path(stage).parent.stat().st_dev)
    write_new(stage, data, meta['mode'], meta)
    os.replace(stage, ENV)
    sync_dir(ENV.parent)
    require(metadata(ENV) == meta)


def record(journal, state, phase):
    require(phase in ARMED | TERMINAL | {'validated_before_backup'})
    state['phase'] = phase
    # Atomic durable journal updates: crash leaves an old conservative phase.
    stage = journal.parent / 'journal.next'
    write_new(stage, packed(state))
    safe(journal, mode=0o600)
    os.replace(stage, journal)
    sync_dir(journal.parent)


def current():
    safe(ROOT, directory=True)
    p = ROOT / 'current'
    s = p.lstat()
    require(stat.S_ISLNK(s.st_mode) and s.st_uid == 0)
    value = os.readlink(p)
    require(re.fullmatch(r'releases/[a-f0-9]{64}', value))
    return value.removeprefix('releases/')


def replace_current(target, label):
    require(current() in (OLD, target))
    safe(ROOT / 'releases' / target, directory=True)
    stage = ROOT / label
    require(not os.path.lexists(stage))
    os.symlink('releases/' + target, stage)
    os.replace(stage, ROOT / 'current')
    sync_dir(ROOT)
    require(current() == target)


def manifest(data):
    out = {}
    for line in data.decode('ascii').splitlines():
        require(re.fullmatch(r'[a-f0-9]{64}  [A-Za-z0-9_./-]+', line))
        h, name = line.split('  ')
        require(not name.startswith('/') and all(p not in ('', '.', '..') for p in name.split('/')))
        require(name not in out and name != 'SHA256SUMS')
        out[name] = h
    require(len(out) in (29, 30))
    return out


def dependency_inventory(release):
    root = safe(release / 'server/node_modules', directory=True)
    entries = []
    # Path-component ordering, NOT string ordering: matches installed canonical pin.
    for p in sorted([root, *root.rglob('*')]):
        s = p.lstat()
        directory = stat.S_ISDIR(s.st_mode)
        safe(p, directory=directory)
        entries.append({'path': str(p.relative_to(release)), 'kind': 'dir' if directory else 'file',
            'mode': stat.S_IMODE(s.st_mode), 'sha256': None if directory else digest(read(p, 16 * MAX))})
    require(digest(packed(entries)) == DEPENDENCIES)
    return entries


def load_release(release, expected_manifest=None):
    safe(release, directory=True)
    raw = read(release / 'SHA256SUMS')
    if expected_manifest:
        require(digest(raw) == expected_manifest)
    expected = manifest(raw)
    deps = dependency_inventory(release)
    files = set()
    for p in release.rglob('*'):
        directory = stat.S_ISDIR(p.lstat().st_mode)
        safe(p, directory=directory)
        if not directory:
            files.add(str(p.relative_to(release)))
    require(files == set(expected) | {'SHA256SUMS'} | {d['path'] for d in deps if d['kind'] == 'file'})
    content = {n: read(release / n) for n in expected}
    require(all(digest(content[n]) == h for n, h in expected.items()))
    return content


def apply_payload(old, payload):
    require(set(payload) == {'files'} and type(payload['files']) is dict)
    require(set(payload['files']) == ALLOWED)
    result = dict(old)
    for name, spec in payload['files'].items():
        original = old.get(name)
        require(type(spec) is dict)
        require(spec.get('before_sha256') == (digest(original) if original is not None else None))
        require(spec['before_sha256'] == BEFORE_HASHES[name])
        require((original is None) == (name == 'server/src/account-auth.js'))
        if name in CONTENT_HASHES:
            require(set(spec) == {'before_sha256', 'content'} and type(spec['content']) is str)
            replacement = spec['content'].encode()
            require(digest(replacement) == CONTENT_HASHES[name])
        else:
            require(set(spec) == {'before_sha256', 'changes'} and type(spec['changes']) is list)
            require(digest(packed(spec['changes'])) == CHANGE_HASHES[name])
            replacement = original
            for change in spec['changes']:
                require(set(change) == {'before', 'after'})
                before, after = change['before'].encode(), change['after'].encode()
                require(before and replacement.count(before) == 1)
                replacement = replacement.replace(before, after, 1)
        require(len(replacement) <= MAX)
        result[name] = replacement
    require(set(result) == set(old) | {'server/src/account-auth.js'})
    require(all(result[n] == b for n, b in old.items() if n not in ALLOWED))
    return result


def archive_bytes(content):
    sums = ''.join(f'{digest(b)}  {n}\n' for n, b in sorted(content.items())).encode()
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode='w') as archive:
        for name, data in sorted({**content, 'SHA256SUMS': sums}.items()):
            info = tarfile.TarInfo(name)
            info.size, info.mode = len(data), 0o644
            archive.addfile(info, io.BytesIO(data))
    return output.getvalue(), sums


def env_values(data):
    require(type(data) is bytes and len(data) <= MAX and b'\x00' not in data)
    values, positions = {}, {}
    lines = data.decode('ascii').splitlines(keepends=True)
    require(all(line.endswith('\n') for line in lines))  # never modify an unrelated final line
    for i, line in enumerate(lines):
        body = line.removesuffix('\n').removesuffix('\r')
        require(all(32 <= ord(c) <= 126 for c in body))
        if not body or body.startswith('#'):
            continue
        match = re.fullmatch(r'([A-Z][A-Z0-9_]*)=(.*)', body)
        require(match)
        key, value = match.groups()
        require(key not in values)
        if value.startswith(('"', "'")):
            require(len(value) >= 2 and value[-1] == value[0])
            value = value[1:-1]
        else:
            require(not any(c.isspace() for c in value))
        require(not any(c in value for c in ('\\', '"', "'", '`')))
        values[key], positions[key] = value, i
    require(values.get('APP_BASE_URL') == ORIGIN and values.get('DATABASE_URL') == str(DATABASE))
    require(values.get('NODE_ENV') == 'production' and values.get('ENCRYPTION_SECRET'))
    require(values.get('SES_REGION') == 'us-east-1' and values.get('SES_FROM_EMAIL') == 'noreply@emberstage.live')
    require(values.get('AUTH_FACEBOOK_API_VERSION', 'v25.0') == 'v25.0')
    require(not any(v for k, v in values.items() if k.startswith('AUTH_TWITCH')))
    # Legacy Google routes must remain disabled even on rollback.
    require(not any(values.get(k) for k in ('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI')))
    return values, positions, lines


def staged_credentials():
    safe(STAGING, directory=True, mode=0o700)
    result = {}
    for provider, client in CLIENT_IDS.items():
        operation = safe(RECEIPTS / provider, directory=True, mode=0o700)
        require(read(operation / 'consumed', mode=0o600) == b'CONSUMED\n')
        require(read(operation / 'outcome', mode=0o600) == b'STAGED\n')
        require(not any(os.path.lexists(operation / n) for n in ('key.pem', 'state.json')))
        pair = parse(read(STAGING / (provider + '.json'), 1024, 0o600))
        require(set(pair) == {'clientId', 'secret'} and pair['clientId'] == client)
        require(type(pair['secret']) is str)
        pattern = r'GOCSPX-[A-Za-z0-9_-]{16,96}' if provider == 'google' else r'[0-9a-f]{32}'
        require(re.fullmatch(pattern, pair['secret']))
        result['AUTH_' + provider.upper() + '_CLIENT_ID'] = client
        result['AUTH_' + provider.upper() + '_CLIENT_SECRET'] = pair['secret']
    return result


def merge_env(data, credentials):
    require(set(credentials) == ENV_KEYS)
    _, positions, lines = env_values(data)
    for key, value in sorted(credentials.items()):
        require(type(value) is str and re.fullmatch(r'[A-Za-z0-9_.-]+', value))
        ending = '\r\n' if key in positions and lines[positions[key]].endswith('\r\n') else '\n'
        line = f'{key}={value}{ending}'
        if key in positions:
            lines[positions[key]] = line
        else:
            lines.append(line)
    result = ''.join(lines).encode()
    old_values = env_values(data)[0]
    new_values = env_values(result)[0]
    require({k: v for k, v in old_values.items() if k not in ENV_KEYS} ==
            {k: v for k, v in new_values.items() if k not in ENV_KEYS})
    return result


def command(args):
    r = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=60, env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C', 'HOME': '/root'})
    require(r.returncode == 0)
    return r.stdout


def opener():
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            raise Blocked()
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())


def identity_proof():
    def request(path, token=None):
        headers = {'X-aws-ec2-metadata-token': token} if token else {'X-aws-ec2-metadata-token-ttl-seconds': '60'}
        req = urllib.request.Request('http://169.254.169.254/latest/' + path,
            method='GET' if token else 'PUT', headers=headers)
        with opener().open(req, timeout=5) as r:
            require(r.status == 200)
            data = r.read(16385); require(len(data) <= 16384)
            return data
    token = request('api/token').decode('ascii')
    require(token and '\n' not in token and '\r' not in token)
    identity = parse(request('dynamic/instance-identity/document', token))
    require(identity.get('instanceId') == INSTANCE and identity.get('accountId') == ACCOUNT
            and identity.get('region') == 'us-east-1')
    require(request('meta-data/public-ipv4', token).decode().strip() == EIP)


def fetch(url):
    with opener().open(url, timeout=5) as r:
        data = r.read(MAX + 1); require(len(data) <= MAX)
        return r.status, data


def protected():
    paths = set(PROTECTED)
    dropins = safe('/etc/systemd/system/emberstage.service.d', directory=True)
    for p in dropins.rglob('*'):
        safe(p, directory=p.is_dir())
        if p.is_file():
            paths.add(str(p))
    return {n: metadata(n) for n in sorted(paths)}


def database_identity():
    # DB is deliberately service-owned; no links/hardlinks or unsafe ancestors.
    for p in [DATABASE, *DATABASE.parents]:
        s = p.lstat()
        require(not stat.S_ISLNK(s.st_mode) and not s.st_mode & 0o022)
        require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 if p == DATABASE else stat.S_ISDIR(s.st_mode))
        require(s.st_uid == 0 if p not in (DATABASE, DATABASE.parent) else True)
    s = DATABASE.stat()
    for suffix in ('-wal', '-shm'):
        p = Path(str(DATABASE) + suffix)
        if os.path.lexists(p):
            info = p.lstat()
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == s.st_uid)
    return [s.st_dev, s.st_ino]


def schema_snapshot():
    database_identity()
    with sqlite3.connect('file:' + str(DATABASE) + '?mode=ro', uri=True) as db:
        require(db.execute('PRAGMA integrity_check').fetchone() == ('ok',))
        return [list(row) for row in db.execute("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")]


def verify_migration(before):
    old = {row[1]: row for row in before}
    new = {row[1]: row for row in schema_snapshot()}
    require(all(new.get(n) == row for n, row in old.items()))
    require(set(new) - set(old) == {'account_identities', 'account_auth_states'})
    require(all(new[n][0] == 'table' for n in set(new) - set(old)))


def rollback_accounts_safe():
    # Pending social sessions already obey OLD's email gate. Verified Google
    # sessions retain only previously authorized access. Empty password hashes
    # cannot pass OLD verifyPassword; no legacy Google identities are written.
    database_identity()
    with sqlite3.connect('file:' + str(DATABASE) + '?mode=ro', uri=True) as db:
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        require('users' in tables)
        if 'account_identities' not in tables:
            return
        unsafe = db.execute("""SELECT COUNT(*) FROM account_identities a LEFT JOIN users u ON u.id=a.user_id
            WHERE u.id IS NULL OR u.has_password IS NULL OR u.has_password != 0
            OR u.password_hash IS NULL OR u.password_hash != ''
            OR u.email_verification_required IS NULL OR u.email_verification_required != 1
            OR a.provider NOT IN ('google','facebook')""").fetchone()[0]
        require(unsafe == 0)


def service_stopped():
    output = command(['/usr/bin/systemctl', 'show', 'emberstage', '--property=ActiveState',
        '--property=SubState', '--property=MainPID', '--property=ControlPID', '--property=ControlGroup'])
    pairs = [line.split('=', 1) for line in output.decode('ascii').splitlines()]
    require(len(pairs) == 5 and len({p[0] for p in pairs}) == 5)
    fields = dict(pairs)
    require(fields == {'ActiveState': 'inactive', 'SubState': 'dead', 'MainPID': '0',
        'ControlPID': '0', 'ControlGroup': fields.get('ControlGroup')})
    require(fields['ControlGroup'] in ('', '/system.slice/emberstage.service'))
    safe('/sys/fs/cgroup/cgroup.controllers')
    group = Path('/sys/fs/cgroup/system.slice/emberstage.service')
    if os.path.lexists(group):
        safe(group, directory=True)
        for directory in [group, *(p for p in group.rglob('*') if p.is_dir())]:
            safe(directory, directory=True)
            for name in ('cgroup.procs', 'cgroup.threads'):
                require(not read(directory / name).strip())
        require(dict(line.split() for line in read(group / 'cgroup.events').decode().splitlines()).get('populated') == '0')


def stop_service():
    command(['/usr/bin/systemctl', 'stop', 'emberstage'])
    service_stopped()  # uncertain stop means NO old-env/code mutation or restart


def health(state, active):
    ready = False
    for _ in range(30):
        try:
            ready = fetch('http://127.0.0.1:3000/api/auth/config')[0] == 200
        except (OSError, urllib.error.URLError):
            pass
        if ready:
            break
        time.sleep(0.5)
    require(ready)
    command(['/usr/bin/systemctl', 'is-active', 'emberstage'])
    for origin in ('http://127.0.0.1:3000', ORIGIN):
        status, body = fetch(origin + '/api/auth/config')
        auth = parse(body); require(status == 200)
        if active:
            require(all(auth.get(p) == {'enabled': p != 'twitch', 'startUrl': f'/api/auth/{p}/start',
                'signupUrl': f'/api/auth/{p}/start?intent=signup'} for p in ('google', 'facebook', 'twitch')))
            require({k: v for k, v in auth.items() if k not in ('google', 'facebook', 'twitch')} ==
                    {k: v for k, v in state['old_auth'].items() if k != 'google'})
        else:
            require(auth == state['old_auth'])
        status, body = fetch(origin + '/api/billing/plan')
        require(status == 200 and parse(body) == state['old_billing'])
        for route, name in {'/app': 'server/public/app.html', '/app/app.css': 'server/public/app.css',
                            '/app/app.js': 'server/public/app.js'}.items():
            status, body = fetch(origin + route)
            require(status == 200 and digest(body) == state['new_manifest' if active else 'old_manifest'][name])


def verify_state(state, active):
    require(protected() == state['protected'] and database_identity() == state['database_identity'])
    require(metadata(ENV) == state['new_env_metadata' if active else 'old_env_metadata'])
    require(metadata(RETENTION / state['payload_sha256'] / 'runtime.env.rollback') == state['old_env_metadata'])
    if active:
        values = env_values(read(ENV, mode=0o600))[0]
        require(all(values.get(k) == v for k, v in staged_credentials().items()))


def rollback(journal, state):
    try:
        stop_service()
        require(current() in (OLD, state['new_release']))
        require(protected() == state['protected'] and database_identity() == state['database_identity'])
        old = load_release(ROOT / 'releases' / OLD, BASE_MANIFEST_SHA256)
        backup = journal.parent / 'runtime.env.rollback'
        require(metadata(backup) == state['old_env_metadata'])
        rollback_accounts_safe()
        service_stopped()
        require(metadata(ENV) in (state['old_env_metadata'], state['new_env_metadata']))
        if metadata(ENV) != state['old_env_metadata']:
            atomic_env(read(backup, mode=0o600), journal.parent / 'env.restore', state['old_env_metadata'])
        if current() != OLD:
            # Explicitly admit exactly the recorded new link for rollback.
            require(current() == state['new_release'])
            stage = ROOT / ('.account-rollback-' + state['payload_sha256'])
            require(not os.path.lexists(stage))
            os.symlink('releases/' + OLD, stage); os.replace(stage, ROOT / 'current'); sync_dir(ROOT)
        require(current() == OLD)
        verify_state(state, False)
        service_stopped()
        command(['/usr/bin/systemctl', 'start', 'emberstage'])
        health(state, False)
        verify_state(state, False)
        schema_snapshot()  # retained current DB, never restored
        record(journal, state, 'rolled_back_live_db_retained')
        print(PREFIX + 'ROLLED_BACK_LIVE_DB_RETAINED', flush=True)
        return True
    except BaseException:
        # If an old startup/health proof fails, stop again; never leave an
        # unverified old process intentionally running. Stop uncertainty is BLOCK.
        try:
            stop_service()
        except BaseException:
            pass
        try:
            record(journal, state, 'blocked_reconcile_required')
        except BaseException:
            pass
        print(PREFIX + 'ROLLBACK_BLOCK_RECONCILE_REQUIRED', flush=True)
        return False


def no_armed_transactions():
    safe(RETENTION, directory=True, mode=0o700)
    for work in RETENTION.iterdir():
        require(re.fullmatch('[a-f0-9]{64}', work.name))
        safe(work, directory=True, mode=0o700)
        previous = parse(read(work / 'journal.json', mode=0o600))
        require(previous.get('payload_sha256') == work.name and previous.get('phase') in TERMINAL)
        require(previous.get('old_release') == OLD and re.fullmatch('[a-f0-9]{64}', previous.get('new_release', '')))
        require({'protected', 'database_identity', 'old_env_metadata', 'new_env_metadata',
                 'old_auth', 'old_billing', 'schema_before', 'old_manifest', 'new_manifest'} <= set(previous))
        require(all(type(previous[k]) is dict for k in ('protected', 'old_env_metadata',
                'new_env_metadata', 'old_auth', 'old_billing', 'old_manifest', 'new_manifest')))
        # Missing/partial/pre-arm state is never interpreted as safe to replay.


def execute(payload_path, payload_hash):
    raw = read(payload_path, 16 * MAX)
    require(digest(raw) == payload_hash == PAYLOAD_SHA256 and current() == OLD)
    if not os.path.lexists(RETENTION):
        safe(RETENTION.parent, directory=True)
        RETENTION.mkdir(mode=0o700); sync_dir(RETENTION.parent)
    no_armed_transactions()
    old = load_release(ROOT / 'releases' / OLD, BASE_MANIFEST_SHA256)
    require('account_identities' not in {row[1] for row in schema_snapshot()})
    content = apply_payload(old, parse(raw))
    archive, sums = archive_bytes(content)
    new = digest(archive); require(new != OLD)
    original = read(ENV, mode=0o600)
    credentials = staged_credentials()
    merged = merge_env(original, credentials)
    old_meta = metadata(ENV); require(old_meta['uid'] == old_meta['gid'] == 0)
    new_meta = {**old_meta, 'sha256': digest(merged)}
    require(command([str(safe(NODE)), '--version']).strip() == b'v24.22.3')
    unit = read('/etc/systemd/system/emberstage.service').splitlines()
    require(all(line in unit for line in (
        b'WorkingDirectory=/opt/emberstage/current/server',
        b'EnvironmentFile=/etc/emberstage/runtime.env',
        b'ExecStart=/opt/node-v24.22.3-linux-x64/bin/node src/index.js',
        b'StandardOutput=null', b'StandardError=null')))
    status, body = fetch('http://127.0.0.1:3000/api/auth/config')
    auth = parse(body)
    require(status == 200 and auth.get('google', {}).get('enabled') is False
        and auth.get('auth0', {}).get('enabled') is False
        and auth.get('emailVerification') == {'required': True, 'available': True})
    status, body = fetch('http://127.0.0.1:3000/api/billing/plan'); billing = parse(body)
    require(status == 200)
    work = RETENTION / payload_hash
    require(not os.path.lexists(work)); work.mkdir(mode=0o700); sync_dir(RETENTION)
    journal = work / 'journal.json'; write_new(journal, b'{}')
    state = {'old_release': OLD, 'new_release': new, 'payload_sha256': payload_hash,
        'protected': protected(), 'database_identity': database_identity(),
        'original_env_identity': [ENV.stat().st_dev, ENV.stat().st_ino],
        'old_env_metadata': old_meta, 'new_env_metadata': new_meta,
        'old_auth': auth, 'old_billing': billing, 'schema_before': schema_snapshot(),
        'old_manifest': {n: digest(b) for n, b in old.items()},
        'new_manifest': {n: digest(b) for n, b in content.items()}}
    try:
        record(journal, state, 'validated_before_backup')
        require(command(['/usr/local/sbin/emberstage-backup']) == b'EMBERSTAGE_BACKUP_VERIFIED\n')
        print(PREFIX + 'BACKUP_VERIFIED', flush=True)
        write_new(work / 'payload.json', raw)
        write_new(work / 'release.tar', archive)
        write_new(work / 'runtime.env.rollback', original, meta=old_meta)
        require(work.stat().st_dev == ENV.stat().st_dev)
        target = ROOT / 'releases' / new
        safe(target.parent, directory=True); require(not os.path.lexists(target))
        target.mkdir(mode=0o755)
        for name, data in {**content, 'SHA256SUMS': sums}.items():
            p = target / name
            p.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
            write_new(p, data, 0o644)
        for p in [target, *(p for p in target.rglob('*') if p.is_dir())]:
            p.chmod(0o755); sync_dir(p)
        shutil.copytree(ROOT / 'releases' / OLD / 'server/node_modules', target / 'server/node_modules',
            symlinks=False, copy_function=shutil.copy2)
        require(load_release(target) == content)
        for name in ALLOWED:
            if name.endswith('.js'):
                command([str(NODE), '--check', str(target / name)])
        require(load_release(ROOT / 'releases' / OLD, BASE_MANIFEST_SHA256) == old)
        require(staged_credentials() == credentials and current() == OLD)
        verify_state(state, False)
        record(journal, state, 'staged_source_verify_required')
        print(PREFIX + 'STAGED_SOURCE_VERIFY_REQUIRED', flush=True)
        print(PREFIX + 'NEW_RELEASE_SHA256=' + new, flush=True)
        return 0
    except BaseException:
        try:
            record(journal, state, 'failed_before_mutation')
        except BaseException:
            pass
        print(PREFIX + 'FAILED_BEFORE_MUTATION', flush=True)
        return 1


def finish(action, payload_hash, new):
    work = safe(RETENTION / payload_hash, directory=True, mode=0o700)
    journal = work / 'journal.json'
    state = parse(read(journal, mode=0o600))
    require(state.get('old_release') == OLD and state.get('new_release') == new
        and state.get('payload_sha256') == payload_hash == PAYLOAD_SHA256)
    if action == '--rollback':
        require(state.get('phase') in ARMED)
    else:
        require(state.get('phase') == ('staged_source_verify_required' if action == '--activate'
                else 'prepared_cutover_verify_required_rollback_armed'))
    if action == '--rollback':
        # Rollback works even if staged new-code artifacts are incomplete.
        return 0 if rollback(journal, state) else 1
    armed = action == '--finalize'
    try:
        raw = read(work / 'payload.json', 16 * MAX); require(digest(raw) == payload_hash)
        old = load_release(ROOT / 'releases' / OLD, BASE_MANIFEST_SHA256)
        content = apply_payload(old, parse(raw))
        archive, _ = archive_bytes(content)
        require(digest(archive) == new and read(work / 'release.tar', 32 * MAX) == archive)
        require(load_release(ROOT / 'releases' / new) == content)
        if action == '--activate':
            # This explicit command asserts parent completed isolated staged
            # no-network DB-in-memory smoke. No automatic activation in execute.
            require(current() == OLD)
            verify_state(state, False)
            require([ENV.stat().st_dev, ENV.stat().st_ino] == state['original_env_identity'])
            require(schema_snapshot() == state['schema_before'])
            original = read(work / 'runtime.env.rollback', mode=0o600)
            merged = merge_env(original, staged_credentials())
            require(digest(merged) == state['new_env_metadata']['sha256'])
            # Memory fence before durable record protects signals during fsync.
            armed = True
            record(journal, state, 'rollback_armed')
            stop_service()
            atomic_env(merged, work / 'env.stage', state['new_env_metadata'])
            replace_current(new, '.account-stage-' + payload_hash)
            record(journal, state, 'new_code_env_current_rollback_armed')
            command(['/usr/bin/systemctl', 'start', 'emberstage'])
            health(state, True)
            verify_migration(state['schema_before'])
            require(load_release(ROOT / 'releases' / new) == content)
            verify_state(state, True)
            record(journal, state, 'prepared_cutover_verify_required_rollback_armed')
            print(PREFIX + 'SOURCE_AND_DEPENDENCIES_EXACT', flush=True)
            print(PREFIX + 'DB_SECRET_UNRELATED_CONFIG_PRESERVED', flush=True)
            print(PREFIX + 'PREPARED_CUTOVER_VERIFY_REQUIRED', flush=True)
            return 0
        require(current() == new)
        verify_state(state, True); health(state, True); verify_migration(state['schema_before'])
        record(journal, state, 'finalized_after_explicit_parent_verification')
        print(PREFIX + 'FINALIZED', flush=True)
        return 0
    except BaseException:
        if armed:
            rollback(journal, state)
        else:
            print(PREFIX + 'BLOCK_RECONCILE_REQUIRED', flush=True)
        return 1


def signal_stop(signum, frame):
    raise Blocked()


def main(args=None):
    args = sys.argv[1:] if args is None else args
    try:
        require(len(args) == 3 and args[0] in ('--execute', '--activate', '--finalize', '--rollback'))
        require(sys.platform == 'linux' and os.getuid() == os.geteuid() == 0)
        require(re.fullmatch('[a-f0-9]{64}', args[2]))
        if args[0] != '--execute':
            require(re.fullmatch('[a-f0-9]{64}', args[1]))
        os.umask(0o077); resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(sig, signal_stop)
        identity_proof()
        lock = Path('/run/emberstage-static-release.lock')
        if not os.path.lexists(lock):
            write_new(lock, b'')
        safe(lock, mode=0o600)
        with lock.open('r+b') as stream:
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return execute(args[1], args[2]) if args[0] == '--execute' else finish(*args)
    except BaseException:
        print(PREFIX + 'BLOCK_RECONCILE_REQUIRED', flush=True)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
