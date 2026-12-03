#!/usr/bin/python3
"""Single-use host-bound ce4f152 code overlay plus explicitly additive org schema.

--stage PAYLOAD_FILE PAYLOAD_SHA256
--activate PAYLOAD_SHA256 RELEASE_SHA256 RECEIPT_SHA256
--finalize PAYLOAD_SHA256 RELEASE_SHA256 RECEIPT_SHA256
--rollback PAYLOAD_SHA256 RELEASE_SHA256 RECEIPT_SHA256

Payload JSON (exact pinned ce4f152 payload): {"files": {path:
  {"before_sha256": pinned_live_hash_or_null, "content": exact_utf8_source}}}.
Stage never stops or migrates live DB. Activation is separately armed and takes
a fresh stopped backup/rehearsal. Failure after arming ALWAYS attempts stop and
requires reconciliation, never starts old code implicitly. Rollback is code-only,
retains upgraded DB, and blocks if any data changed or old schema startup is not
proven a no-op on a clone. No restore, env writes, package installation or deletes.
All retained DBs and receipts stay on this host. Output is markers/hashes only.
"""
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request

SOURCE = 'ce4f1528338f9629ab9876d712d277feb20b55ca'
PAYLOAD = '5d3b260fd01f38ddd6909c39b2965bf9178710effec0b049bcce88575643153b'
BASE = '6bec704f5e4f1e7477a2957a658e4ef65dc5208ab3374d4fe9a442c93a2bbb4e'
BASE_MANIFEST = 'da421b46349523023901685adb963f22006670d65a950b25d6d3b5a3331d9405'
INSTANCE, ACCOUNT, IP = 'i-0c84a5d8668e47d8b', '962379336291', '54.166.237.147'
ORIGIN = 'https://account.emberstage.live'
DB_ID = [66305, 310626]
SERVICE_ID = (999, 988)
ROOT = Path('/opt/emberstage')
RETENTION = Path('/var/backups/emberstage/organizations-ce4f152')
DATABASE = Path('/var/lib/emberstage/emberstage.db')
ENV = Path('/etc/emberstage/runtime.env')
NODE = Path('/opt/node-v24.22.3-linux-x64/bin/node')
RUNNER = Path(__file__).absolute().with_name('organization-schema-runner.mjs')
CGROUP = Path('/sys/fs/cgroup')
UNIT = 'emberstage.service'
REQUIRED_TIMERS = ('emberstage-backup.timer', 'certbot.timer')
SENTRY = 'o4512528699752448.ingest.de.sentry.io'
BEFORE = dict(zip([
 'server/public/app.html','server/public/app.css','server/public/app.js',
 'server/src/account-auth.js','server/src/auth-database.js','server/src/auth-plugin-routes.js',
 'server/src/auth-schema.js','server/src/config.js','server/src/workspace-routes.js'], [
 'd87715a4484176bd09787052fff1f4e009a3feee6f1e409e986248f980093f24',
 '1417190a444e02b24db26b73609c8693aba827ae0df2b4b60d0d3bc5c9de6703',
 '18f18e5090b2accda3deb4e47807f2e35e424b27d1f1aacf0c368e522bf8e8db',
 '9ff760e12220d69d563ed93454add644a4a090df9a130ea6d2ab8c5df9063d2c',
 '9ea9cc2aa8a8ebb32e3f4e5890d7f4e69c5316697c54412f67a07979667efb1e',
 '39009273303f8f05c9b92c24bb4f56c52d406e3fd2d7f265f8b8dae7e5b7844d',
 '8a4d83b743de499f7ab833c7cbb678b298d4e61fccb43772846f75521a24d331',
 '6bebdde87281b0d640f0aab32bbc0ebc1290b5a12993a42f216d71dec39bda94',
 'b7a44919c50e33bb4dc80ec1c50e47fa4dd6ef0f03ca16e17093f9baf1ef5dfa']))
NEW = 'server/src/organization-routes.js'
BEFORE['server/src/auth-migration.js'] = 'a671e8228bf76da57ae236ac519a0efd7d23aa792a1779e8427eff97da4d4bcb'
TARGET = dict(zip([p for p in BEFORE if p != 'server/src/auth-migration.js'] + [NEW], [
 '9d9a71fb99a31e6a160b37840acdb3aeacf22702463abc36a6635568c4972897',
 '295565daf55c8cb32f0d2b9c35b899a09ce18b21cd01e5088ab2f868f32a6282',
 '9d9f8a3f894249906b18368d6fb96e690e444dc07e5fbf799bf119554bd6c065',
 '7531fa6f741a90c65f8354dcde0ced388fbf9ae52e4fbed2e01afec626a6f031',
 'f86d7be3d1753a7edb8e746809287197249007975a9ee7a7361356ee24f99305',
 '48865c880cadc01445a48d73ee1bbae455aded685f9d02d4cef752838d0b6a76',
 '15cd3d58cf6f84fa2719756b770f8d160aa9edc9a3fe14dee129f9f00f66b479',
 '18ef85a5d316e37d3ccde454d057cf2e4640f836d105594e2321d2c463693051',
 '26a76219784bff59b71bda6f10a8c5310acf209c05acb1a027df81a4b05cef87',
 '56be33a9dac21837164abce01cff3a4455288bafde66e3ff8dba0698401559d5']))
TARGET['server/src/auth-migration.js'] = 'b1dab0c109f7f662f11db289a3644a7efc95cdf769a3863ec11d8d05b63d550a'
DEPENDENCIES = {
 'server/package.json': '87b6ebc3dc21eba1384a7ba983b7c73d01701bd41f561bbfe0fc7d74f4b4fea1',
 'server/package-lock.json': '6782dde2a0a7900cff28a00c1422b888708d976d5168f653bccfc05aac270543'}
PROTECTED = [Path(p) for p in [
 '/etc/nginx', '/etc/systemd/system/emberstage.service',
 '/etc/systemd/system/emberstage.service.d',
 '/etc/systemd/system/emberstage-backup.service', '/etc/systemd/system/emberstage-backup.timer',
 '/etc/systemd/system/emberstage-nango-backup.service', '/etc/systemd/system/emberstage-nango-backup.timer',
 '/usr/local/sbin/emberstage-backup']]
TERMINAL = {'finalized', 'rolled_back', 'stage_failed'}
FOREIGN_ROOTS = [Path('/var/backups/emberstage'),
                 Path('/etc/emberstage/better-auth-transactions'),
                 Path('/etc/emberstage/account-auth-transactions')]
FOREIGN_TERMINAL = {
 'finalized_after_explicit_parent_verify', 'finalized_after_explicit_parent_verification',
 'finalized_after_explicit_parent_ui_acceptance', 'rolled_back_old_code_env_live_db_retained',
 'rolled_back_live_db_retained', 'rolled_back_old_code_env_dropin_live_db_retained',
 'rolled_back_old_code_live_db_retained', 'committed_protected_state_preserved',
 'failed_before_live_mutation_artifacts_retained', 'failed_before_mutation'}
HEX = re.compile('[a-f0-9]{64}')
MAX = 4 * 1024 * 1024


def require(value):
    if not value:
        raise ValueError('ORG_RELEASE_BOUNDARY_DENIED')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encoded(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':')).encode()


def safe(path):
    p = Path(path).absolute()
    require('..' not in p.parts)
    for part in [p, *p.parents]:
        if os.path.lexists(part):
            require(not part.is_symlink())
    return p


def trusted(path, private=False):
    p = safe(path)
    s = p.stat()
    require(s.st_uid == 0 and not s.st_mode & (0o077 if private else 0o022))
    return p


def parent(path):
    p = safe(path)
    for part in p.parents:
        trusted(part)
    return p


def syncdir(path):
    fd = os.open(safe(path), os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_new(path, data, mode=0o600):
    p = parent(path)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    with os.fdopen(fd, 'wb') as out:
        os.fchmod(out.fileno(), mode)
        out.write(data); out.flush(); os.fsync(out.fileno())
    syncdir(p.parent)


def journal_write(tx, journal):
    # Exclusive temporary journal: stale temporary state is never discarded.
    p = tx / ('journal.' + os.urandom(16).hex() + '.tmp')
    write_new(p, encoded(journal))
    os.replace(p, tx / 'journal.json'); syncdir(tx)


def metadata(path):
    p = safe(path); s = p.stat()
    require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1)
    return {'sha256': digest(p.read_bytes()), 'uid': s.st_uid, 'gid': s.st_gid,
            'mode': stat.S_IMODE(s.st_mode), 'mtime_ns': s.st_mtime_ns}


def inventory(path, links=False):
    p = safe(path); out = {}
    for base, dirs, files in os.walk(p, followlinks=False):
        for name in sorted(dirs + files):
            f = Path(base) / name; s = f.lstat(); rel = str(f.relative_to(p))
            require(s.st_uid == 0 and not s.st_mode & 0o022 or stat.S_ISLNK(s.st_mode))
            if f.is_symlink():
                require(links and not os.path.isabs(os.readlink(f)))
                resolved = f.resolve(strict=True)
                require(p in resolved.parents)
                out[rel] = ['link', os.readlink(f)]
            elif f.is_dir():
                out[rel] = ['directory', stat.S_IMODE(s.st_mode), s.st_uid, s.st_gid]
            else:
                require(stat.S_ISREG(s.st_mode) and s.st_size < 64 * MAX)
                out[rel] = ['file', digest(f.read_bytes()), stat.S_IMODE(s.st_mode), s.st_uid, s.st_gid]
    require(len(out) <= 200000)
    return out


def deps(path):
    return digest(encoded(inventory(trusted(path / 'server/node_modules'), True)))


def protected():
    out = {'env': metadata(trusted(ENV, True))}
    # Include config directory inventories (including absent paths), never bytes.
    for p in PROTECTED:
        out[str(p)] = (protected_inventory(trusted(p)) if p.is_dir() else metadata(trusted(p))) if os.path.lexists(p) else None
    out['required_timers'] = timer_states()
    return out


def timer_states():
    states = {}
    for unit in REQUIRED_TIMERS:
        raw = run(['/usr/bin/systemctl', 'show', unit, '--property=ActiveState', '--property=UnitFileState']).decode()
        fields = dict(line.split('=', 1) for line in raw.splitlines())
        require(fields == {'ActiveState': 'active', 'UnitFileState': 'enabled'})
        states[unit] = fields
    return states


def protected_inventory(path):
    out = {}
    for base, dirs, files in os.walk(path, followlinks=False):
        trusted(base)
        for name in dirs + files:
            p = Path(base) / name; rel = str(p.relative_to(path))
            if p.is_symlink():
                # Existing nginx module/site links are evidence, never write targets.
                require(p.lstat().st_uid == 0)
                target = p.resolve(strict=True); trusted(target)
                require(target.is_file())
                out[rel] = {'link': os.readlink(p), 'target': str(target), 'metadata': metadata(target)}
            elif p.is_dir():
                s = trusted(p).stat(); out[rel] = ['directory', s.st_uid, s.st_gid, stat.S_IMODE(s.st_mode)]
            else:
                out[rel] = metadata(trusted(p))
    return out


def relative(name):
    require(isinstance(name, str) and name and '\\' not in name and '\x00' not in name)
    p = Path(name)
    require(not p.is_absolute() and '..' not in p.parts and str(p) == name)
    return name


def manifest(raw, count):
    out = {}
    for line in raw.decode().splitlines():
        h, name = line.split('  ', 1); relative(name)
        require(HEX.fullmatch(h) and name not in out and name != 'SHA256SUMS')
        require('node_modules' not in Path(name).parts)
        out[name] = h
    require(len(out) == count)
    return out


def sums(content):
    return ''.join(digest(content[p]) + '  ' + p + '\n' for p in sorted(content)).encode()


def bundle(content):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode='w') as tar:
        for name, data in sorted({**content, 'SHA256SUMS': sums(content)}.items()):
            info = tarfile.TarInfo(name); info.size = len(data); info.mode = 0o644
            info.uid = info.gid = info.mtime = 0
            tar.addfile(info, io.BytesIO(data))
    return output.getvalue()


def release_tree(path, count, manifest_sha=None):
    # Explicitly exclude only the frozen dependency subtree, not arbitrary paths.
    trusted(path); found = set()
    for base, dirs, files in os.walk(path, followlinks=False):
        for name in list(dirs):
            p = Path(base) / name
            if p == path / 'server/node_modules':
                dirs.remove(name); trusted(p)
            else:
                trusted(p)
        for name in files:
            p = trusted(Path(base) / name)
            require(p.is_file()); found.add(str(p.relative_to(path)))
    raw = trusted(path / 'SHA256SUMS').read_bytes()
    require(not manifest_sha or digest(raw) == manifest_sha)
    hashes = manifest(raw, count); require(found == set(hashes) | {'SHA256SUMS'})
    content = {}
    for p, h in hashes.items():
        f = trusted(path / p); require(f.stat().st_size < MAX)
        content[p] = f.read_bytes(); require(digest(content[p]) == h)
    require(sum(map(len, content.values())) < 32 * MAX)
    for p, h in DEPENDENCIES.items():
        require(digest(content[p]) == h)
    return content


def base_tree():
    content = release_tree(ROOT / 'releases' / BASE, 62, BASE_MANIFEST)
    require(NEW not in content)
    for p, h in BEFORE.items():
        require(digest(content[p]) == h)
    return content


def payload_overlay(content, raw, sha):
    require(HEX.fullmatch(sha) and digest(raw) == sha == PAYLOAD and len(raw) < 8 * MAX)
    def unique(pairs):
        d = {}
        for k, v in pairs:
            require(k not in d); d[k] = v
        return d
    value = json.loads(raw, object_pairs_hook=unique)
    require(set(value) == {'files'})
    require(set(value['files']) == set(TARGET) and NEW not in content)
    result = dict(content)
    for name, h in TARGET.items():
        spec = value['files'][name]; relative(name)
        require(set(spec) == {'before_sha256', 'content'} and isinstance(spec['content'], str))
        require(spec['before_sha256'] == BEFORE.get(name))
        if name in BEFORE:
            require(digest(content[name]) == BEFORE[name])
        data = spec['content'].encode(); require(0 < len(data) < MAX and digest(data) == h)
        result[name] = data
    require(len(result) == 63 and set(result) == set(content) | {NEW})
    return result


def run(args, data=None, timeout=120):
    proc = subprocess.Popen([str(a) for a in args], stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            env={'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'LANG': 'C.UTF-8'},
                            start_new_session=True)
    try:
        out, _ = proc.communicate(data, timeout=timeout)
        require(proc.returncode == 0 and len(out) < 16 * MAX)
        return out
    finally:
        # Also kills namespace launchers on SIGTERM/timeout; reap before recovery.
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()


def instance_binding():
    req = urllib.request.Request('http://169.254.169.254/latest/api/token', method='PUT',
                                 headers={'X-aws-ec2-metadata-token-ttl-seconds': '30'})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=2) as r:
        token = r.read().decode()
    def get(p):
        req = urllib.request.Request('http://169.254.169.254/latest/' + p,
                                     headers={'X-aws-ec2-metadata-token': token})
        with opener.open(req, timeout=2) as r:
            return r.read().decode().strip()
    doc = json.loads(get('dynamic/instance-identity/document'))
    require(doc['instanceId'] == INSTANCE and doc['accountId'] == ACCOUNT)
    require(get('meta-data/instance-id') == INSTANCE and get('meta-data/public-ipv4') == IP)
    return {'instance': INSTANCE, 'account': ACCOUNT, 'ip': IP, 'origin': ORIGIN}


def identity():
    p = safe(DATABASE); s = p.stat()
    require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and not s.st_mode & 0o002)
    require([s.st_dev, s.st_ino] == DB_ID)
    uid, gid = service_uid()
    require(s.st_uid == uid and s.st_gid == gid and stat.S_IMODE(s.st_mode) == 0o600)
    for suffix in ('-wal', '-shm'):
        side = Path(str(p) + suffix)
        if os.path.lexists(side):
            side = safe(side); state = side.stat()
            require(stat.S_ISREG(state.st_mode) and state.st_nlink == 1)
            require(state.st_uid == uid and state.st_gid == gid and stat.S_IMODE(state.st_mode) == 0o600)
    return [s.st_dev, s.st_ino]


def service_uid():
    user = pwd.getpwnam('emberstage')
    require((user.pw_uid, user.pw_gid) == SERVICE_ID)
    require(run(['/usr/bin/systemctl', 'show', UNIT, '--value', '-p', 'User']).strip() == b'emberstage')
    return user.pw_uid, user.pw_gid


def runner(mode, database, schema_path=None, request=None):
    uid, gid = service_uid()
    request = {**(request or {}), 'host': True, 'uid': uid, 'gid': gid,
               'host_netns': os.stat('/proc/self/ns/net').st_ino,
               'host_mntns': os.stat('/proc/self/ns/mnt').st_ino,
               'host_pidns': os.stat('/proc/self/ns/pid').st_ino}
    if schema_path:
        request['schema_sha256'] = digest(trusted(schema_path).read_bytes())
    args = ['/usr/bin/unshare', '--mount', '--propagation=private', '--net', '--pid', '--fork', '--kill-child', '--mount-proc',
            '/usr/bin/setpriv', '--reuid=' + str(uid), '--regid=' + str(gid), '--clear-groups', '--no-new-privs',
            NODE, '--disable-warning=ExperimentalWarning', RUNNER, mode, database]
    if schema_path:
        args.append(schema_path)
    return json.loads(run(args, encoded(request)))


def backup(destination):
    # Even mode=ro SQLite may CREATE live WAL/SHM. Never open live SQLite as
    # root: use the same isolated service-UID runner as migration/inspection.
    identity(); uid, gid = service_uid()
    scratch = backup_scratch(destination, uid, gid)
    temporary = scratch / 'backup.db'
    result = runner('backup', DATABASE, request={'destination': str(temporary)})
    temporary = safe(temporary); state = temporary.stat()
    require(stat.S_ISREG(state.st_mode) and state.st_nlink == 1)
    require(state.st_uid == uid and state.st_gid == gid and stat.S_IMODE(state.st_mode) == 0o600)
    write_new(destination, b'')  # Retained transaction backup remains root-only.
    os.chown(destination, 0, 0)
    shutil.copyfile(temporary, destination)
    require(digest(destination.read_bytes()) == result['backup_sha256'])
    with open(destination, 'rb') as f:
        os.fsync(f.fileno())
    syncdir(destination.parent); identity()


def backup_scratch(destination, uid, gid):
    scratch = parent(Path('/run') / ('emberstage-org-backup-' + digest(str(destination).encode())[:32]))
    require(not os.path.lexists(scratch))
    scratch.mkdir(mode=0o700); os.chown(scratch, uid, gid)
    return scratch


def clone(tx, backup_path, label):
    uid, gid = service_uid()
    scratch = safe(Path('/run') / ('emberstage-org-' + tx.name + '-' + label))
    require(not os.path.lexists(scratch)); parent(scratch)
    scratch.mkdir(mode=0o700); os.chown(scratch, uid, gid)
    path = scratch / 'clone.db'
    shutil.copyfile(trusted(backup_path, True), path)
    os.chmod(path, 0o600); os.chown(path, uid, gid)
    return path


def rehearse(tx, new_dir, label, snapshot=None):
    backup_path = tx / (label + '.backup.db')
    if snapshot is None:
        backup(backup_path)
    else:
        require(snapshot == backup_path)
    path = clone(tx, backup_path, label)
    result = runner('rehearse', path, new_dir / 'server/src/auth-schema.js')
    require(result['idempotent'] is True)
    require(result['projection'] == result['before']['tables'])
    return {**result, 'backup_sha256': digest(backup_path.read_bytes())}


def current():
    trusted(ROOT); trusted(ROOT / 'releases')
    p = ROOT / 'current'; require(p.is_symlink())
    link = os.readlink(p)
    require(re.fullmatch(r'releases/[a-f0-9]{64}', link))
    trusted(ROOT / link)
    return link.split('/')[1]


def switch(expected, target, label):
    require(current() == expected and HEX.fullmatch(target))
    trusted(ROOT / 'releases' / target)
    p = parent(ROOT / ('.current.org-' + label)); require(not os.path.lexists(p))
    os.symlink('releases/' + target, p)
    require(current() == expected)
    os.replace(p, ROOT / 'current'); syncdir(ROOT); require(current() == target)


def unit_state():
    names = ['ActiveState', 'SubState', 'MainPID', 'ControlPID', 'ControlGroup', 'NRestarts']
    raw = run(['/usr/bin/systemctl', 'show', UNIT, *['--property=' + n for n in names]]).decode()
    out = dict(line.split('=', 1) for line in raw.splitlines())
    require(set(out) == set(names))
    return out


def cgroup_empty(state):
    raw = state['ControlGroup']
    if not raw:
        return state['MainPID'] == state['ControlPID'] == '0'
    require(raw.startswith('/') and '..' not in Path(raw).parts and raw != '/')
    p = safe(CGROUP / raw.lstrip('/'))
    if not p.exists():
        return True
    for base, _, _ in os.walk(p):
        for name in ['cgroup.procs', 'cgroup.threads']:
            f = safe(Path(base) / name)
            require(f.is_file())
            if f.read_text().strip():
                return False
    return True


def prove_stopped():
    s = unit_state()
    require(s['ActiveState'] == 'inactive' and s['SubState'] == 'dead')
    require(s['MainPID'] == s['ControlPID'] == '0' and cgroup_empty(s))


def stop():
    run(['/usr/bin/systemctl', 'stop', UNIT]); prove_stopped()


def start():
    prove_stopped(); run(['/usr/bin/systemctl', 'start', UNIT])


def fetch(path):
    req = urllib.request.Request(ORIGIN + path, headers={'Accept': '*/*'})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    deadline = time.monotonic() + 15
    while True:
        try:
            with opener.open(req, timeout=5) as r:
                require(r.url == ORIGIN + path)
                return r.status, dict((k.lower(), v) for k, v in r.headers.items()), r.read(8 * MAX)
        except urllib.error.HTTPError as e:
            if e.code not in (502, 503, 504) or time.monotonic() >= deadline:
                return e.code, {}, b''
        except urllib.error.URLError:
            if time.monotonic() >= deadline:
                raise
        time.sleep(0.25)


def auth_contract(config):
    require(config.get('google', {}).get('enabled') is True)
    require(config.get('facebook', {}).get('enabled') is True)
    require(config.get('twitch', {}).get('enabled', False) is False)
    require(config.get('features', {}).get('twoFactor') is False)


def health(j, old=False):
    expected = BASE if old else j['release']
    require(current() == expected)
    state = unit_state()
    require(state['ActiveState'] == 'active' and int(state['MainPID']) > 0 and state['NRestarts'] == '0')
    content = release_tree(ROOT / 'releases' / expected, 62 if old else 63,
                           BASE_MANIFEST if old else j['manifest'])
    for route, name in [('/app', 'server/public/app.html'), ('/app/app.css', 'server/public/app.css'),
                         ('/app/app.js', 'server/public/app.js'), ('/app/sentry-browser.js', 'server/public/sentry-browser.js')]:
        code, headers, body = fetch(route)
        require(code == 200 and digest(body) == digest(content[name]))
        if route == '/app':
            require(SENTRY in headers.get('content-security-policy', ''))
        if route.endswith('sentry-browser.js'):
            require(b'Sentry' in body and len(body) > 10000)
    code, _, body = fetch('/api/auth/config'); require(code == 200)
    if not old:
        auth_contract(json.loads(body))
    require(fetch('/api/auth/me')[0] == 401)
    if not old:
        require(fetch('/api/workspaces/org-release-proof/invitations')[0] in (401, 403))
    runner('health', DATABASE, request={'schema': j['migration']['after']['schema']})
    require(identity() == j['db_identity'] and protected() == j['protected'])
    require(deps(ROOT / 'releases' / expected) == j['dependencies'])
    require(unit_state() == state)  # Same PID, no automatic restart during probes.


def active_journals():
    # Shared lock fences concurrent controllers; retained journals fence dormant
    # interrupted transactions as well. Unknown/malformed phases fail closed.
    for root in FOREIGN_ROOTS:
        if not os.path.lexists(root):
            continue
        trusted(root)
        for base, dirs, files in os.walk(root, followlinks=False):
            trusted(base)
            if 'journal.json' in files:
                value = json.loads(trusted(Path(base) / 'journal.json', True).read_bytes())
                require(value.get('phase') in FOREIGN_TERMINAL)
                # A verified terminal transaction contains inert rehearsal
                # artifacts, including service-owned clone directories. They
                # are not independent deployment journals; never traverse them.
                dirs.clear()
            for name in list(dirs):
                p = Path(base) / name
                if p == RETENTION:
                    dirs.remove(name)
                else:
                    trusted(p)
            for name in files:
                if name == 'journal.json' or (name.startswith('static-release-') and name.endswith('.json')):
                    value = json.loads(trusted(Path(base) / name, True).read_bytes())
                    require(value.get('phase') in FOREIGN_TERMINAL)
    if not RETENTION.exists():
        return []
    trusted(RETENTION, True); active = []
    for p in RETENTION.iterdir():
        trusted(p, True); require(p.is_dir())
        j = trusted(p / 'journal.json', True)
        value = json.loads(j.read_bytes())
        if value.get('phase') not in TERMINAL:
            active.append(p.name)
    return active


def tools_binding():
    return {'controller': metadata(trusted(Path(__file__).absolute()))['sha256'],
            'runner': metadata(trusted(RUNNER))['sha256'],
            'node': metadata(trusted(NODE))['sha256']}


def preflight():
    require(os.geteuid() == 0)
    binding = instance_binding(); require(binding == {'instance': INSTANCE, 'account': ACCOUNT, 'ip': IP, 'origin': ORIGIN})
    identity(); service_uid(); trusted(ROOT); trusted(ROOT / 'releases')
    return binding


def stage(payload_file, payload_sha):
    binding = preflight(); require(current() == BASE and HEX.fullmatch(payload_sha))
    payload = safe(payload_file); require(payload.is_file() and payload.stat().st_size < 8 * MAX)
    raw = payload.read_bytes(); old = base_tree(); content = payload_overlay(old, raw, payload_sha)
    release = digest(bundle(content)); require(release != BASE)
    require(not active_journals())
    if not RETENTION.exists():
        parent(RETENTION); RETENTION.mkdir(mode=0o700); syncdir(RETENTION.parent)
    trusted(RETENTION, True); tx = parent(RETENTION / payload_sha)
    require(not os.path.lexists(tx)); tx.mkdir(mode=0o700); syncdir(RETENTION)
    j = {'phase': 'staging', 'payload': payload_sha, 'release': release, 'base': BASE,
         'base_manifest': BASE_MANIFEST, 'source': SOURCE, 'binding': binding,
         'tools': tools_binding(), 'db_identity': identity(), 'protected': protected(),
         'dependencies': deps(ROOT / 'releases' / BASE), 'manifest': digest(sums(content)),
         'path_hashes': {p: digest(data) for p, data in content.items()}, 'frozen_dependencies': DEPENDENCIES}
    journal_write(tx, j)
    try:
        write_new(tx / 'payload.json', raw)
        new_dir = parent(ROOT / 'releases' / release); require(not os.path.lexists(new_dir))
        new_dir.mkdir(mode=0o755); os.chmod(new_dir, 0o755); syncdir(new_dir.parent)
        for p, data in sorted(content.items()):
            target = new_dir / p
            for directory in reversed(target.parents):
                if not directory.exists():
                    parent(directory); directory.mkdir(mode=0o755); os.chmod(directory, 0o755); syncdir(directory.parent)
            write_new(target, data, 0o644)
        write_new(new_dir / 'SHA256SUMS', sums(content), 0o644)
        shutil.copytree(ROOT / 'releases' / BASE / 'server/node_modules', new_dir / 'server/node_modules', symlinks=True)
        require(release_tree(new_dir, 63, j['manifest']) == content and deps(new_dir) == j['dependencies'])
        j['rehearsal'] = rehearse(tx, new_dir, 'stage')
        # Old startup compatibility proven on the upgraded stage clone as well.
        compatibility = clone(tx, tx / 'stage.backup.db', 'stage-compat')
        runner('rehearse', compatibility, new_dir / 'server/src/auth-schema.js')
        runner('compatibility', compatibility, ROOT / 'releases' / BASE / 'server/src/auth-schema.js')
        require(current() == BASE and protected() == j['protected'] and identity() == j['db_identity'])
        receipt = {k: v for k, v in j.items() if k != 'phase'}
        write_new(tx / 'receipt.json', encoded(receipt))
        j['receipt'] = digest(encoded(receipt)); j['phase'] = 'staged'
        journal_write(tx, j)
        print('EMBERSTAGE_ORG_STAGED', payload_sha, release, j['receipt'], flush=True)
    except BaseException:
        j['phase'] = 'stage_failed'; journal_write(tx, j); raise


def load(payload_sha, release, receipt_sha):
    binding = preflight()
    require(all(HEX.fullmatch(s) for s in [payload_sha, release, receipt_sha]))
    tx = trusted(RETENTION / payload_sha, True)
    j = json.loads(trusted(tx / 'journal.json', True).read_bytes())
    raw_receipt = trusted(tx / 'receipt.json', True).read_bytes()
    require(digest(raw_receipt) == receipt_sha == j['receipt'])
    receipt = json.loads(raw_receipt)
    for k, v in receipt.items():
        require(j[k] == v)
    require(j['payload'] == payload_sha and j['release'] == release and j['base'] == BASE)
    require(j['source'] == SOURCE and j['binding'] == binding and j['tools'] == tools_binding())
    require(active_journals() == [payload_sha])
    require(protected() == j['protected'] and identity() == j['db_identity'])
    old = base_tree()
    content = payload_overlay(old, trusted(tx / 'payload.json', True).read_bytes(), payload_sha)
    require(digest(bundle(content)) == release and digest(sums(content)) == j['manifest'])
    require(release_tree(ROOT / 'releases' / release, 63, j['manifest']) == content)
    require(deps(ROOT / 'releases' / BASE) == deps(ROOT / 'releases' / release) == j['dependencies'])
    require(j['frozen_dependencies'] == DEPENDENCIES and j['rehearsal']['idempotent'] is True)
    require(digest(trusted(tx / 'stage.backup.db', True).read_bytes()) == j['rehearsal']['backup_sha256'])
    if 'migration' in j:
        require(digest(trusted(tx / 'activation.backup.db', True).read_bytes()) == j['migration']['backup_sha256'])
    return tx, j


def contain(tx, j):
    # SIGTERM cannot interrupt containment. Never infer whether COMMIT happened.
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    # The durable armed journal already exists. Storage failure MUST NOT prevent
    # stop/cgroup proof; record the outcome only after containment was attempted.
    try:
        stop(); j['contained_stopped'] = True
    except BaseException:
        j['contained_stopped'] = False
    j['phase'] = 'reconcile_required'
    journal_write(tx, j)


def activate(payload_sha, release, receipt_sha):
    tx, j = load(payload_sha, release, receipt_sha)
    # Only the explicit pre-stop/no-mutation refusal is retryable. Armed or
    # post-stop failures remain reconciliation-only, never activation replay.
    require(j['phase'] in {'staged', 'activation_refused_active_streams'} and current() == BASE)
    j['activation_activity_initial'] = activity_counts()
    refuse_active_streams(tx, j, j['activation_activity_initial'])
    j['phase'] = 'activation_armed'; journal_write(tx, j)  # Before stop/DDL/symlink.
    # Deliberately OUTSIDE mutation containment: an active-stream refusal must
    # never call stop(), drain, clean up, or kill ffmpeg children.
    j['activation_activity_immediate'] = activity_counts()
    refuse_active_streams(tx, j, j['activation_activity_immediate'])
    try:
        stop(); require(protected() == j['protected'])
        j['activation_activity_stopped'] = activity_counts()
        require(not any(j['activation_activity_stopped'].values()))
        final_path = tx / 'activation.backup.db'; backup(final_path)
        prove_stopped()
        migration = rehearse(tx, ROOT / 'releases' / release, 'activation', final_path)
        j['migration'] = migration; j['phase'] = 'migration_armed'; journal_write(tx, j)
        prove_stopped(); require(protected() == j['protected'])
        live = runner('migrate', DATABASE, ROOT / 'releases' / release / 'server/src/auth-schema.js',
                      {'before': migration['before']})
        require(live == {k: v for k, v in migration.items() if k != 'backup_sha256'})
        require(identity() == j['db_identity']); prove_stopped()
        j['phase'] = 'schema_committed'; journal_write(tx, j)
        switch(BASE, release, payload_sha[:16]); j['phase'] = 'code_switched'; journal_write(tx, j)
        start(); health(j)
        j['phase'] = 'awaiting_finalize'; journal_write(tx, j)
        print('EMBERSTAGE_ORG_ACTIVATED_VERIFY_REQUIRED', release, flush=True)
    except BaseException:
        contain(tx, j); raise


def activity_counts():
    counts = runner('activity', DATABASE)
    require(set(counts) == {'stream_sessions', 'streaming_sessions', 'stream_workers', 'stream_session_destinations'})
    require(all(type(value) is int and value >= 0 for value in counts.values()))
    return counts


def refuse_active_streams(tx, journal, counts, operation='activation'):
    require(operation in {'activation', 'rollback'})
    if any(counts.values()):
        journal['phase'] = operation + '_refused_active_streams'
        journal_write(tx, journal)
        raise ValueError('ORG_RELEASE_ACTIVE_STREAMS_DENIED_NO_STOP')


def finalize(payload_sha, release, receipt_sha):
    tx, j = load(payload_sha, release, receipt_sha)
    require(j['phase'] == 'awaiting_finalize')
    try:
        health(j); j['phase'] = 'finalized'; journal_write(tx, j)
        print('EMBERSTAGE_ORG_FINALIZED', release, flush=True)
    except BaseException:
        contain(tx, j); raise


def rollback(payload_sha, release, receipt_sha):
    tx, j = load(payload_sha, release, receipt_sha)
    require(j['phase'] in {'activation_armed', 'migration_armed', 'schema_committed', 'code_switched',
                            'awaiting_finalize', 'reconcile_required', 'rollback_refused_active_streams'})
    require(current() in {BASE, release})
    j['rollback_activity_initial'] = activity_counts()
    refuse_active_streams(tx, j, j['rollback_activity_initial'], 'rollback')
    j['phase'] = 'rollback_armed'; journal_write(tx, j)
    # As with activation, pre-stop refusal is outside containment and retryable.
    j['rollback_activity_immediate'] = activity_counts()
    refuse_active_streams(tx, j, j['rollback_activity_immediate'], 'rollback')
    try:
        stop()
        j['rollback_activity_stopped'] = activity_counts()
        require(not any(j['rollback_activity_stopped'].values()))
        # No upgraded snapshot proof => migration outcome uncertain: stay stopped.
        require('migration' in j)
        runner('verify', DATABASE, request=j['migration'])
        backup(tx / 'rollback.backup.db')
        path = clone(tx, tx / 'rollback.backup.db', 'rollback-compat')
        runner('compatibility', path, ROOT / 'releases' / BASE / 'server/src/auth-schema.js')
        prove_stopped(); require(protected() == j['protected'])
        if current() == release:
            switch(release, BASE, 'rollback-' + payload_sha[:16])
        else:
            require(current() == BASE)
        runner('verify', DATABASE, request=j['migration']); start(); health(j, old=True)
        j['phase'] = 'rolled_back'; journal_write(tx, j)
        print('EMBERSTAGE_ORG_ROLLED_BACK_DB_RETAINED', BASE, flush=True)
    except BaseException:
        contain(tx, j); raise


def main():
    require(os.geteuid() == 0); os.umask(0o077)
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(SystemExit(143)))
    lock = parent(Path('/run/emberstage-static-release.lock'))
    fd = os.open(lock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        require(os.fstat(fd).st_uid == 0 and not os.fstat(fd).st_mode & 0o077)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        args = sys.argv[1:]
        if len(args) == 3 and args[0] == '--stage':
            stage(*args[1:])
        elif len(args) == 4 and args[0] in ['--activate', '--finalize', '--rollback']:
            {'--activate': activate, '--finalize': finalize, '--rollback': rollback}[args[0]](*args[1:])
        else:
            raise ValueError('USAGE')
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        print('EMBERSTAGE_ORG_DENIED_RECONCILE_IF_ARMED', file=sys.stderr, flush=True)
        sys.exit(1)
