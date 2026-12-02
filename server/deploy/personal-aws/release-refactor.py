#!/usr/bin/python3
"""One host-bound code-only refactor release; zero environment, database or dependency change.

--execute PAYLOAD_FILE PAYLOAD_SHA256
--finalize PAYLOAD_SHA256 NEW_RELEASE_SHA256
--rollback PAYLOAD_SHA256 NEW_RELEASE_SHA256

Payload: {"files": {"server/path": {"before_sha256": "<live sha256>" | null,
"content": "exact UTF-8 bytes"} OR {"before_sha256": "...",
"changes": [{"before": "unique exact text", "after": "replacement"}]}}}

Invariants this controller enforces:
* Exactly 24 paths may change: three live files and twenty-one new modules.
  tests/, camera rooms, dependencies and every other live path are rejected.
* The live release is re-verified at execution: SHA256SUMS digest, entry count,
  tree/manifest equality, per-file live hashes and frozen dependency hashes.
  The derived manifest digest is bound into the journal, never assumed.
* runtime.env is never rewritten. It is validated (identity policy), byte-compared
  before and after the cutover, and restored only if bytes somehow changed.
* The database is opened read-only (PRAGMA query_only) for integrity and count
  checks. It is never written, migrated, backed up or restored.
* server/node_modules is copied byte-for-byte from the live release; no npm ci.
* Rollback stops with cgroup proof, restores the code symlink, and refuses to
  start old code if a new-user/pending-account guard fires; that state stays
  stopped for parent reconciliation.
"""
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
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

OLD = '57093dc0acb8f3b2d0a938e2bebb3625e0ab757034646f68d715f3fb48980677'
# Verified live bindings (read-only preflight). The digest is re-derived from the
# live SHA256SUMS at execution and only bound into the journal after this match.
BASE_MANIFEST_SHA256 = 'a2ec3e88c8892e75e7c12759ac9899cf20fdeb1c97dd925441a37bc507da6ced'
BASE_MANIFEST_ENTRIES = 41
LIVE_CHANGED_HASHES = {
    'server/public/app.js': '40da1cfc3e37b043ad98c554bc251c7b064c6c6fd5329ebad935fa92bc2bbdba',
    'server/src/account-auth.js': '5919d1effa5407655475df5bbc017bbf8d686bf9e41e6198dc7c574f745dca53',
    'server/src/server.js': '2d8a8be16c8f5d6c1334a618d4489e8c77f2590e0e47e2ae94a6db540dbb63fa',
}
INSTANCE = 'i-0c84a5d8668e47d8b'
ACCOUNT = '962379336291'
ORIGIN = 'https://account.emberstage.live'
SENTRY_HOST = 'o4512528699752448.ingest.de.sentry.io'
DB_IDENTITY = [66305, 310626]
ROOT = Path('/opt/emberstage')
RETENTION = Path('/var/backups/emberstage/refactor')
ENV = Path('/etc/emberstage/runtime.env')
DATABASE = Path('/var/lib/emberstage/emberstage.db')
NODE = Path('/opt/node-v24.22.3-linux-x64/bin/node')
CGROUP_ROOT = Path('/sys/fs/cgroup')
NEW_FILES = {
    'server/src/account-auth-providers.js', 'server/src/billing-routes.js',
    'server/src/broadcast-routes.js', 'server/src/device-routes.js',
    'server/src/entitlements.js', 'server/src/http-kit.js',
    'server/src/paystack-client.js', 'server/src/paystack-ledger.js',
    'server/src/provider-data.js', 'server/src/provider-oauth.js',
    'server/src/provider-routes.js', 'server/src/publish-gateway.js',
    'server/src/request-auth.js', 'server/src/request-pipeline.js',
    'server/src/router.js', 'server/src/stream-control.js',
    'server/src/stream-ops.js', 'server/src/stream-publish.js',
    'server/src/stream-setup.js', 'server/src/stream-targets.js',
    'server/src/workspace-routes.js',
}
CHANGED_FILES = {'server/public/app.js', 'server/src/account-auth.js', 'server/src/server.js'}
ALLOWED = NEW_FILES | CHANGED_FILES
FROZEN_DEPENDENCIES = {'server/package.json': '87b6ebc3dc21eba1384a7ba983b7c73d01701bd41f561bbfe0fc7d74f4b4fea1',
                       'server/package-lock.json': '6782dde2a0a7900cff28a00c1422b888708d976d5168f653bccfc05aac270543'}
PROTECTED = ['/etc/nginx/nginx.conf', '/etc/nginx/emberstage-tls.conf',
             '/etc/systemd/system/emberstage.service',
             '/etc/systemd/system/emberstage.service.d/ses.conf',
             '/etc/systemd/system/emberstage-backup.service',
             '/etc/systemd/system/emberstage-backup.timer', '/usr/local/sbin/emberstage-backup']
HEX = re.compile(r'[a-f0-9]{64}')
MAX_FILE = 4 * 1024 * 1024
MAX_TOTAL = 32 * 1024 * 1024
MAX_PAYLOAD = 8 * 1024 * 1024
MAX_DEP_FILE = 64 * 1024 * 1024
MAX_DEP_ENTRIES = 200000
PREFIX = 'EMBERSTAGE_REFACTOR_RELEASE_'
ARMED_PHASES = {'rollback_armed_before_any_live_mutation',
                'new_code_current_no_env_change_rollback_armed',
                'prepared_cutover_verify_required_rollback_armed',
                'rollback_incomplete_reconcile_required',
                'rollback_blocked_new_users_reconcile_required'}
TERMINAL_PHASES = {'finalized_after_explicit_parent_verify',
                   'rolled_back_old_code_env_live_db_retained',
                   'failed_before_live_mutation_artifacts_retained'}
GUARD_FIELDS = ('users', 'devices', 'pending')


def require(condition):
    if not condition:
        raise ValueError('BOUNDARY_DENIED')


def emit(message):
    sys.stdout.write(message + '\n')
    sys.stdout.flush()


def is_root():
    return os.geteuid() == 0


def require_root():
    require(is_root())


def digest(data):
    return hashlib.sha256(data).hexdigest()


def safe(path):
    path = Path(path).absolute()
    require('..' not in path.parts)
    for component in [path, *path.parents]:
        if os.path.lexists(component):
            require(not stat.S_ISLNK(component.lstat().st_mode))
    return path


def write_parent(path):
    path = Path(path).absolute()
    safe(path.parent)
    if is_root():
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
    s = p.lstat()
    require(stat.S_ISREG(s.st_mode))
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
    with os.fdopen(fd, 'wb') as out:
        out.write(data)
        out.flush()
        os.fsync(out.fileno())
    os.chmod(path, mode)
    fsync_file(path)
    fsync_dir(path.parent)


def atomic_file(path, data, stage, metadata):
    path, stage = safe(write_parent(path)), safe(write_parent(stage))
    require(path.parent.stat().st_dev == stage.parent.stat().st_dev)
    write_new(stage, data, metadata['mode'])
    os.chown(stage, metadata['uid'], metadata['gid'])
    fsync_file(stage)
    got = file_metadata(stage)
    require(got['uid'] == metadata['uid'] and got['gid'] == metadata['gid']
            and got['mode'] == metadata['mode'] and got['sha256'] == digest(data))
    safe(path)
    os.replace(stage, path)
    fsync_dir(path.parent)
    if stage.parent != path.parent:
        fsync_dir(stage.parent)
    got_after = file_metadata(path)
    require(got_after['uid'] == metadata['uid'] and got_after['gid'] == metadata['gid']
            and got_after['mode'] == metadata['mode'] and got_after['sha256'] == digest(data))


def replace_current(root, target, label, expected):
    root = safe(write_parent(Path(root) / 'current').parent)
    require(HEX.fullmatch(target) and HEX.fullmatch(expected))
    destination = safe(Path(root) / 'releases' / target)
    require(destination.is_dir())
    current = Path(root) / 'current'
    require(current.is_symlink() and os.readlink(current) == 'releases/' + expected)
    stage = safe(Path(root) / label)
    require(not os.path.lexists(stage) and stage.parent == Path(root))
    os.symlink('releases/' + target, stage)
    os.replace(stage, current)
    fsync_dir(root)
    require(current.is_symlink() and os.readlink(current) == 'releases/' + target)


def manifest(data, expected_entries=None):
    result = {}
    for line in data.decode('utf-8').splitlines():
        require(line.count('  ') >= 1)
        h, name = line.split('  ', 1)
        relative_name(name)
        require(HEX.fullmatch(h) and name not in result and name != 'SHA256SUMS')
        require('node_modules' not in name.split('/'))
        result[name] = h
    require(0 < len(result) <= 4096)
    if expected_entries is not None:
        require(len(result) == expected_entries)
    return result


def hashes_of(content):
    return {name: digest(data) for name, data in content.items()}


def manifest_bytes(hashes):
    return ''.join(f'{hashes[name]}  {name}\n' for name in sorted(hashes)).encode()


def bundle_bytes(content):
    data = dict(content)
    data['SHA256SUMS'] = manifest_bytes(hashes_of(content))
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


def regular_files(path, skip_prefix=None):
    """Regular, non-symlink files under path; never descends through symlinks."""
    path = safe(path)
    found = set()
    for base, dirs, files in os.walk(path, followlinks=False):
        safe(base)
        dirs[:] = [d for d in dirs
                   if not (Path(base) / d).is_symlink()
                   and not (skip_prefix and str((Path(base) / d).relative_to(path)) == skip_prefix)]
        for name in files:
            p = Path(base) / name
            rel = str(p.relative_to(path))
            if skip_prefix and (rel == skip_prefix or rel.startswith(skip_prefix + '/')):
                continue
            if p.is_symlink():
                continue
            require(stat.S_ISREG(p.lstat().st_mode))
            found.add(rel)
    return found


def walk_release(path, allow_node_modules_links=False):
    """Reject symlinks (outside node_modules) and non-regular tree entries."""
    path = safe(path)
    require(path.is_dir())
    nm = path / 'server/node_modules'
    nm_root = nm.resolve() if nm.exists() else nm
    for base, dirs, files in os.walk(path, followlinks=False):
        safe(base)
        for name in dirs + files:
            p = Path(base) / name
            s = p.lstat()
            inside_nm = nm == p or nm in p.parents
            if stat.S_ISLNK(s.st_mode):
                require(allow_node_modules_links and inside_nm)
                link = os.readlink(p)
                require(not os.path.isabs(link))
                target = p.resolve()
                require(target.exists())
                require(target == nm_root or nm_root in target.parents)
                safe(target)
            else:
                require(stat.S_ISDIR(s.st_mode) or stat.S_ISREG(s.st_mode))
    return path


def load_old(path):
    """Re-derive the live release manifest digest and verify every live binding."""
    path = walk_release(path, allow_node_modules_links=True)
    for base, dirs, files in os.walk(path, followlinks=False):
        for p in [Path(base), *[Path(base) / name for name in files]]:
            rel = str(p.relative_to(path))
            if rel == 'server/node_modules' or rel.startswith('server/node_modules/'):
                continue
            s = p.lstat()
            require(not s.st_mode & 0o022)
            if is_root():
                require(s.st_uid == 0)
    raw_sums = safe(path / 'SHA256SUMS')
    s = raw_sums.lstat()
    require(stat.S_ISREG(s.st_mode) and s.st_size < MAX_FILE)
    sums_bytes = raw_sums.read_bytes()
    base_manifest_sha = digest(sums_bytes)
    require(base_manifest_sha == BASE_MANIFEST_SHA256)
    expected = manifest(sums_bytes, BASE_MANIFEST_ENTRIES)
    actual = regular_files(path, 'server/node_modules')
    require(actual == set(expected) | {'SHA256SUMS'})
    content = {}
    for name, h in expected.items():
        p = safe(path / name)
        s = p.lstat()
        require(stat.S_ISREG(s.st_mode) and s.st_size < MAX_FILE)
        require(not s.st_mode & 0o022)
        if is_root():
            require(s.st_uid == 0)
        content[name] = p.read_bytes()
        require(digest(content[name]) == h)
    require(sum(map(len, content.values())) < MAX_TOTAL)
    for name, expected_hash in LIVE_CHANGED_HASHES.items():
        require(name in content and digest(content[name]) == expected_hash)
    for name, expected_hash in FROZEN_DEPENDENCIES.items():
        require(name in content and digest(content[name]) == expected_hash)
    for name in NEW_FILES:
        require(name not in content)
    return content, base_manifest_sha


def env_values(data):
    require(b'\x00' not in data)
    values = {}
    for line in data.decode('utf-8').splitlines():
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
        values[key] = value
    return values


def env_policy(data):
    """No environment change: validate the live file and return it untouched."""
    values = env_values(data)
    require(values.get('APP_BASE_URL') == ORIGIN)
    require(values.get('DATABASE_URL') == str(DATABASE))
    require(values.get('NODE_ENV') == 'production')
    require(values.get('AUTH_SECRET') and len(values['AUTH_SECRET']) >= 32)
    require(values.get('ENCRYPTION_SECRET')
            and values['ENCRYPTION_SECRET'] != 'default-super-secret-emberstage-encryption-key-for-mvp-setup')
    require(bool(re.fullmatch(rf'https://[a-f0-9]+@{re.escape(SENTRY_HOST)}/\d+', values.get('SENTRY_DSN', ''))))
    require(not any(key.startswith('AWS_') for key in values))
    return data


def apply_payload(old, payload):
    require(isinstance(payload, dict) and set(payload) == {'files'})
    files = payload['files']
    require(isinstance(files, dict) and set(files) == ALLOWED)
    result = dict(old)
    for name, spec in files.items():
        relative_name(name)
        require(name in ALLOWED)
        require(isinstance(spec, dict) and 'before_sha256' in spec)
        original = old.get(name)
        if name in NEW_FILES:
            require(original is None and spec['before_sha256'] is None)
        else:
            require(original is not None)
            require(spec['before_sha256'] == digest(original) == LIVE_CHANGED_HASHES[name])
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
        require(0 < len(replacement) < MAX_FILE)
        result[name] = replacement
    require(set(result) == set(old) | NEW_FILES)
    require(all(result[name] == data for name, data in old.items() if name not in ALLOWED))
    require(sum(map(len, result.values())) < MAX_TOTAL)
    return result


def validate_dependencies(content):
    require(set(FROZEN_DEPENDENCIES) <= set(content))
    for name, expected in FROZEN_DEPENDENCIES.items():
        require(digest(content[name]) == expected)
    require(not FROZEN_DEPENDENCIES.keys() & ALLOWED)
    require(not any('node_modules' in name.split('/') for name in content))
    require('SHA256SUMS' not in content)


def dependency_fingerprint(release):
    release = safe(release)
    nm = safe(release / 'server/node_modules')
    require(nm.is_dir())
    nm_root = nm.resolve()
    lines = []
    for base, dirs, files in os.walk(nm, followlinks=False):
        safe(base)
        for name in sorted(dirs + files):
            p = Path(base) / name
            s = p.lstat()
            rel = str(p.relative_to(release))
            if stat.S_ISLNK(s.st_mode):
                link = os.readlink(p)
                require(not os.path.isabs(link))
                target = p.resolve()
                require(target.exists() and (target == nm_root or nm_root in target.parents))
                lines.append(f'L {rel} {link}')
            elif stat.S_ISREG(s.st_mode):
                require(s.st_size < MAX_DEP_FILE)
                require(not s.st_mode & 0o022)
                if is_root():
                    require(s.st_uid == 0)
                lines.append(f'F {rel} {digest(p.read_bytes())}')
            elif stat.S_ISDIR(s.st_mode):
                lines.append(f'D {rel}')
            else:
                raise ValueError('BOUNDARY_DENIED')
    require(0 < len(lines) <= MAX_DEP_ENTRIES)
    return digest('\n'.join(sorted(lines)).encode())


def stage_tree(path, content):
    path = safe(write_parent(path))
    require(not os.path.lexists(path))
    os.mkdir(path, 0o755)
    for name, data in sorted(content.items()):
        target = path / name
        for parent in list(target.parents)[::-1]:
            if not os.path.lexists(parent):
                os.mkdir(parent, 0o755)
        write_new(target, data, 0o644)
    write_new(path / 'SHA256SUMS', manifest_bytes(hashes_of(content)), 0o644)
    fsync_dir(path)


def verify_staged(path, content, expected_dependencies):
    path = walk_release(path, allow_node_modules_links=True)
    hashes = {}
    for name in content:
        p = safe(path / name)
        s = p.lstat()
        require(stat.S_ISREG(s.st_mode) and not s.st_mode & 0o022)
        if is_root():
            require(s.st_uid == 0)
        data = p.read_bytes()
        require(data == content[name])
        hashes[name] = digest(data)
    require(hashes == hashes_of(content))
    sums = safe(path / 'SHA256SUMS')
    require(sums.read_bytes() == manifest_bytes(hashes))
    on_disk = regular_files(path)
    deps = {name for name in on_disk if name.startswith('server/node_modules/')}
    require(on_disk == set(content) | {'SHA256SUMS'} | deps)
    require(deps and safe(path / 'server/node_modules').is_dir())
    fingerprint = dependency_fingerprint(path)
    require(fingerprint == expected_dependencies)
    return hashes, digest(manifest_bytes(hashes)), fingerprint


def db_state(path):
    """Read-only identity, integrity and count snapshot. Never writes."""
    p = safe(path)
    s = p.stat()
    require(stat.S_ISREG(s.st_mode) and not s.st_mode & 0o002 and s.st_nlink == 1)
    for suffix in ('-wal', '-shm'):
        side = Path(str(p) + suffix)
        if os.path.lexists(side):
            require(stat.S_ISREG(side.lstat().st_mode))
            require(not side.stat().st_mode & 0o002)
    conn = sqlite3.connect(f'file:{p}?mode=ro', uri=True)
    try:
        conn.execute('PRAGMA query_only=ON')
        integrity = conn.execute('PRAGMA integrity_check').fetchall()
        state = {'dev': s.st_dev, 'ino': s.st_ino, 'integrity_ok': integrity == [('ok',)]}
        state['users'] = conn.execute('SELECT COUNT(*) FROM users').fetchone()[0]
        state['devices'] = conn.execute('SELECT COUNT(*) FROM devices').fetchone()[0]
        state['pending'] = pending_accounts(conn)
        return state
    finally:
        conn.close()


def pending_accounts(conn):
    try:
        return conn.execute(
            'SELECT COUNT(*) FROM users WHERE email_verification_required=1 '
            'AND email_verified_at IS NULL').fetchone()[0]
    except sqlite3.Error:
        return None


def rollback_guard(after, before):
    """Reasons old code must not be restarted; empty means rollback is safe."""
    reasons = []
    if after.get('integrity_ok') is not True:
        reasons.append('integrity_check_failed')
    if [after.get('dev'), after.get('ino')] != [before.get('dev'), before.get('ino')]:
        reasons.append('db_identity_changed')
    for field in GUARD_FIELDS:
        current, prior = after.get(field), before.get(field)
        if current is None or prior is None:
            reasons.append(f'{field}_count_unavailable')
        elif current != prior:
            reasons.append(f'{field}_changed_since_cutover')
    return reasons


def failure_phase(mutated, recovery_ok):
    if not mutated:
        return 'failed_before_live_mutation_artifacts_retained'
    return 'rolled_back_old_code_env_live_db_retained' if recovery_ok else 'rollback_incomplete_reconcile_required'


def protected():
    result = {name: file_metadata(name) for name in PROTECTED}
    require(all(item['uid'] == 0 and not item['mode'] & 0o022 for item in result.values()))
    return result


def command(args, cwd=None, env=None, timeout=60):
    if env is None:
        env = {'PATH': '/usr/sbin:/usr/bin:/sbin:/bin', 'HOME': '/root', 'LANG': 'C.UTF-8'}
    result = subprocess.run(args, cwd=cwd, env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=timeout)
    require(result.returncode == 0)
    return result.stdout


def cgroup_empty(unit='emberstage.service'):
    path_raw = command(['/usr/bin/systemctl', 'show', unit, '--value', '--property=ControlGroup']).decode().strip()
    if not path_raw:
        return True
    cg = Path(str(CGROUP_ROOT) + path_raw)
    if not cg.exists():
        return True
    for name in ('cgroup.procs', 'cgroup.threads'):
        f = cg / name
        if f.exists() and f.read_text().strip():
            return False
    return True


def stop_service(unit='emberstage.service'):
    command(['/usr/bin/systemctl', 'stop', unit])
    for _ in range(40):
        state = command(['/usr/bin/systemctl', 'show', unit, '--value', '--property=ActiveState']).decode().strip()
        sub = command(['/usr/bin/systemctl', 'show', unit, '--value', '--property=SubState']).decode().strip()
        main_pid = command(['/usr/bin/systemctl', 'show', unit, '--value', '--property=MainPID']).decode().strip()
        ctrl_pid = command(['/usr/bin/systemctl', 'show', unit, '--value', '--property=ControlPID']).decode().strip()
        if state == 'inactive' and sub == 'dead' and main_pid == '0' and ctrl_pid == '0' and cgroup_empty(unit):
            return
        time.sleep(0.25)
    raise RuntimeError('SERVICE_STOP_TIMEOUT')


def start_service(unit='emberstage.service'):
    command(['/usr/bin/systemctl', 'start', unit])
    for _ in range(40):
        state = command(['/usr/bin/systemctl', 'is-active', unit]).decode().strip()
        if state == 'active':
            return
        time.sleep(0.25)
    raise RuntimeError('SERVICE_START_TIMEOUT')


def fetch(url, timeout=5):
    request = urllib.request.Request(url, method='GET', headers={'Accept': '*/*'})
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, {k.lower(): v for k, v in response.headers.items()}, response.read()
    except urllib.error.HTTPError as err:
        return err.code, {k.lower(): v for k, v in (err.headers or {}).items()}, b''


def health(release_sha, db_before=None, timeout=15):
    require(os.readlink(ROOT / 'current') == 'releases/' + release_sha)
    deadline = time.monotonic() + timeout
    while True:
        try:
            require(command(['/usr/bin/systemctl', 'is-active', 'emberstage.service']).strip() == b'active')
            status, headers, body = fetch(ORIGIN + '/app')
            require(status == 200)
            require(SENTRY_HOST in headers.get('content-security-policy', ''))
            require(b'Static Portal File Not Found' not in body and len(body) > 512)
            status, headers, body = fetch(ORIGIN + '/app/sentry-browser.js')
            require(status == 200 and len(body) > 10000 and b'Sentry' in body)
            status, headers, body = fetch(ORIGIN + '/api/auth/config')
            require(status == 200)
            config = json.loads(body)
            require(config.get('emailVerification', {}).get('required') is True)
            require(config.get('google', {}).get('enabled') is True)
            require(config.get('auth0', {}).get('enabled') is False)
            require(config.get('features', {}).get('twoFactor') is True)
            require(config.get('features', {}).get('multiSession') is True)
            if db_before is not None:
                require(db_state(DATABASE) == db_before)
            return
        except (ValueError, RuntimeError, OSError, urllib.error.URLError,
                urllib.error.HTTPError, json.JSONDecodeError):
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.5)


def instance_binding():
    request = urllib.request.Request('http://169.254.169.254/latest/api/token', method='PUT',
                                     headers={'X-aws-ec2-metadata-token-ttl-seconds': '30'})
    with urllib.request.urlopen(request, timeout=2) as response:
        token = response.read().decode()

    def get(path):
        req = urllib.request.Request('http://169.254.169.254' + path,
                                     headers={'X-aws-ec2-metadata-token': token})
        with urllib.request.urlopen(req, timeout=2) as response:
            return response.read().decode()

    instance = get('/latest/meta-data/instance-id').strip()
    document = json.loads(get('/latest/dynamic/instance-identity/document'))
    require(instance == INSTANCE)
    require(document.get('instanceId') == INSTANCE and document.get('accountId') == ACCOUNT)
    return {'instance': instance, 'account': document.get('accountId')}


def active_journals(retention):
    found = []
    if not retention.exists():
        return found
    for p in sorted(retention.iterdir()):
        j = p / 'journal.json'
        if j.exists():
            data = json.loads(j.read_text())
            if data.get('phase') not in TERMINAL_PHASES:
                found.append((p, data))
    return found


def write_journal(path, data):
    tmp = path.with_suffix('.tmp')
    if tmp.exists():
        tmp.unlink()
    write_new(tmp, json.dumps(data, indent=2, sort_keys=True).encode(), 0o600)
    os.replace(tmp, path)
    fsync_dir(path.parent)


def restore_old(journal, journal_path, payload_sha, new_sha, old_env):
    """Stop, restore env bytes if they drift, restore the code symlink, guard, start."""
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    stop_service()
    if safe(ENV).read_bytes() != old_env:
        atomic_file(ENV, old_env, ENV.with_name(f'.runtime.env.rb.{payload_sha[:12]}'), journal['env_meta'])
    require(safe(ENV).read_bytes() == old_env)
    if os.readlink(ROOT / 'current') != 'releases/' + OLD:
        replace_current(ROOT, OLD, f'.current.rb.{payload_sha[:12]}', new_sha)
    db_after = db_state(DATABASE)
    journal['db_after'] = db_after
    reasons = rollback_guard(db_after, journal['db_before'])
    if reasons:
        journal['rollback_blocked_reasons'] = reasons
        journal['phase'] = 'rollback_blocked_new_users_reconcile_required'
        write_journal(journal_path, journal)
        emit(f'{PREFIX}ROLLBACK_BLOCKED_NEW_USERS_RECONCILE_REQUIRED {OLD}')
        raise RuntimeError('ROLLBACK_BLOCKED_RECONCILE_REQUIRED')
    start_service()
    health(OLD, journal['db_before'])
    journal['phase'] = 'rolled_back_old_code_env_live_db_retained'
    write_journal(journal_path, journal)
    return db_after


def execute(payload_file, payload_sha):
    require_root()
    binding = instance_binding()
    require(binding['instance'] == INSTANCE and binding['account'] == ACCOUNT)
    require(HEX.fullmatch(payload_sha))
    payload_path = safe(payload_file)
    s = payload_path.stat()
    require(stat.S_ISREG(s.st_mode) and s.st_size <= MAX_PAYLOAD)
    payload_bytes = payload_path.read_bytes()
    require(digest(payload_bytes) == payload_sha)
    payload = json.loads(payload_bytes)

    RETENTION.mkdir(parents=True, exist_ok=True)
    os.chmod(RETENTION, 0o700)
    require(not active_journals(RETENTION))

    require(os.readlink(ROOT / 'current') == 'releases/' + OLD)
    old_dir = safe(ROOT / 'releases' / OLD)
    old_content, base_manifest_sha = load_old(old_dir)
    new_content = apply_payload(old_content, payload)
    validate_dependencies(new_content)
    new_sha = digest(bundle_bytes(new_content))
    require(new_sha != OLD)
    new_dir = safe(ROOT / 'releases' / new_sha)
    require(not os.path.lexists(new_dir))
    tx_dir = RETENTION / payload_sha
    require(not os.path.lexists(tx_dir))

    env_meta = file_metadata(ENV)
    require(stat.S_IMODE(env_meta['mode']) & 0o077 == 0)
    old_env = safe(ENV).read_bytes()
    require(env_policy(old_env) == old_env)
    prot_before = protected()
    db_before = db_state(DATABASE)
    require([db_before['dev'], db_before['ino']] == DB_IDENTITY)
    dependency_fingerprint_before = dependency_fingerprint(old_dir)

    tx_dir.mkdir(mode=0o700)
    fsync_dir(RETENTION)
    journal_path = tx_dir / 'journal.json'
    journal = {
        'phase': 'rollback_armed_before_any_live_mutation',
        'controller': 'release-refactor.py',
        'old_release': OLD,
        'new_release': new_sha,
        'payload_sha256': payload_sha,
        'instance': binding['instance'],
        'account': binding['account'],
        'origin': ORIGIN,
        'base_manifest_sha256': base_manifest_sha,
        'base_manifest_entries': BASE_MANIFEST_ENTRIES,
        'allowed_files': sorted(ALLOWED),
        'frozen_dependencies': dict(FROZEN_DEPENDENCIES),
        'live_changed_hashes': dict(LIVE_CHANGED_HASHES),
        'env_meta': env_meta,
        'env_sha256': digest(old_env),
        'db_before': db_before,
        'protected_before': prot_before,
        'dependency_fingerprint': dependency_fingerprint_before,
    }
    write_new(tx_dir / 'runtime.env.old', old_env, 0o600)
    write_journal(journal_path, journal)

    mutated = False
    try:
        stage_tree(new_dir, new_content)
        shutil.copytree(old_dir / 'server/node_modules', new_dir / 'server/node_modules', symlinks=True)
        staged_hashes, staged_manifest_sha, staged_fingerprint = verify_staged(
            new_dir, new_content, dependency_fingerprint_before)
        require(staged_hashes == hashes_of(new_content))
        journal['new_manifest_sha256'] = staged_manifest_sha
        journal['new_manifest_entries'] = len(staged_hashes)
        journal['dependency_fingerprint'] = staged_fingerprint
        journal['phase'] = 'new_code_current_no_env_change_rollback_armed'
        write_journal(journal_path, journal)
        require(safe(ENV).read_bytes() == old_env and file_metadata(ENV) == env_meta)

        mutated = True
        stop_service()
        replace_current(ROOT, new_sha, f'.current.refactor.{payload_sha[:12]}', OLD)
        start_service()
        health(new_sha, db_before)
        require(safe(ENV).read_bytes() == old_env and file_metadata(ENV) == env_meta)
        journal['phase'] = 'prepared_cutover_verify_required_rollback_armed'
        journal['db_after'] = db_state(DATABASE)
        journal['protected_after'] = protected()
        require(journal['db_after'] == db_before)
        require(journal['protected_after'] == prot_before)
        write_journal(journal_path, journal)
        emit(f'{PREFIX}PREPARED_CUTOVER_VERIFY_REQUIRED {new_sha}')
    except BaseException:
        recovery_ok = False
        try:
            if mutated:
                restore_old(journal, journal_path, payload_sha, new_sha, old_env)
                recovery_ok = True
        except BaseException:
            pass
        finally:
            if journal.get('phase') != 'rollback_blocked_new_users_reconcile_required':
                journal['phase'] = failure_phase(mutated, recovery_ok)
            write_journal(journal_path, journal)
            raise


def finalize(payload_sha, new_sha):
    require_root()
    tx_dir = safe(RETENTION / payload_sha)
    journal_path = safe(tx_dir / 'journal.json')
    journal = json.loads(journal_path.read_text())
    require(journal['phase'] == 'prepared_cutover_verify_required_rollback_armed')
    require(journal['new_release'] == new_sha)
    require(safe(ENV).read_bytes() == safe(tx_dir / 'runtime.env.old').read_bytes())
    health(new_sha, journal['db_before'])
    require(db_state(DATABASE) == journal['db_before'])
    require(protected() == journal['protected_before'])
    journal['phase'] = 'finalized_after_explicit_parent_verify'
    write_journal(journal_path, journal)
    emit(f'{PREFIX}FINALIZED {new_sha}')


def rollback(payload_sha, new_sha):
    require_root()
    tx_dir = safe(RETENTION / payload_sha)
    journal_path = safe(tx_dir / 'journal.json')
    journal = json.loads(journal_path.read_text())
    require(journal['phase'] in ARMED_PHASES)
    require(journal['new_release'] == new_sha)
    old_env = safe(tx_dir / 'runtime.env.old').read_bytes()
    try:
        restore_old(journal, journal_path, payload_sha, new_sha, old_env)
    except BaseException:
        if journal.get('phase') != 'rollback_blocked_new_users_reconcile_required':
            journal['phase'] = 'rollback_incomplete_reconcile_required'
            write_journal(journal_path, journal)
        raise
    emit(f'{PREFIX}ROLLED_BACK {OLD}')


def main():
    os.umask(0o022)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(128 + signal.SIGTERM))
    lock_fd = os.open('/run/emberstage-static-release.lock', os.O_CREAT | os.O_RDWR, 0o600)
    fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    try:
        args = sys.argv[1:]
        if len(args) == 3 and args[0] == '--execute':
            execute(args[1], args[2])
        elif len(args) == 3 and args[0] == '--finalize':
            finalize(args[1], args[2])
        elif len(args) == 3 and args[0] == '--rollback':
            rollback(args[1], args[2])
        else:
            raise ValueError('USAGE')
    finally:
        os.close(lock_fd)


if __name__ == '__main__':
    main()
