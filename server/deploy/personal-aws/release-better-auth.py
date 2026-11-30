#!/usr/bin/python3
"""Host-bound, stage-only Better Auth migration; never restore a database.

--execute PAYLOAD_FILE PAYLOAD_SHA
--activate PAYLOAD_SHA RELEASE_SHA RECEIPT_FILE RECEIPT_SHA
--finalize PAYLOAD_SHA RELEASE_SHA
--rollback PAYLOAD_SHA RELEASE_SHA

All artifacts stay on the guest. Pending/ambiguous journals require reconciliation,
not replay. Final source/dependency/rehearsal pins must be populated before use.
"""
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import resource
import secrets
import signal
import sqlite3
import stat
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request

OLD = '331b7d81702d272e03b94e458076ab67b4495992daceb06100a2a8529a905713'
BASE_MANIFEST_SHA256 = 'a575979d3afc1ade0476b1ed083a26f7f36a436dd36ca0abcc4bf14171cbfff7'
DEPENDENCIES = 'aa140309070baa0789fb9cd71ab968656b32d0756a1632663cd0216340e1b82a'
ENV_SHA256 = '33b2f290732b19b7450abf14b0d76ab1dd709a047e9eab584f0b64d0f6dcbc7d'
DB_IDENTITY = [66305, 310626]
ACCOUNT, INSTANCE, EIP = '962379336291', 'i-0c84a5d8668e47d8b', '54.166.237.147'
ORIGIN = 'https://account.emberstage.live'
ROOT = Path('/opt/emberstage')
ENV = Path('/etc/emberstage/runtime.env')
RETENTION = ENV.parent / 'better-auth-transactions'
DATABASE = Path('/var/lib/emberstage/emberstage.db')
NODE = Path('/opt/node-v24.22.3-linux-x64/bin/node')
PREFIX = 'EMBERSTAGE_BETTER_AUTH_RELEASE_'
MAX = 4 * 1024 * 1024
MAX_DB = 512 * 1024 * 1024
# Exact 47e56ef overlay, guest-built Node24 dependencies and rehearsal source.
# These bindings do not replace independent review or authorize activation.
PAYLOAD_SHA256 = 'a7d33c9ed5815b58f61685e99f69ae70a1c14aebea52debeee77c2d3d49dd5be'
NEW_DEPENDENCIES = 'e7d00a9922926a0c9aac41a43c12dd333ea8ec02aaafb5ba75dbc73db1b8243f'
REHEARSAL_RUNNER_SHA256 = '25e810baf706672a5602c5702104c37f8604e09f5828f2d4797c360de1ce7ccf'
CONTENT_HASHES = {
    'server/package-lock.json': '01b4e389f2e8a70d4a7a4ef3445e7c8912ac7d05a4b0792ec11cb1e424d5aedb',
    'server/package.json': '2488035c12261f0b1f2aa36ad9bc4fa7e07b2883dae27714691aca00fb14fff0',
    'server/scripts/migrate-auth.js': '99e9128bc6a040181eb958c56a984e7d11b6bc4f0efb1f5e03a992b6c0631507',
    'server/src/account-auth.js': '3c453af211006c73353e304f7c3bbc78c1c8c767bd3e98456233716be0ec8dca',
    'server/src/auth-database.js': '9ea9cc2aa8a8ebb32e3f4e5890d7f4e69c5316697c54412f67a07979667efb1e',
    'server/src/auth-migration.js': 'a671e8228bf76da57ae236ac519a0efd7d23aa792a1779e8427eff97da4d4bcb',
    'server/src/auth-schema.js': 'cb6e7f89c046447eda7d39c64761b7eae28bf2dc4c976a948b3a1306e8c8f169',
    'server/src/auth-write-fence.js': 'fa2a22d3ef0253b66539f4ad7ef8596bf717c5eb6d7e76b05d335b2b856675dc',
    'server/src/email-verification.js': '271e98088e03aaea5e403ec239a58723cde2b8f57f4ae67a3ae69c4bde38d689',
    'server/src/provider-transport.js': '31846232a50d6b752c72b69cc4e5a7b07bd9eda25f9afeb5c015ff0fb48270a1'}
CHANGE_HASHES = {
    'server/src/config.js': '188d6c1a2828379a1bbd7aa5a44b29efdb560f7e6cac08a56d6c338960598598',
    'server/src/db.js': '45b8e7dbfe3939cdb02bfa3b9a6136682ffa917a9e7218786005a698c992d803',
    'server/src/server.js': '5f0594f601d953f42164a934471629d5adbd621f373b018d8e3f1fd545c2a210'}
BEFORE_HASHES = {
    'server/package-lock.json': 'a910ca1771140782291a53def8f4c14c43429f5f8fc355cd0ba970ca23c5e930',
    'server/package.json': '532853a5aea00b9fc3c38074b68a8bf3d3da98b8fd04dd104ae5a5452a9dbae5',
    'server/src/account-auth.js': 'e2c9daf2204f82895110f252066eb2e4ffa83600e6a5867b12e1d3e11d8b33f8',
    'server/src/config.js': 'ba70e73488a80e754d124895ae5672afc01d447b7d0b26f775c7707bf4056c0a',
    'server/src/db.js': '62ff4355bda22148f5f3bdbc599e55c155a16a697ddc3f8bb3d742e577848891',
    'server/src/email-verification.js': '44dd55751fd9028603b53cc4257dc6477cbc31e8d2968d5a31b97a32f09b96d9',
    'server/src/server.js': '3edd8fe5f209175c7737f5dae8529f815b3a4da512a2b8ea3f3486541b80a986',
    'server/scripts/migrate-auth.js': None, 'server/src/auth-database.js': None,
    'server/src/auth-migration.js': None, 'server/src/auth-schema.js': None,
    'server/src/auth-write-fence.js': None, 'server/src/provider-transport.js': None}
NEW_MODULES = {'server/src/auth-schema.js', 'server/src/auth-migration.js',
    'server/src/auth-database.js', 'server/src/auth-write-fence.js',
    'server/scripts/migrate-auth.js'}
FULL_FILES = {'server/src/account-auth.js', 'server/src/email-verification.js',
    'server/package.json', 'server/package-lock.json'}
HUNK_FILES = {'server/src/server.js', 'server/src/db.js', 'server/src/config.js'}
CLIENT_IDS = {'google': '743673482671-03qrb6e8s91ltg1inr793nmiqp6j5b20.apps.googleusercontent.com',
    'facebook': '1131786916500340'}
PROTECTED = ['/etc/nginx/nginx.conf', '/etc/nginx/emberstage-tls.conf',
    '/etc/systemd/system/emberstage.service', '/etc/systemd/system/emberstage.service.d/ses.conf',
    '/etc/systemd/system/emberstage-backup.service', '/etc/systemd/system/emberstage-backup.timer',
    '/usr/local/sbin/emberstage-backup']
TERMINAL = {'finalized_after_explicit_parent_verification', 'rolled_back_live_db_retained',
    'failed_before_mutation'}
ARMED = {'staged_guest_rehearsal_required', 'rollback_armed', 'migration_started',
    'migration_complete_sessions_revoked', 'new_code_env_current_rollback_armed',
    'prepared_parent_verify_required', 'blocked_reconcile_required'}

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
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == s.st_uid
                and not info.st_mode & 0o022)
    return [s.st_dev, s.st_ino]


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


def signal_stop(signum, frame):
    raise Blocked()


def pins_ready():
    hashes = [PAYLOAD_SHA256, NEW_DEPENDENCIES, REHEARSAL_RUNNER_SHA256,
              *CONTENT_HASHES.values(), *CHANGE_HASHES.values()]
    require(all(type(h) is str and re.fullmatch('[a-f0-9]{64}', h) for h in hashes))
    require(set(CONTENT_HASHES) in (FULL_FILES | NEW_MODULES,
        FULL_FILES | NEW_MODULES | {'server/src/provider-transport.js'}))
    require(set(CHANGE_HASHES) == HUNK_FILES)
    require(set(BEFORE_HASHES) == set(CONTENT_HASHES) | HUNK_FILES)
    require(all(h is None if n in NEW_MODULES | {'server/src/provider-transport.js'}
                else type(h) is str and re.fullmatch('[a-f0-9]{64}', h)
                for n, h in BEFORE_HASHES.items()))


def manifest(data):
    out = {}
    for line in data.decode('ascii').splitlines():
        require(re.fullmatch(r'[a-f0-9]{64}  [A-Za-z0-9_./-]+', line))
        h, name = line.split('  ')
        require(not name.startswith('/') and all(p not in ('', '.', '..') for p in name.split('/')))
        require(name not in out and name != 'SHA256SUMS' and 'node_modules' not in name.split('/'))
        out[name] = h
    require(30 <= len(out) <= 36)
    return out


def dependency_inventory(release, expected):
    root = safe(release / 'server/node_modules', directory=True)
    entries = []
    paths = sorted([root, *root.rglob('*')])
    require(len(paths) <= 100000)
    for p in paths:
        s = p.lstat()
        require(s.st_uid == 0 and (stat.S_ISLNK(s.st_mode) or not s.st_mode & 0o022))
        name = str(p.relative_to(release))
        if stat.S_ISLNK(s.st_mode):
            safe(p.parent, directory=True)
            link = os.readlink(p)
            require(not os.path.isabs(link) and p.resolve().is_relative_to(root))
            safe(p.resolve())
            entries.append({'path': name, 'kind': 'link', 'mode': stat.S_IMODE(s.st_mode), 'target': link})
        else:
            directory = stat.S_ISDIR(s.st_mode)
            safe(p, directory=directory)
            entries.append({'path': name, 'kind': 'dir' if directory else 'file',
                'mode': stat.S_IMODE(s.st_mode), 'sha256': None if directory else digest(read(p, 16 * MAX))})
    require(digest(packed(entries)) == expected)
    return entries


def load_release(release, deps_hash, expected_manifest=None):
    safe(release, directory=True)
    raw = read(release / 'SHA256SUMS')
    require(expected_manifest is None or digest(raw) == expected_manifest)
    expected = manifest(raw)
    deps = dependency_inventory(release, deps_hash)
    actual = set()
    for p in release.rglob('*'):
        if p.is_relative_to(release / 'server/node_modules'):
            continue
        directory = stat.S_ISDIR(p.lstat().st_mode)
        safe(p, directory=directory)
        if not directory:
            actual.add(str(p.relative_to(release)))
    require(actual == set(expected) | {'SHA256SUMS'})
    content = {n: read(release / n) for n in expected}
    require(all(digest(content[n]) == h for n, h in expected.items()))
    return content


def apply_payload(old, payload):
    pins_ready()
    require(set(payload) == {'files'} and type(payload['files']) is dict)
    require(set(payload['files']) == set(CONTENT_HASHES) | HUNK_FILES)
    result = dict(old)
    for name, spec in payload['files'].items():
        original = old.get(name)
        require(type(spec) is dict and spec.get('before_sha256') == BEFORE_HASHES[name])
        require(spec['before_sha256'] == (digest(original) if original is not None else None))
        if name in CONTENT_HASHES:
            require(set(spec) == {'before_sha256', 'content'} and type(spec['content']) is str)
            replacement = spec['content'].encode()
            require(digest(replacement) == CONTENT_HASHES[name])
        else:
            require(set(spec) == {'before_sha256', 'changes'} and type(spec['changes']) is list)
            require(digest(packed(spec['changes'])) == CHANGE_HASHES[name])
            replacement = original
            for change in spec['changes']:
                require(type(change) is dict and set(change) == {'before', 'after'})
                require(all(type(v) is str for v in change.values()))
                before, after = change['before'].encode(), change['after'].encode()
                require(before and replacement.count(before) == 1)
                replacement = replacement.replace(before, after, 1)
        require(len(replacement) <= MAX)
        result[name] = replacement
    require(all(result[n] == b for n, b in old.items() if n not in payload['files']))
    return result


def merge_env(original, secret):
    values = env_values(original)[0]
    require('AUTH_SECRET' not in values)
    require(all(values.get('AUTH_' + p.upper() + '_CLIENT_ID') == client and
        values.get('AUTH_' + p.upper() + '_CLIENT_SECRET') for p, client in CLIENT_IDS.items()))
    require(type(secret) is str and re.fullmatch('[a-f0-9]{64}', secret))
    require(secret != values['ENCRYPTION_SECRET'])
    merged = original + ('AUTH_SECRET=' + secret + '\n').encode()
    require(env_values(merged)[0] == {**values, 'AUTH_SECRET': secret})
    return merged


def command(args, *, cwd=None, env=None, timeout=60):
    clean = {'PATH': str(NODE.parent) + ':/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C',
        'AWS_EC2_METADATA_DISABLED': 'true'}
    require(env is None or not any(k in env for k in ('AUTH_SECRET', 'ENCRYPTION_SECRET',
        'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS')))
    result = subprocess.run(args, cwd=cwd, env={**clean, **(env or {})},
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)
    require(result.returncode == 0 and len(result.stdout) <= MAX)
    return result.stdout


def normalize_dependencies(target):
    # npm runs under the controller's private umask. The service must be able to
    # read public package bytes; never change ownership or follow a bin link out.
    root = safe(target / 'server/node_modules', directory=True)
    for p in sorted([root, *root.rglob('*')]):
        s = p.lstat()
        if stat.S_ISLNK(s.st_mode):
            safe(p.parent, directory=True)
            require(not os.path.isabs(os.readlink(p)) and p.resolve().is_relative_to(root))
            safe(p.resolve())
            continue
        directory = stat.S_ISDIR(s.st_mode)
        safe(p, directory=directory)
        p.chmod(0o755 if directory else 0o644)


def install_dependencies(target, work):
    require(target != ROOT / 'releases' / OLD and not os.path.lexists(target / 'server/node_modules'))
    require(current() == OLD)
    build = work / 'npm-private'
    build.mkdir(mode=0o700)
    for name in ('home', 'cache'):
        (build / name).mkdir(mode=0o700)
    for name in ('user.npmrc', 'global.npmrc'):
        write_new(build / name, b'')
    lock = read(target / 'server/package-lock.json')
    # Explicit files override both npm config levels; no inherited HOME, runtime
    # credentials, proxy settings, NODE_OPTIONS or automatic lifecycle execution.
    command([str(NODE), str(NODE.parent.parent / 'lib/node_modules/npm/bin/npm-cli.js'),
        'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/'],
        cwd=target / 'server', env={'HOME': str(build / 'home'),
            'NPM_CONFIG_USERCONFIG': str(build / 'user.npmrc'),
            'NPM_CONFIG_GLOBALCONFIG': str(build / 'global.npmrc'),
            'NPM_CONFIG_CACHE': str(build / 'cache')}, timeout=300)
    require(read(target / 'server/package-lock.json') == lock)
    normalize_dependencies(target)
    dependency_inventory(target, NEW_DEPENDENCIES)


def db_open(path, readonly=True):
    return sqlite3.connect(Path(path).as_uri() + ('?mode=ro' if readonly else '?mode=rw'), uri=True, timeout=5)


def db_integrity(db):
    require(db.execute('PRAGMA integrity_check').fetchall() == [('ok',)])
    require(db.execute('PRAGMA foreign_key_check').fetchall() == [])


def db_preflight(db):
    """Authoritative read-only email/owner gates, not an earlier operator check."""
    db_integrity(db)
    # Match ECMAScript String.trim used by the pinned offline migrator, including
    # BOM and Unicode spaces rather than SQLite's ASCII-only lower/trim.
    whitespace = ' \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
    rows = db.execute('SELECT email FROM users').fetchmany(100001)
    require(len(rows) <= 100000)
    emails = set()
    for row in rows:
        require(type(row[0]) is str)
        email = row[0].strip(whitespace).lower()
        require(email and email not in emails)
        emails.add(email)
    require(db.execute('''SELECT COUNT(*) FROM devices d
        WHERE NOT EXISTS (
            SELECT 1 FROM workspaces w
            JOIN memberships m ON m.workspace_id=w.id AND m.role='owner'
            JOIN users u ON u.id=m.user_id
            WHERE w.id=d.workspace_id
        )''').fetchone() == (0,))


def quote(name):
    return '"' + name.replace('"', '""') + '"'


def preserved_snapshot(db, columns=None):
    db_integrity(db)
    if columns is None:
        tables = [r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND substr(name,1,5) != 'auth_' ORDER BY name")]
        require('users' in tables and 'web_sessions' in tables and len(tables) <= 100)
        columns = {n: [r[1] for r in db.execute('PRAGMA table_info(' + quote(n) + ')')
            if not (n == 'users' and r[1].startswith('auth_'))] for n in tables if n != 'web_sessions'}
    out = {}
    for name, cols in columns.items():
        rows = db.execute('SELECT ' + ','.join(map(quote, cols)) + ' FROM ' + quote(name)).fetchmany(100001)
        require(len(rows) <= 100000)
        encoded = sorted(packed([{'blob': v.hex()} if isinstance(v, bytes) else v for v in row]).decode() for row in rows)
        out[name] = {'columns': cols, 'count': len(rows), 'sha256': digest(packed(encoded))}
    return out


def user_ids(db):
    rows = db.execute('SELECT id FROM users ORDER BY id').fetchmany(100001)
    require(len(rows) <= 100000 and all(type(r[0]) is str and r[0] for r in rows))
    require(len(set(r[0] for r in rows)) == len(rows))
    return [r[0] for r in rows]


def db_backup(destination):
    require(database_identity() == DB_IDENTITY and DATABASE.stat().st_size <= MAX_DB)
    write_new(destination, b'')
    with db_open(DATABASE) as source, sqlite3.connect(destination) as backup:
        db_preflight(source)
        deadline = time.monotonic() + 60
        def progress(status, remaining, total):
            require(time.monotonic() < deadline and total * 65536 <= MAX_DB * 16)
        source.backup(backup, pages=256, progress=progress)
        db_preflight(backup)
    safe(destination, mode=0o600)
    with open(destination, 'rb') as stream:
        os.fsync(stream.fileno())
    sync_dir(destination.parent)
    return digest(read(destination, MAX_DB, 0o600))


def purge_legacy_sessions(before):
    service_stopped()
    require(database_identity() == DB_IDENTITY)
    with db_open(DATABASE, False) as db:
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('BEGIN IMMEDIATE')
        try:
            require(preserved_snapshot(db, {n: v['columns'] for n, v in before.items()}) == before)
            db.execute('DELETE FROM web_sessions')
            require(db.execute('SELECT COUNT(*) FROM web_sessions').fetchone() == (0,))
            db_integrity(db)
            db.commit()
        except BaseException:
            db.rollback()
            raise


def record(journal, state, phase):
    require(phase in ARMED | TERMINAL | {'validated_before_backup'})
    state['phase'] = phase
    stage = journal.parent / 'journal.next'
    write_new(stage, packed(state))
    safe(journal, mode=0o600)
    os.replace(stage, journal)
    sync_dir(journal.parent)


def no_armed_transactions(exclude=None):
    # Known previous controllers retain consumed journals. Missing/unknown states
    # are not a license to proceed. Never touch provider credential stagers.
    paths = []
    for directory in (RETENTION, ENV.parent / 'account-auth-transactions'):
        if os.path.lexists(directory):
            safe(directory, directory=True, mode=0o700)
            for work in directory.iterdir():
                safe(work, directory=True, mode=0o700)
                paths.append(work / 'journal.json')
    backups = Path('/var/backups/emberstage')
    if os.path.lexists(backups):
        safe(backups, directory=True)
        paths.extend(backups.glob('static-release-*.json'))
        paths.extend(p / 'journal.json' for p in backups.glob('email-release-*'))
    accepted = TERMINAL | {'finalized_after_explicit_parent_ui_acceptance',
        'rolled_back_old_code_env_dropin_live_db_retained', 'failed_before_live_mutation_artifacts_retained',
        'committed_protected_state_preserved', 'rolled_back_old_code_live_db_retained'}
    for path in paths:
        if path == exclude:
            continue
        previous = parse(read(path, mode=0o600))
        require(previous.get('phase') in accepted)


def fetch(url):
    try:
        response = opener().open(url, timeout=5)
    except urllib.error.HTTPError as error:
        response = error
    with response as r:
        data = r.read(MAX + 1)
        require(len(data) <= MAX)
        return r.status, data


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
        auth = parse(body)
        require(status == 200 and auth.get('emailVerification') == {'required': True, 'available': True})
        require(all(auth.get(p, {}).get('enabled') is (p != 'twitch') for p in ('google', 'facebook', 'twitch')))
        require(auth == state['old_auth'])
        require(fetch(origin + '/api/auth/me')[0] == 401)
        status, body = fetch(origin + '/api/billing/plan')
        require(status == 200 and parse(body) == state['old_billing'])
        for route, name in {'/app': 'server/public/app.html', '/app/app.css': 'server/public/app.css',
                            '/app/app.js': 'server/public/app.js'}.items():
            status, body = fetch(origin + route)
            require(status == 200 and digest(body) == state['old_manifest'][name])


def verify_state(state, active):
    require(protected() == state['protected'] and database_identity() == DB_IDENTITY == state['database_identity'])
    require(metadata(ENV) == state['new_env_metadata' if active else 'old_env_metadata'])
    work = RETENTION / state['payload_sha256']
    require(metadata(work / 'runtime.env.rollback') == state['old_env_metadata'])
    require(metadata(work / 'runtime.env.new') == state['new_env_metadata'])
    original = read(work / 'runtime.env.rollback', mode=0o600)
    merged = read(work / 'runtime.env.new', mode=0o600)
    secret = env_values(merged)[0].get('AUTH_SECRET')
    require(merge_env(original, secret) == merged)
    require(read(work / 'fence', mode=0o600) == state['fence'].encode())
    require(digest(read(work / 'database.stage.db', MAX_DB, 0o600)) == state['stage_backup_sha256'])


def receipt_bindings(state):
    return {'version': 1, 'fence': state['fence'], 'controller_sha256': state['controller_sha256'],
        'payload_sha256': state['payload_sha256'], 'old_release': OLD, 'new_release': state['new_release'],
        'new_manifest_sha256': state['new_manifest_sha256'], 'dependencies_sha256': NEW_DEPENDENCIES,
        'old_env_sha256': state['old_env_metadata']['sha256'], 'new_env_sha256': state['new_env_metadata']['sha256'],
        'clone_sha256': state['clone_sha256'], 'protected_sha256': digest(packed(state['protected'])),
        'database_identity': DB_IDENTITY, 'runner_sha256': REHEARSAL_RUNNER_SHA256}


def validate_receipt(state, path, expected):
    require(type(expected) is str and re.fullmatch('[a-f0-9]{64}', expected))
    raw = read(path, mode=0o600)
    require(digest(raw) == expected)
    receipt = parse(raw)
    require(set(receipt) == {'bindings', 'isolation', 'checks', 'result'})
    require(receipt['bindings'] == receipt_bindings(state))
    require(receipt['isolation'] == {'network_namespace': True, 'mount_namespace': True,
        'pid_namespace': True, 'private_proc': True,
        'mount_make_rprivate': True, 'fake_config_bound': True, 'clone_db_bound': True,
        'service_uid': state['service_uid'], 'clean_environment': True})
    require(receipt['checks'] == {'migration': True, 'legacy_rows_preserved': True,
        'device_sessions_preserved': True, 'legacy_web_sessions_revoked': True,
        'provider_transport_bounds': True,
        'old_code_retained_db': True, 'google_facebook_enabled': True, 'twitch_disabled': True,
        'ses_required_available': True, 'anonymous_me_401': True, 'new_user_rollback_block': True})
    require(receipt['result'] == 'PASS')
    return raw


def execute(payload_path, payload_hash):
    pins_ready()
    raw = read(payload_path, 16 * MAX)
    require(digest(raw) == payload_hash == PAYLOAD_SHA256 and current() == OLD)
    require(database_identity() == DB_IDENTITY and digest(read(ENV, mode=0o600)) == ENV_SHA256)
    if not os.path.lexists(RETENTION):
        safe(RETENTION.parent, directory=True)
        RETENTION.mkdir(mode=0o700)
        sync_dir(RETENTION.parent)
    no_armed_transactions()
    old = load_release(ROOT / 'releases' / OLD, DEPENDENCIES, BASE_MANIFEST_SHA256)
    content = apply_payload(old, parse(raw))
    archive, sums = archive_bytes(content)
    new = digest(archive)
    require(new != OLD)
    original = read(ENV, mode=0o600)
    merged = merge_env(original, secrets.token_hex(32))
    old_meta = metadata(ENV)
    require(old_meta['uid'] == old_meta['gid'] == 0)
    new_meta = {**old_meta, 'sha256': digest(merged)}
    require(command([str(safe(NODE)), '--version']).strip() == b'v24.22.3')
    unit = read('/etc/systemd/system/emberstage.service').splitlines()
    require(all(line in unit for line in (b'WorkingDirectory=/opt/emberstage/current/server',
        b'EnvironmentFile=/etc/emberstage/runtime.env',
        b'ExecStart=/opt/node-v24.22.3-linux-x64/bin/node src/index.js',
        b'StandardOutput=null', b'StandardError=null')))
    uid = command(['/usr/bin/id', '-u', 'emberstage']).strip().decode('ascii')
    require(uid.isdigit() and int(uid) > 0 and DATABASE.stat().st_uid == int(uid))
    status, body = fetch('http://127.0.0.1:3000/api/auth/config')
    auth = parse(body)
    require(status == 200 and auth.get('emailVerification') == {'required': True, 'available': True})
    require(all(auth.get(p, {}).get('enabled') is (p != 'twitch') for p in ('google', 'facebook', 'twitch')))
    status, body = fetch('http://127.0.0.1:3000/api/billing/plan')
    require(status == 200)
    work = RETENTION / payload_hash
    require(not os.path.lexists(work))
    work.mkdir(mode=0o700)
    sync_dir(RETENTION)
    require(work.stat().st_dev == ENV.stat().st_dev)
    journal = work / 'journal.json'
    write_new(journal, b'{}')
    state = {'old_release': OLD, 'new_release': new, 'payload_sha256': payload_hash,
        'controller_sha256': digest(read(Path(__file__).resolve())), 'fence': secrets.token_hex(32),
        'protected': protected(), 'database_identity': DB_IDENTITY, 'service_uid': int(uid),
        'original_env_identity': [ENV.stat().st_dev, ENV.stat().st_ino],
        'old_env_metadata': old_meta, 'new_env_metadata': new_meta,
        'old_auth': auth, 'old_billing': parse(body), 'new_manifest_sha256': digest(sums),
        'old_manifest': {n: digest(b) for n, b in old.items()},
        'new_manifest': {n: digest(b) for n, b in content.items()}}
    try:
        record(journal, state, 'validated_before_backup')
        write_new(work / 'fence', state['fence'].encode())
        write_new(work / 'payload.json', raw)
        write_new(work / 'release.tar', archive)
        write_new(work / 'runtime.env.rollback', original, meta=old_meta)
        write_new(work / 'runtime.env.new', merged, meta=new_meta)
        state['stage_backup_sha256'] = db_backup(work / 'database.stage.db')
        # Separate clone; never hand the backup itself to the service UID.
        write_new(work / 'database.rehearsal.db', read(work / 'database.stage.db', MAX_DB, 0o600))
        state['clone_sha256'] = digest(read(work / 'database.rehearsal.db', MAX_DB, 0o600))
        with db_open(work / 'database.rehearsal.db') as db:
            db_preflight(db)
        with db_open(work / 'database.stage.db') as db:
            require(not db.execute("SELECT 1 FROM sqlite_master WHERE name='auth_migration'").fetchone())
            preserved_snapshot(db)
            write_new(work / 'users.stage.json', packed(user_ids(db)))
        target = ROOT / 'releases' / new
        safe(target.parent, directory=True)
        require(not os.path.lexists(target))
        target.mkdir(mode=0o755)
        for name, data in {**content, 'SHA256SUMS': sums}.items():
            p = target / name
            p.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
            write_new(p, data, 0o644)
        for p in [target, *(p for p in target.rglob('*') if p.is_dir())]:
            p.chmod(0o755)
            sync_dir(p)
        install_dependencies(target, work)
        require(load_release(target, NEW_DEPENDENCIES) == content)
        for name in CONTENT_HASHES.keys() | HUNK_FILES:
            if name.endswith('.js'):
                command([str(NODE), '--check', str(target / name)])
        require(load_release(ROOT / 'releases' / OLD, DEPENDENCIES, BASE_MANIFEST_SHA256) == old)
        require(current() == OLD)
        verify_state(state, False)
        record(journal, state, 'staged_guest_rehearsal_required')
        print(PREFIX + 'STAGED_GUEST_REHEARSAL_REQUIRED', flush=True)
        print(PREFIX + 'NEW_RELEASE_SHA256=' + new, flush=True)
        return 0
    except BaseException:
        try:
            record(journal, state, 'failed_before_mutation')
        except BaseException:
            pass
        print(PREFIX + 'FAILED_BEFORE_MUTATION', flush=True)
        return 1


def rollback_users_safe(work, state):
    backup = work / 'database.final.db'
    if state.get('final_backup_sha256'):
        require(digest(read(backup, MAX_DB, 0o600)) == state['final_backup_sha256'])
        raw = read(work / 'users.original.json', mode=0o600)
        require(digest(raw) == state['original_users_sha256'])
        ids = json.loads(raw)
        require(type(ids) is list and all(type(i) is str and i for i in ids))
        with db_open(backup) as db:
            db_integrity(db)
            require(user_ids(db) == ids)
    else:
        require(digest(read(work / 'database.stage.db', MAX_DB, 0o600)) == state['stage_backup_sha256'])
        with db_open(work / 'database.stage.db') as db:
            db_integrity(db)
            ids = user_ids(db)
    with db_open(DATABASE) as db:
        db_integrity(db)
        require(set(user_ids(db)) <= set(ids))


def retain_gated_stopped(work, state):
    # Only select the pinned gated tree; never start it in an uncertain state.
    content = load_release(ROOT / 'releases' / state['new_release'], NEW_DEPENDENCIES)
    require({n: digest(b) for n, b in content.items()} == state['new_manifest'])
    require(current() in (OLD, state['new_release']))
    if current() == OLD:
        replace_current(state['new_release'], '.better-auth-block-' + state['fence'])


def rollback(journal, state):
    work = journal.parent
    try:
        stop_service()
        require(current() in (OLD, state['new_release']))
        require(protected() == state['protected'] and database_identity() == state['database_identity'] == DB_IDENTITY)
        load_release(ROOT / 'releases' / OLD, DEPENDENCIES, BASE_MANIFEST_SHA256)
        require(metadata(work / 'runtime.env.rollback') == state['old_env_metadata'])
        require(metadata(work / 'runtime.env.new') == state['new_env_metadata'])
        require(metadata(ENV) in (state['old_env_metadata'], state['new_env_metadata']))
        try:
            rollback_users_safe(work, state)
        except BaseException:
            service_stopped()
            retain_gated_stopped(work, state)
            raise
        if state.get('migration_started'):
            # Validate backup/IDs first. A failed migration still authorizes
            # permanent web reauth, but missing evidence permits no DB writes.
            service_stopped()
            with db_open(DATABASE, False) as db:
                db.execute('PRAGMA foreign_keys=ON')
                db_integrity(db)
                db.execute('BEGIN IMMEDIATE')
                db.execute('DELETE FROM web_sessions')
                db.commit()
        service_stopped()
        if metadata(ENV) != state['old_env_metadata']:
            atomic_env(read(work / 'runtime.env.rollback', mode=0o600), work / 'env.restore', state['old_env_metadata'])
        if current() != OLD:
            stage = ROOT / ('.better-auth-rollback-' + state['fence'])
            require(not os.path.lexists(stage))
            os.symlink('releases/' + OLD, stage)
            os.replace(stage, ROOT / 'current')
            sync_dir(ROOT)
        verify_state(state, False)
        service_stopped()
        command(['/usr/bin/systemctl', 'start', 'emberstage'])
        health(state, False)
        verify_state(state, False)
        record(journal, state, 'rolled_back_live_db_retained')
        print(PREFIX + 'ROLLED_BACK_LIVE_DB_RETAINED', flush=True)
        return True
    except BaseException:
        try:
            stop_service()
        except BaseException:
            pass
        try:
            record(journal, state, 'blocked_reconcile_required')
        except BaseException:
            pass
        print(PREFIX + 'BLOCK_RECONCILE_REQUIRED', flush=True)
        return False


def finish(action, payload_hash, new, receipt_path=None, receipt_hash=None):
    pins_ready()
    if action == '--rollback':
        # Unknown, missing or partial journals never permit code/env mutation or
        # a running service to be interpreted as safely rolled back.
        stop_service()
    work = safe(RETENTION / payload_hash, directory=True, mode=0o700)
    journal = work / 'journal.json'
    state = parse(read(journal, mode=0o600))
    require(state.get('old_release') == OLD and state.get('new_release') == new
        and state.get('payload_sha256') == payload_hash == PAYLOAD_SHA256)
    require(state.get('controller_sha256') == digest(read(Path(__file__).resolve())))
    no_armed_transactions(exclude=journal)
    if action == '--rollback':
        require(state.get('phase') in ARMED)
        return 0 if rollback(journal, state) else 1
    require(state.get('phase') == ('staged_guest_rehearsal_required' if action == '--activate'
        else 'prepared_parent_verify_required'))
    armed = action == '--finalize'
    try:
        raw = read(work / 'payload.json', 16 * MAX)
        require(digest(raw) == payload_hash)
        old = load_release(ROOT / 'releases' / OLD, DEPENDENCIES, BASE_MANIFEST_SHA256)
        content = apply_payload(old, parse(raw))
        archive, sums = archive_bytes(content)
        require(digest(archive) == new and read(work / 'release.tar', 32 * MAX) == archive)
        require(digest(sums) == state['new_manifest_sha256'])
        require(load_release(ROOT / 'releases' / new, NEW_DEPENDENCIES) == content)
        if action == '--activate':
            require(current() == OLD)
            verify_state(state, False)
            require([ENV.stat().st_dev, ENV.stat().st_ino] == state['original_env_identity'])
            receipt = validate_receipt(state, receipt_path, receipt_hash)
            write_new(work / 'rehearsal.receipt.json', receipt)
            state['receipt_sha256'] = receipt_hash
            # In-memory fence precedes durable ARMED: signals during fsync must
            # enter rollback rather than misclassify an ambiguous transition.
            armed = True
            record(journal, state, 'rollback_armed')
            stop_service()
            state['final_backup_sha256'] = db_backup(work / 'database.final.db')
            with db_open(work / 'database.final.db') as db:
                before = preserved_snapshot(db)
                ids = packed(user_ids(db))
            write_new(work / 'users.original.json', ids)
            state['original_users_sha256'] = digest(ids)
            state['preserved_before'] = before
            service_stopped()
            verify_state(state, False)
            with db_open(DATABASE) as db:
                db_preflight(db)
                require(preserved_snapshot(db) == before and user_ids(db) == json.loads(ids))
            plan = parse(command([str(NODE), str(ROOT / 'releases' / new / 'server/scripts/migrate-auth.js'),
                '--database', str(DATABASE)]))
            require(plan.get('status') == 'plan' and plan.get('sessionCutover') == 'web-reauth')
            state['migration_started'] = True
            record(journal, state, 'migration_started')
            result = parse(command([str(NODE), str(ROOT / 'releases' / new / 'server/scripts/migrate-auth.js'),
                '--database', str(DATABASE), '--execute', '--accept-web-reauth']))
            require(result.get('status') == 'migrated')
            purge_legacy_sessions(before)
            record(journal, state, 'migration_complete_sessions_revoked')
            service_stopped()
            atomic_env(read(work / 'runtime.env.new', mode=0o600), work / 'env.stage', state['new_env_metadata'])
            replace_current(new, '.better-auth-stage-' + state['fence'])
            record(journal, state, 'new_code_env_current_rollback_armed')
            command(['/usr/bin/systemctl', 'start', 'emberstage'])
            health(state, True)
            verify_state(state, True)
            require(load_release(ROOT / 'releases' / new, NEW_DEPENDENCIES) == content)
            record(journal, state, 'prepared_parent_verify_required')
            print(PREFIX + 'PREPARED_PARENT_VERIFY_REQUIRED', flush=True)
            return 0
        require(current() == new)
        validate_receipt(state, work / 'rehearsal.receipt.json', state['receipt_sha256'])
        verify_state(state, True)
        health(state, True)
        with db_open(DATABASE) as db:
            db_integrity(db)
            require(db.execute('SELECT COUNT(*) FROM web_sessions').fetchone() == (0,))
            require(db.execute('SELECT COUNT(*) FROM auth_migration').fetchone() == (1,))
        record(journal, state, 'finalized_after_explicit_parent_verification')
        print(PREFIX + 'FINALIZED', flush=True)
        return 0
    except BaseException:
        if armed:
            rollback(journal, state)
        else:
            print(PREFIX + 'BLOCK_RECONCILE_REQUIRED', flush=True)
        return 1


def main(args=None):
    args = sys.argv[1:] if args is None else args
    try:
        require(len(args) in (3, 5) and args[0] in ('--execute', '--activate', '--finalize', '--rollback'))
        require(len(args) == (5 if args[0] == '--activate' else 3))
        require(sys.platform == 'linux' and os.getuid() == os.geteuid() == 0)
        require(re.fullmatch('[a-f0-9]{64}', args[2]))
        if args[0] != '--execute':
            require(re.fullmatch('[a-f0-9]{64}', args[1]))
        pins_ready()
        os.umask(0o077)
        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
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
