#!/usr/bin/python3
"""One host-bound SES activation; guest-only bundle, retained code/config rollback.

--execute PAYLOAD_FILE PAYLOAD_SHA256
--finalize PAYLOAD_SHA256 NEW_RELEASE_SHA256
--rollback PAYLOAD_SHA256 NEW_RELEASE_SHA256

Payload: {"files": {"allowed/path": {"before_sha256": "..." or null,
"content": "exact UTF-8 bytes"} OR {"before_sha256": "...",
"changes": [{"before": "unique exact text", "after": "replacement"}]}}}.
Execute returns PREPARED_CUTOVER_VERIFY_REQUIRED, not deployment acceptance.
Parent owns headed UI confirmation and exact explicit finalization. No IAM actions.
"""
import fcntl
import hashlib
import io
import ipaddress
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import stat
import subprocess
import sys
import tarfile
import time
import urllib.request
import urllib.error

OLD = '9b02de7f7ccdd7167a206e2f6d223abf7c51f0786fdc8ebea5021c3349935013'
INSTANCE = 'i-0c84a5d8668e47d8b'
ACCOUNT = '962379336291'
ORIGIN = 'https://account.emberstage.live'
SENDER = 'noreply@emberstage.live'
ROOT = Path('/opt/emberstage')
RETENTION = Path('/var/backups/emberstage')
ENV = Path('/etc/emberstage/runtime.env')
DROPIN = Path('/etc/systemd/system/emberstage.service.d/ses.conf')
DATABASE = Path('/var/lib/emberstage/emberstage.db')
NODE = Path('/opt/node-v24.22.3-linux-x64/bin/node')
NPM = Path('/opt/node-v24.22.3-linux-x64/lib/node_modules/npm/bin/npm-cli.js')
DROPIN_NAME = 'server/deploy/personal-aws/ses.conf'
DROPIN_BYTES = (b'[Service]\n'
    b'# The attached instance profile can only send this portal\'s SES mail.\n'
    b'# Keep the base unit\'s IPv6 IMDS deny and all other sandbox settings.\n'
    b'IPAddressAllow=169.254.169.254/32\n')
ALLOWED = {'server/src/server.js', 'server/src/config.js', 'server/src/db.js',
           'server/src/ses-mailer.js', 'server/src/email-verification.js',
           'server/package.json', 'server/package-lock.json',
           'server/public/app.html', 'server/public/app.js', 'server/public/app.css', DROPIN_NAME}
NEW_FILES = {'server/src/ses-mailer.js', 'server/src/email-verification.js',
             'server/package-lock.json', DROPIN_NAME}
REQUIRED = ALLOWED - {'server/public/app.html', 'server/public/app.js', 'server/public/app.css'}
PROTECTED = ['/etc/nginx/nginx.conf', '/etc/nginx/emberstage-tls.conf',
             '/etc/systemd/system/emberstage.service',
             '/etc/systemd/system/emberstage-backup.service',
             '/etc/systemd/system/emberstage-backup.timer', '/usr/local/sbin/emberstage-backup']
HEX = re.compile(r'[a-f0-9]{64}')
MAX_FILE = 4 * 1024 * 1024
MAX_TOTAL = 128 * 1024 * 1024
PREFIX = 'EMBERSTAGE_EMAIL_RELEASE_'
ARMED_PHASES = {'rollback_armed_before_any_live_mutation',
                'new_code_env_dropin_current_rollback_armed',
                'prepared_cutover_verify_required_rollback_armed',
                'rollback_blocked_pending_or_unknown_no_old_code_restart'}
TERMINAL_PHASES = {'finalized_after_explicit_parent_ui_acceptance',
                   'rolled_back_old_code_env_dropin_live_db_retained',
                   'failed_before_live_mutation_artifacts_retained'}


def require(condition):
    if not condition:
        raise ValueError('BOUNDARY_DENIED')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def safe(path):
    """Reject links in every existing component, including dangling links."""
    path = Path(path).absolute()
    require('..' not in path.parts)
    for component in [path, *path.parents]:
        if os.path.lexists(component):
            require(not stat.S_ISLNK(component.lstat().st_mode))
    return path


def safe_tree(path):
    path = safe(path)
    for base, dirs, files in os.walk(path, followlinks=False):
        safe(base)
        for name in dirs + files:
            p = safe(Path(base) / name)
            require(p.is_dir() or p.is_file())
    return path


def write_parent(path):
    path = Path(path).absolute()
    safe(path.parent)
    # Production main is root-only. Synthetic unprivileged tests still enforce links.
    if os.geteuid() == 0:
        for parent in path.parents:
            if parent.exists():
                s = parent.stat()
                require(s.st_uid == 0 and not s.st_mode & 0o022)
    return path


def relative_name(name):
    require(isinstance(name, str) and bool(name) and '\\' not in name and '\x00' not in name)
    p = Path(name)
    require(not p.is_absolute() and '..' not in p.parts and str(p) == name)
    return name


def file_metadata(path):
    p = safe(path)
    s = p.stat()
    require(p.is_file())
    return {'uid': s.st_uid, 'gid': s.st_gid, 'mode': stat.S_IMODE(s.st_mode),
            'mtime_ns': s.st_mtime_ns, 'sha256': digest(p.read_bytes())}


def fsync_dir(path):
    fd = os.open(safe(path), os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def fsync_file(path):
    fd = os.open(safe(path), os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_new(path, data, mode=0o600):
    path = safe(write_parent(path))
    require(not os.path.lexists(path) and path.parent.is_dir())
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode)
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write(data)
            out.flush()
            os.fsync(out.fileno())
        os.chmod(path, mode)
        fsync_file(path)
        fsync_dir(path.parent)
    except BaseException:
        # Preserve partial transaction residue for reconciliation.
        raise


def atomic_file(path, data, stage, metadata):
    path, stage = safe(write_parent(path)), safe(write_parent(stage))
    require(path.parent.stat().st_dev == stage.parent.stat().st_dev)
    write_new(stage, data, metadata['mode'])
    os.chown(stage, metadata['uid'], metadata['gid'])
    os.utime(stage, ns=(metadata['mtime_ns'], metadata['mtime_ns']))
    fsync_file(stage)
    require(file_metadata(stage) == metadata)
    safe(path)
    os.replace(stage, path)
    fsync_dir(path.parent)
    if stage.parent != path.parent:
        fsync_dir(stage.parent)
    require(file_metadata(path) == metadata)


def replace_current(root, target, label, expected):
    root = safe(write_parent(Path(root) / 'current').parent)
    require(HEX.fullmatch(target) and HEX.fullmatch(expected))
    destination = safe(root / 'releases' / target)
    require(destination.is_dir())
    current = root / 'current'
    require(current.is_symlink() and os.readlink(current) == 'releases/' + expected)
    stage = safe(root / label)
    require(not os.path.lexists(stage) and stage.parent == root)
    os.symlink('releases/' + target, stage)
    os.replace(stage, current)  # Deliberately no target-directory semantics.
    fsync_dir(root)
    require(current.is_symlink() and os.readlink(current) == 'releases/' + target)


def manifest(data):
    result = {}
    for line in data.decode('utf-8').splitlines():
        h, name = line.split('  ', 1)
        relative_name(name)
        require(HEX.fullmatch(h) and name not in result and name != 'SHA256SUMS')
        result[name] = h
    require(23 <= len(result) <= 100)
    return result


def manifest_bytes(content):
    return ''.join(f'{digest(content[name])}  {name}\n' for name in sorted(content)).encode()


def load_old(path):
    path = safe_tree(path)
    for p in [path, *path.rglob('*')]:
        require(p.stat().st_uid == 0 and not p.stat().st_mode & 0o022)
    require(safe(path / 'SHA256SUMS').stat().st_size < MAX_FILE)
    expected = manifest(safe(path / 'SHA256SUMS').read_bytes())
    actual = {str(p.relative_to(path)) for p in path.rglob('*') if p.is_file()}
    require(actual == set(expected) | {'SHA256SUMS'})
    content = {}
    for name, h in expected.items():
        p = safe(path / name)
        require(p.stat().st_uid == 0 and not p.stat().st_mode & 0o022 and p.stat().st_size < MAX_FILE)
        content[name] = p.read_bytes()
        require(digest(content[name]) == h)
    require(sum(map(len, content.values())) < MAX_TOTAL)
    return content


def apply_payload(old, payload):
    require(isinstance(payload, dict) and set(payload) == {'files'})
    files = payload['files']
    require(isinstance(files, dict) and REQUIRED <= set(files) <= ALLOWED)
    result = dict(old)
    for name, spec in files.items():
        relative_name(name)
        require(isinstance(spec, dict) and 'before_sha256' in spec)
        original = old.get(name)
        if original is None:
            require(name in NEW_FILES and spec['before_sha256'] is None)
        else:
            require(spec['before_sha256'] == digest(original))
        if 'content' in spec:
            require(set(spec) == {'before_sha256', 'content'} and isinstance(spec['content'], str))
            replacement = spec['content'].encode('utf-8')
        else:
            require(set(spec) == {'before_sha256', 'changes'} and original is not None)
            changes = spec['changes']
            require(isinstance(changes, list) and 0 < len(changes) <= 100)
            replacement = original
            for change in changes:
                require(isinstance(change, dict) and set(change) == {'before', 'after'})
                require(isinstance(change['before'], str) and isinstance(change['after'], str))
                before, after = change['before'].encode(), change['after'].encode()
                require(before and replacement.count(before) == 1)
                replacement = replacement.replace(before, after, 1)
        require(len(replacement) < MAX_FILE)
        result[name] = replacement
    require(result[DROPIN_NAME] == DROPIN_BYTES)
    require(all(result[name] == data for name, data in old.items() if name not in ALLOWED))
    require(sum(map(len, result.values())) < MAX_TOTAL)
    return result


def bundle_bytes(content):
    data = dict(content)
    data['SHA256SUMS'] = manifest_bytes(content)
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode='w') as archive:
        for name in sorted(data):
            relative_name(name)
            info = tarfile.TarInfo(name)
            info.size = len(data[name])
            info.mode = 0o644
            info.uid = info.gid = info.mtime = 0
            archive.addfile(info, io.BytesIO(data[name]))
    return output.getvalue()


def verify_archive(data, expected):
    # Never extract tar members: even valid archives are staged via exclusive writes.
    require(len(data) < MAX_TOTAL)
    with tarfile.open(fileobj=io.BytesIO(data)) as archive:
        members = archive.getmembers()
        require(len(members) == len(expected) + 1 and len({m.name for m in members}) == len(members))
        require({m.name for m in members} == set(expected) | {'SHA256SUMS'})
        for member in members:
            relative_name(member.name)
            require(member.isfile() and member.size < MAX_FILE)
            content = archive.extractfile(member).read()
            if member.name == 'SHA256SUMS':
                require(manifest(content) == {n: digest(b) for n, b in expected.items()})
            else:
                require(content == expected[member.name])


def runtime_overlay(data):
    """Read known environment assignments without sourcing/eval or revealing values."""
    require(b'\x00' not in data)
    lines = data.decode('utf-8').splitlines(keepends=True)
    values, positions = {}, {}
    for index, line in enumerate(lines):
        stripped = line.strip()
        if not stripped or stripped.startswith('#'):
            continue
        match = re.fullmatch(r'([A-Z][A-Z0-9_]*)=(.*)', stripped)
        require(match is not None)
        key, value = match.groups()
        require(key not in values)
        if value.startswith(('"', "'")):
            require(len(value) >= 2 and value[-1] == value[0])
            value = value[1:-1]
        values[key], positions[key] = value, index
    require(values.get('APP_BASE_URL') == ORIGIN)
    require(values.get('DATABASE_URL') == str(DATABASE))
    require(values.get('NODE_ENV') == 'production')
    require(values.get('ENCRYPTION_SECRET') and values['ENCRYPTION_SECRET'] != 'default-super-secret-emberstage-encryption-key-for-mvp-setup')
    require(not any(key.startswith('AWS_') for key in values))
    for key, value in [('SES_REGION', 'us-east-1'), ('SES_FROM_EMAIL', SENDER)]:
        if key in positions:
            ending = '\r\n' if lines[positions[key]].endswith('\r\n') else '\n'
            lines[positions[key]] = f'{key}={value}{ending}'
        else:
            if lines and not lines[-1].endswith('\n'):
                lines[-1] += '\n'
            lines.append(f'{key}={value}\n')
    return ''.join(lines).encode()


def protected():
    result = {name: file_metadata(name) for name in PROTECTED}
    dropin_dir = safe(DROPIN.parent)
    if dropin_dir.exists():
        safe_tree(dropin_dir)
        require(dropin_dir.stat().st_uid == 0 and not dropin_dir.stat().st_mode & 0o022)
        for p in dropin_dir.rglob('*'):
            if p.is_file() and p != DROPIN:
                result[str(p)] = file_metadata(p)
    require(all(item['uid'] == 0 and not item['mode'] & 0o022 for item in result.values()))
    return result


def command(args, cwd=None, env=None, timeout=60):
    # Child output and exceptions never reach logs, JSON journals or coordinator errors.
    if env is None:
        env = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/root', 'LANG': 'C.UTF-8'}
    result = subprocess.run(args, cwd=cwd, env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=timeout)
    require(result.returncode == 0)
    return result.stdout


def clean_env(home):
    home = safe(home)
    user_config = safe(home / 'user.npmrc')
    global_config = safe(home / 'global.npmrc')
    require(home.is_dir() and not os.path.lexists(user_config) and not os.path.lexists(global_config))
    return {'PATH': str(NODE.parent) + ':/usr/bin:/bin', 'HOME': str(home), 'LANG': 'C.UTF-8',
            'AWS_EC2_METADATA_DISABLED': 'true', 'npm_config_cache': str(home / 'cache'),
            'npm_config_userconfig': str(user_config), 'npm_config_globalconfig': str(global_config),
            'npm_config_logs_max': '0', 'npm_config_loglevel': 'silent',
            'npm_config_registry': 'https://registry.npmjs.org/'}


def network_policy():
    result = {}
    for key in ['IPAddressDeny', 'IPAddressAllow']:
        output = command(['/usr/bin/systemctl', 'show', 'emberstage', '--value', '--property=' + key])
        result[key] = sorted({str(ipaddress.ip_network(item.decode(), strict=False)) for item in output.split()})
    return result


def validate_lock(content):
    package = json.loads(content['server/package.json'])
    lock = json.loads(content['server/package-lock.json'])
    dependencies = {'@aws-sdk/client-sesv2': '3.1179.0'}
    require(package.get('dependencies') == dependencies and not package.get('devDependencies'))
    require(lock.get('lockfileVersion') == 3 and lock['packages'][''].get('dependencies') == dependencies)
    require(lock['packages']['node_modules/@aws-sdk/client-sesv2']['version'] == '3.1179.0')
    for name, entry in lock['packages'].items():
        if name:
            relative_name(name)
            require(name.startswith('node_modules/') and not entry.get('link'))
            require(entry.get('resolved', '').startswith('https://registry.npmjs.org/'))
            require(re.fullmatch(r'sha512-[A-Za-z0-9+/]+={0,2}', entry.get('integrity', '')))


def verify_staged(path, content, dependency_hashes=None):
    safe_tree(path)
    for p in [Path(path), *Path(path).rglob('*')]:
        require(p.stat().st_uid == 0 and not p.stat().st_mode & 0o022)
    for name, data in content.items():
        p = safe(path / name)
        require(p.stat().st_uid == 0 and not p.stat().st_mode & 0o022 and p.read_bytes() == data)
    require((path / 'SHA256SUMS').read_bytes() == manifest_bytes(content))
    actual = {str(p.relative_to(path)) for p in path.rglob('*') if p.is_file()}
    deps = {name for name in actual if name.startswith('server/node_modules/')}
    require(actual == set(content) | {'SHA256SUMS'} | deps)
    hashes = {name: digest(safe(path / name).read_bytes()) for name in deps}
    if dependency_hashes is not None:
        require(hashes == dependency_hashes)
    return hashes


def schema_snapshot():
    safe(DATABASE)
    safe(str(DATABASE) + '-wal')
    safe(str(DATABASE) + '-shm')
    with sqlite3.connect('file:' + str(DATABASE) + '?mode=ro', uri=True) as db:
        require(db.execute('PRAGMA integrity_check').fetchone() == ('ok',))
        objects = db.execute("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name").fetchall()
        tables = {}
        for kind, name, _, _ in objects:
            if kind == 'table':
                require(re.fullmatch(r'[a-zA-Z_][a-zA-Z0-9_]*', name))
                tables[name] = db.execute('PRAGMA table_info("' + name + '")').fetchall()
        return {'objects': objects, 'tables': tables}


def verify_migration(before):
    after = schema_snapshot()
    for name, columns in before['tables'].items():
        current = after['tables'][name]
        if name == 'users':
            require(current[:len(columns)] == columns)
            added = current[len(columns):]
            require([(c[1], c[2], c[3], c[4]) for c in added] == [
                ('email_verification_required', 'INTEGER', 1, '0'), ('email_verified_at', 'TEXT', 0, None)])
        else:
            require(current == columns)
    old_objects = {obj[1]: obj for obj in before['objects']}
    new_objects = {obj[1]: obj for obj in after['objects']}
    require(set(new_objects) - set(old_objects) == {'email_verifications', 'email_send_attempts', 'idx_email_attempt_time', 'idx_email_attempt_user'})
    for name, obj in old_objects.items():
        if name != 'users':
            require(new_objects[name] == obj)


def fetch(url):
    # Bypass ambient proxy configuration for direct loopback and canonical HTTPS.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(url, timeout=5) as response:
        body = response.read(MAX_FILE + 1)
        require(len(body) <= MAX_FILE)
        return response.status, response.headers, body


def health(expected, email_enabled, old_auth, old_billing):
    ready = False
    for _ in range(30):
        try:
            status, _, _ = fetch('http://127.0.0.1:3000/api/auth/config')
            ready = status == 200
        except (urllib.error.URLError, OSError):
            pass
        if ready:
            break
        time.sleep(0.5)
    require(ready)
    command(['/usr/bin/systemctl', 'is-active', 'emberstage'])
    for origin in ['http://127.0.0.1:3000', ORIGIN]:
        status, headers, body = fetch(origin + '/api/auth/config')
        auth = json.loads(body)
        require(status == 200)
        require({k: v for k, v in auth.items() if k != 'emailVerification'} == old_auth)
        if email_enabled:
            require(headers.get('Cache-Control') == 'no-store')
            require(auth.get('emailVerification') == {'required': True, 'available': True})
        status, _, body = fetch(origin + '/api/billing/plan')
        require(status == 200 and json.loads(body) == old_billing)
    for route, name in {'/app': 'server/public/app.html', '/app/app.js': 'server/public/app.js', '/app/app.css': 'server/public/app.css'}.items():
        for origin in ['http://127.0.0.1:3000', ORIGIN]:
            status, headers, body = fetch(origin + route)
            require(status == 200 and digest(body) == expected[name])
            if email_enabled and route == '/app':
                require(headers.get('Referrer-Policy') == 'no-referrer')


def identity_proof():
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request('http://169.254.169.254/latest/api/token', method='PUT',
        headers={'X-aws-ec2-metadata-token-ttl-seconds': '60'})
    with opener.open(request, timeout=5) as response:
        token = response.read(4096).decode()
    require(token)
    request = urllib.request.Request('http://169.254.169.254/latest/dynamic/instance-identity/document',
        headers={'X-aws-ec2-metadata-token': token})
    with opener.open(request, timeout=5) as response:
        identity = json.loads(response.read(16384))
    require(identity.get('instanceId') == INSTANCE and identity.get('accountId') == ACCOUNT and identity.get('region') == 'us-east-1')
    del token, identity


def record(path, state, phase):
    state['phase'] = phase
    path = safe(write_parent(path))
    require(file_metadata(path)['uid'] == 0 and file_metadata(path)['mode'] == 0o600)
    # Journal bytes contain hashes/metadata/schema only, never environment bytes.
    data = json.dumps(state, sort_keys=True).encode()
    with path.open('wb') as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
    fsync_dir(path.parent)


def database_identity():
    s = safe(DATABASE).stat()
    return [s.st_dev, s.st_ino]


def signal_stop(signum, frame):
    raise RuntimeError('SIGNAL_CONTAINMENT')


def verify_state(state, email_enabled):
    require(protected() == state['protected'])
    require(database_identity() == state['database_identity'])
    require(file_metadata(ENV) == state['new_env_metadata' if email_enabled else 'old_env_metadata'])
    if email_enabled:
        require(file_metadata(DROPIN) == state['dropin_metadata'])
    else:
        require(not os.path.lexists(DROPIN))
    expected_policy = dict(state['old_network_policy'])
    if email_enabled:
        expected_policy['IPAddressAllow'] = sorted(set(expected_policy['IPAddressAllow']) | {'169.254.169.254/32'})
    require(network_policy() == expected_policy)


def rollback_service_stopped():
    output = command(['/usr/bin/systemctl', 'show', 'emberstage',
        '--property=ActiveState', '--property=SubState', '--property=MainPID',
        '--property=ControlPID', '--property=ControlGroup'])
    fields = {}
    for line in output.decode().splitlines():
        key, value = line.split('=', 1)
        require(key not in fields)
        fields[key] = value
    require(set(fields) == {'ActiveState', 'SubState', 'MainPID', 'ControlPID', 'ControlGroup'})
    require(fields['ActiveState'] == 'inactive' and fields['SubState'] == 'dead')
    require(fields['MainPID'] == '0' and fields['ControlPID'] == '0')
    require(fields['ControlGroup'] in ['', '/system.slice/emberstage.service'])
    # Ubuntu24 uses cgroup v2. Even an empty systemd property must not hide
    # remaining descendants in the service's known control group.
    require(safe('/sys/fs/cgroup/cgroup.controllers').is_file())
    group = safe('/sys/fs/cgroup/system.slice/emberstage.service')
    if group.exists():
        safe_tree(group)
        for directory in [group, *(p for p in group.rglob('*') if p.is_dir())]:
            for name in ['cgroup.procs', 'cgroup.threads']:
                require(not safe(directory / name).read_bytes().strip())
        events = dict(line.split() for line in safe(group / 'cgroup.events').read_text().splitlines())
        require(events.get('populated') == '0')


def pending_verification_count():
    safe(DATABASE)
    safe(str(DATABASE) + '-wal')
    safe(str(DATABASE) + '-shm')
    with sqlite3.connect('file:' + str(DATABASE) + '?mode=ro', uri=True) as db:
        columns = {row[1] for row in db.execute('PRAGMA table_info(users)').fetchall()}
        require(columns)
        if 'email_verification_required' not in columns:
            return 0  # Proven legacy schema, not an unreadable/missing table.
        if 'email_verified_at' not in columns:
            count = db.execute('SELECT COUNT(*) FROM users WHERE email_verification_required = 1').fetchone()[0]
            require(count == 0)
            return 0
        count = db.execute("SELECT COUNT(*) FROM users WHERE email_verification_required = 1 AND (email_verified_at IS NULL OR email_verified_at = '')").fetchone()[0]
        require(isinstance(count, int) and count >= 0)
        return count


def rollback_safe_to_reactivate():
    # Stop the only account writer before sampling the aggregate. Never restore
    # old auth code while a newly pending account can become authorized by it.
    try:
        command(['/usr/bin/systemctl', 'stop', 'emberstage'])
        stopped = False
        for _ in range(30):
            try:
                rollback_service_stopped()
                stopped = True
                break
            except (ValueError, OSError, subprocess.TimeoutExpired):
                time.sleep(0.2)
        require(stopped)
        require(pending_verification_count() == 0)
        rollback_service_stopped()  # Recheck after the read, before any old-code activation.
        return True
    except BaseException:
        # No restart, row mutation or DB restoration on pending/unknown state.
        print(PREFIX + 'BLOCK_RECONCILE_REQUIRED', flush=True)
        return False


def rollback(journal, state):
    require(state['old_release'] == OLD and HEX.fullmatch(state['new_release']) and HEX.fullmatch(state['payload_sha256']))
    if not rollback_safe_to_reactivate():
        record(journal, state, 'rollback_blocked_pending_or_unknown_no_old_code_restart')
        return False
    require(protected() == state['protected'] and database_identity() == state['database_identity'])
    current = ROOT / 'current'
    require(current.is_symlink() and os.readlink(current) in ['releases/' + OLD, 'releases/' + state['new_release']])
    backup = safe(journal.parent / 'runtime.env.rollback')
    require(file_metadata(backup) == state['old_env_metadata'])
    old_content = load_old(ROOT / 'releases' / OLD)
    if file_metadata(ENV) != state['old_env_metadata']:
        require(file_metadata(ENV) == state['new_env_metadata'])
        atomic_file(ENV, backup.read_bytes(), ENV.parent / ('.email-rollback-' + state['payload_sha256']), state['old_env_metadata'])
    if os.path.lexists(DROPIN):
        require(file_metadata(DROPIN) == state['dropin_metadata'])
        safe(DROPIN).unlink()  # Only the exact newly installed exception is removed.
        fsync_dir(DROPIN.parent)
    if os.readlink(current) != 'releases/' + OLD:
        replace_current(ROOT, OLD, '.email-current-rollback-' + state['payload_sha256'], state['new_release'])
    command(['/usr/bin/systemctl', 'daemon-reload'])
    command(['/usr/bin/systemctl', 'restart', 'emberstage'])
    health({n: digest(b) for n, b in old_content.items()}, False, state['old_auth'], state['old_billing'])
    verify_state(state, False)
    schema_snapshot()  # Current migrated DB retained; never restore an older DB.
    record(journal, state, 'rolled_back_old_code_env_dropin_live_db_retained')
    print(PREFIX + 'ROLLED_BACK_LIVE_DB_RETAINED', flush=True)
    return True


def no_armed_journals(retention):
    retention = safe(retention)
    for candidate in retention.iterdir():
        if not candidate.name.startswith('email-release-'):
            continue
        payload_hash = candidate.name.removeprefix('email-release-')
        require(HEX.fullmatch(payload_hash))
        candidate = safe(candidate)
        require(candidate.is_dir() and candidate.stat().st_uid == 0 and stat.S_IMODE(candidate.stat().st_mode) == 0o700)
        journal = safe(candidate / 'journal.json')
        require(journal.is_file() and journal.stat().st_uid == 0 and stat.S_IMODE(journal.stat().st_mode) == 0o600)
        require(journal.stat().st_size < MAX_FILE)
        previous = json.loads(journal.read_bytes())
        require(isinstance(previous, dict) and previous.get('payload_sha256') == payload_hash)
        require({'protected', 'database_identity', 'old_env_metadata', 'new_env_metadata',
                 'dropin_metadata', 'old_auth', 'old_billing', 'old_network_policy',
                 'old_manifest', 'new_manifest', 'schema_before', 'transaction_paths'} <= set(previous))
        for key in ['protected', 'old_env_metadata', 'new_env_metadata', 'dropin_metadata',
                    'old_auth', 'old_billing', 'old_network_policy', 'old_manifest', 'new_manifest', 'schema_before']:
            require(isinstance(previous[key], dict))
        require(isinstance(previous['database_identity'], list) and len(previous['database_identity']) == 2)
        require(all(isinstance(value, int) for value in previous['database_identity']))
        require(isinstance(previous['transaction_paths'], list) and all(isinstance(p, str) for p in previous['transaction_paths']))
        for key in ['old_env_metadata', 'new_env_metadata', 'dropin_metadata']:
            item = previous[key]
            require(set(item) == {'uid', 'gid', 'mode', 'mtime_ns', 'sha256'})
            require(all(isinstance(item[field], int) for field in ['uid', 'gid', 'mode', 'mtime_ns']))
            require(isinstance(item['sha256'], str) and HEX.fullmatch(item['sha256']))
        require(previous.get('old_release') == OLD and isinstance(previous.get('new_release'), str) and HEX.fullmatch(previous['new_release']))
        require(previous.get('phase') in ARMED_PHASES | TERMINAL_PHASES | {'validated_before_backup'})
        require(ARMED_PHASES.isdisjoint({previous['phase']}))


def execute(payload_path, payload_hash):
    require(HEX.fullmatch(payload_hash))
    payload_path = safe(payload_path)
    require(payload_path.stat().st_size < 16 * 1024 * 1024)
    payload_bytes = payload_path.read_bytes()
    require(digest(payload_bytes) == payload_hash)
    root, retention = safe(ROOT), safe(RETENTION)
    require(root.stat().st_uid == retention.stat().st_uid == 0)
    require(not root.stat().st_mode & 0o022 and stat.S_IMODE(retention.stat().st_mode) == 0o700)
    no_armed_journals(retention)
    releases = safe(root / 'releases')
    require(releases.is_dir() and releases.stat().st_uid == 0 and not releases.stat().st_mode & 0o022)
    current = root / 'current'
    require(current.is_symlink() and os.readlink(current) == 'releases/' + OLD)
    require(not os.path.lexists(DROPIN))
    old_content = load_old(root / 'releases' / OLD)
    require(not any(n.startswith('server/node_modules/') for n in old_content))
    require(not any(Path(n).name in ['.npmrc', '.env'] for n in old_content))
    content = apply_payload(old_content, json.loads(payload_bytes))
    validate_lock(content)
    archive = bundle_bytes(content)
    verify_archive(archive, content)
    new = digest(archive)
    require(new != OLD)
    original_env = safe(ENV).read_bytes()
    old_env_metadata = file_metadata(ENV)
    require(old_env_metadata['uid'] == 0 and old_env_metadata['gid'] == 0 and old_env_metadata['mode'] == 0o600)
    new_env = runtime_overlay(original_env)
    new_env_metadata = {**old_env_metadata, 'sha256': digest(new_env)}
    unit = safe('/etc/systemd/system/emberstage.service').read_bytes()
    for line in [b'IPAddressDeny=169.254.169.254/32', b'IPAddressDeny=fd00:ec2::254/128',
                 b'WorkingDirectory=/opt/emberstage/current/server', b'EnvironmentFile=/etc/emberstage/runtime.env',
                 b'ExecStart=/opt/node-v24.22.3-linux-x64/bin/node src/index.js']:
        require(line in unit.splitlines())
    baseline_protected = protected()
    old_network_policy = network_policy()
    require({'169.254.169.254/32', 'fd00:ec2::254/128'} <= set(old_network_policy['IPAddressDeny']))
    for address in ['169.254.169.254', 'fd00:ec2::254']:
        require(not any(ipaddress.ip_address(address) in ipaddress.ip_network(network)
                        for network in old_network_policy['IPAddressAllow']))
    before_schema = schema_snapshot()
    require('email_verifications' not in before_schema['tables'] and 'email_send_attempts' not in before_schema['tables'])
    require(not any(c[1] in ['email_verification_required', 'email_verified_at'] for c in before_schema['tables']['users']))
    status, _, body = fetch('http://127.0.0.1:3000/api/auth/config')
    require(status == 200)
    old_auth = json.loads(body)
    require('emailVerification' not in old_auth)
    status, _, body = fetch('http://127.0.0.1:3000/api/billing/plan')
    require(status == 200)
    old_billing = json.loads(body)
    for executable in [NODE, NPM]:
        safe(write_parent(executable))
        require(executable.stat().st_uid == 0 and not executable.stat().st_mode & 0o022)
    require(command([str(NODE), '--version']).strip() == b'v24.22.3')
    work = safe(write_parent(retention / ('email-release-' + payload_hash)))
    require(not os.path.lexists(work))
    work.mkdir(mode=0o700)
    fsync_dir(retention)
    journal = work / 'journal.json'
    write_new(journal, b'{}')
    state = {'old_release': OLD, 'new_release': new, 'payload_sha256': payload_hash,
             'protected': baseline_protected, 'database_identity': database_identity(),
             'old_env_metadata': old_env_metadata, 'new_env_metadata': new_env_metadata,
             'dropin_metadata': {'uid': 0, 'gid': 0, 'mode': 0o644, 'mtime_ns': 0, 'sha256': digest(DROPIN_BYTES)},
             'old_auth': old_auth, 'old_billing': old_billing, 'old_network_policy': old_network_policy,
             'old_manifest': {n: digest(b) for n, b in old_content.items()},
             'new_manifest': {n: digest(b) for n, b in content.items()}, 'schema_before': before_schema,
             'transaction_paths': [str(work), str(root / 'releases' / new),
                 str(ENV.parent / ('.email-env-stage-' + payload_hash)),
                 str(ENV.parent / ('.email-rollback-' + payload_hash)),
                 str(DROPIN.parent.parent / ('.email-ses-stage-' + payload_hash)),
                 str(root / ('.email-current-stage-' + payload_hash)),
                 str(root / ('.email-current-rollback-' + payload_hash))]}
    armed = False
    try:
        record(journal, state, 'validated_before_backup')
        require(command(['/usr/local/sbin/emberstage-backup']) == b'EMBERSTAGE_BACKUP_VERIFIED\n')
        print(PREFIX + 'BACKUP_VERIFIED', flush=True)
        write_new(work / 'release.tar', archive)
        write_new(work / 'payload.json', payload_bytes)
        write_new(work / 'runtime.env.rollback', original_env)
        os.chown(work / 'runtime.env.rollback', old_env_metadata['uid'], old_env_metadata['gid'])
        os.utime(work / 'runtime.env.rollback', ns=(old_env_metadata['mtime_ns'], old_env_metadata['mtime_ns']))
        fsync_file(work / 'runtime.env.rollback')
        require(file_metadata(work / 'runtime.env.rollback') == old_env_metadata)
        target = safe(write_parent(root / 'releases' / new))
        require(not os.path.lexists(target))
        target.mkdir(mode=0o755)
        fsync_dir(target.parent)
        for name, data in {**content, 'SHA256SUMS': manifest_bytes(content)}.items():
            p = safe(write_parent(target / name))
            p.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
            write_new(p, data, 0o644)
        # Root umask must not make staged code parents inaccessible to service UID.
        for base, dirs, _ in os.walk(target):
            os.chmod(safe(base), 0o755)
            fsync_dir(base)
        npm_home = work / 'npm-home'
        npm_home.mkdir(mode=0o700)
        command([str(NODE), str(NPM), 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
                cwd=target / 'server', env=clean_env(npm_home), timeout=180)
        safe_tree(target)
        for base, _, files in os.walk(target / 'server/node_modules'):
            os.chmod(safe(base), 0o755)
            for name in files:
                os.chmod(safe(Path(base) / name), 0o644)
        state['dependency_hashes'] = verify_staged(target, content)
        require(state['dependency_hashes'])
        require((target / 'server/node_modules/@aws-sdk/client-sesv2/package.json').is_file())
        for name in content:
            if name in ALLOWED and name.endswith('.js'):
                command([str(NODE), '--check', str(safe(target / name))], env=clean_env(npm_home))
        require(load_old(root / 'releases' / OLD) == old_content)
        verify_state(state, False)
        require(current.is_symlink() and os.readlink(current) == 'releases/' + OLD)
        record(journal, state, 'rollback_armed_before_any_live_mutation')
        armed = True
        atomic_file(ENV, new_env, ENV.parent / ('.email-env-stage-' + payload_hash), new_env_metadata)
        safe(write_parent(DROPIN.parent)).mkdir(mode=0o755, exist_ok=True)
        fsync_dir(DROPIN.parent.parent)
        # Stage outside the *.service.d directory: never load a partial drop-in.
        atomic_file(DROPIN, DROPIN_BYTES, DROPIN.parent.parent / ('.email-ses-stage-' + payload_hash), state['dropin_metadata'])
        require(file_metadata(DROPIN) == state['dropin_metadata'])
        replace_current(root, new, '.email-current-stage-' + payload_hash, OLD)
        record(journal, state, 'new_code_env_dropin_current_rollback_armed')
        command(['/usr/bin/systemctl', 'daemon-reload'])
        command(['/usr/bin/systemctl', 'restart', 'emberstage'])
        health(state['new_manifest'], True, old_auth, old_billing)
        verify_migration(before_schema)
        verify_state(state, True)
        verify_staged(target, content, state['dependency_hashes'])
        record(journal, state, 'prepared_cutover_verify_required_rollback_armed')
        print(PREFIX + 'SOURCE_AND_DEPENDENCIES_EXACT', flush=True)
        print(PREFIX + 'DB_SECRET_UNRELATED_CONFIG_PRESERVED', flush=True)
        print(PREFIX + 'PREPARED_CUTOVER_VERIFY_REQUIRED', flush=True)
        # Persisted rollback remains armed; no implicit commit after health checks.
        return 0
    except BaseException:
        if armed:
            try:
                rollback(journal, state)
            except BaseException:
                print(PREFIX + 'ROLLBACK_BLOCK_RECONCILE_REQUIRED', flush=True)
        else:
            record(journal, state, 'failed_before_live_mutation_artifacts_retained')
            print(PREFIX + 'FAILED_BEFORE_LIVE_MUTATION', flush=True)
        return 1


def finish(action, payload_hash, new):
    require(HEX.fullmatch(payload_hash) and HEX.fullmatch(new))
    journal = safe(RETENTION / ('email-release-' + payload_hash) / 'journal.json')
    require(file_metadata(journal)['uid'] == 0 and file_metadata(journal)['mode'] == 0o600)
    state = json.loads(journal.read_bytes())
    require(state['old_release'] == OLD and state['new_release'] == new and state['payload_sha256'] == payload_hash)
    if action == '--rollback':
        require(state['phase'] in ARMED_PHASES)
    else:
        require(state['phase'] == 'prepared_cutover_verify_required_rollback_armed')
    require(digest(safe(journal.parent / 'payload.json').read_bytes()) == payload_hash)
    archive = safe(journal.parent / 'release.tar').read_bytes()
    require(digest(archive) == new)
    content = apply_payload(load_old(ROOT / 'releases' / OLD), json.loads((journal.parent / 'payload.json').read_bytes()))
    verify_archive(archive, content)
    if action == '--rollback':
        try:
            return 0 if rollback(journal, state) else 1
        except BaseException:
            print(PREFIX + 'ROLLBACK_BLOCK_RECONCILE_REQUIRED', flush=True)
            return 1
    require((ROOT / 'current').is_symlink() and os.readlink(ROOT / 'current') == 'releases/' + new)
    verify_state(state, True)
    try:
        health(state['new_manifest'], True, state['old_auth'], state['old_billing'])
        # JSON roundtrip changes tuples into lists; normalize for exact metadata comparison.
        before = state['schema_before']
        before['objects'] = [tuple(obj) for obj in before['objects']]
        before['tables'] = {name: [tuple(c) for c in columns] for name, columns in before['tables'].items()}
        verify_migration(before)
        verify_staged(ROOT / 'releases' / new, content, state['dependency_hashes'])
        require(file_metadata(journal.parent / 'runtime.env.rollback') == state['old_env_metadata'])
        record(journal, state, 'finalized_after_explicit_parent_ui_acceptance')
        print(PREFIX + 'FINALIZED', flush=True)
        return 0
    except BaseException:
        try:
            rollback(journal, state)
        except BaseException:
            print(PREFIX + 'ROLLBACK_BLOCK_RECONCILE_REQUIRED', flush=True)
        return 1


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    try:
        require(len(args) == 3 and args[0] in ['--execute', '--finalize', '--rollback'] and os.geteuid() == 0)
        os.umask(0o077)
        for sig in [signal.SIGTERM, signal.SIGINT, signal.SIGHUP]:
            signal.signal(sig, signal_stop)
        identity_proof()
        lock_path = safe('/run/emberstage-static-release.lock')
        if not os.path.lexists(lock_path):
            write_new(lock_path, b'')
        require(lock_path.stat().st_uid == 0 and stat.S_IMODE(lock_path.stat().st_mode) == 0o600)
        with lock_path.open('r+b') as lock:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            if args[0] == '--execute':
                return execute(args[1], args[2])
            return finish(*args)
    except BaseException:
        print(PREFIX + 'BLOCK_RECONCILE_REQUIRED', flush=True)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
