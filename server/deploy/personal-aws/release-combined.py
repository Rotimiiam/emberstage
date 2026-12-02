#!/usr/bin/python3
"""One host-bound Sentry observability release; guest-only npm ci, retained code/env rollback.

--execute PAYLOAD_FILE PAYLOAD_SHA256
--finalize PAYLOAD_SHA256 NEW_RELEASE_SHA256
--rollback PAYLOAD_SHA256 NEW_RELEASE_SHA256

Payload: {"sentry_dsn": "https://...", "files": {"allowed/path": {"before_sha256": "..." or null,
"content": "exact UTF-8 bytes"} OR {"before_sha256": "...",
"changes": [{"before": "unique exact text", "after": "replacement"}]}}}.
Never restores an older database or modifies Better Auth/SES/Nango configuration.
"""
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import signal
import shutil
import sqlite3
import stat
import subprocess
import sys
import tarfile
import time
import urllib.error
import urllib.request

OLD = 'ad73d2166f3964882b7676ff6ca57e1bdad807f8c8a6368e046dce2177835a09'
BASE_MANIFEST_SHA256 = 'bcef081a8c2e781c258d30a7a3bc47f6ded05011eaf76464d319b736da2dc454'
INSTANCE = 'i-0c84a5d8668e47d8b'
ACCOUNT = '962379336291'
ORIGIN = 'https://account.emberstage.live'
SENTRY_HOST = 'o4512528699752448.ingest.de.sentry.io'
DB_IDENTITY = [66305, 310626]
ROOT = Path('/opt/emberstage')
RETENTION = Path('/var/backups/emberstage/combined')
ENV = Path('/etc/emberstage/runtime.env')
DATABASE = Path('/var/lib/emberstage/emberstage.db')
NODE = Path('/opt/node-v24.22.3-linux-x64/bin/node')
NPM = Path('/opt/node-v24.22.3-linux-x64/lib/node_modules/npm/bin/npm-cli.js')
NEW_FILES = {'server/src/auth-plugin-routes.js'}
CHANGED_FILES = {'server/public/app.css', 'server/public/app.html', 'server/public/app.js',
                 'server/src/account-auth.js', 'server/src/auth-schema.js', 'server/src/config.js',
                 'server/src/db.js', 'server/src/nango-client.js', 'server/src/server.js',
                 'server/src/ses-mailer.js'}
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
MAX_TOTAL = 128 * 1024 * 1024
PREFIX = 'EMBERSTAGE_COMBINED_RELEASE_'
ARMED_PHASES = {'rollback_armed_before_any_live_mutation',
                'new_code_env_current_rollback_armed',
                'prepared_cutover_verify_required_rollback_armed',
                'rollback_incomplete_reconcile_required'}
TERMINAL_PHASES = {'finalized_after_explicit_parent_verify',
                   'rolled_back_old_code_env_live_db_retained',
                   'failed_before_live_mutation_artifacts_retained'}


def require(condition):
    if not condition:
        raise ValueError('BOUNDARY_DENIED')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def safe(path):
    path = Path(path).absolute()
    require('..' not in path.parts)
    for component in [path, *path.parents]:
        if os.path.lexists(component):
            require(not stat.S_ISLNK(component.lstat().st_mode))
    return path


def safe_tree(path, skip_prefix=None):
    path = safe(path)
    for base, dirs, files in os.walk(path, followlinks=False):
        safe(base)
        rel = str(Path(base).relative_to(path))
        if skip_prefix and (rel == skip_prefix or rel.startswith(skip_prefix + '/')):
            continue
        for name in dirs + files:
            p = Path(base) / name
            if skip_prefix and str(p.relative_to(path)).startswith(skip_prefix + '/') and p.is_symlink():
                continue
            safe(p)
            require(p.is_dir() or p.is_file())
    return path


def write_parent(path):
    path = Path(path).absolute()
    safe(path.parent)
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
    destination = safe(root / 'releases' / target)
    require(destination.is_dir())
    current = root / 'current'
    require(current.is_symlink() and os.readlink(current) == 'releases/' + expected)
    stage = safe(root / label)
    require(not os.path.lexists(stage) and stage.parent == root)
    os.symlink('releases/' + target, stage)
    os.replace(stage, current)
    fsync_dir(root)
    require(current.is_symlink() and os.readlink(current) == 'releases/' + target)


def manifest(data, expected_entries):
    result = {}
    for line in data.decode('utf-8').splitlines():
        h, name = line.split('  ', 1)
        relative_name(name)
        require(HEX.fullmatch(h) and name not in result and name != 'SHA256SUMS')
        result[name] = h
    require(len(result) == expected_entries)
    return result


def manifest_bytes(content):
    return ''.join(f'{digest(content[name])}  {name}\n' for name in sorted(content)).encode()


def load_old(path):
    path = safe_tree(path, 'server/node_modules')
    for p in [path, *path.rglob('*')]:
        if str(p.relative_to(path)).startswith('server/node_modules/'):
            continue
        require(p.stat().st_uid == 0 and not p.stat().st_mode & 0o022)
    raw_sums = safe(path / 'SHA256SUMS')
    require(raw_sums.stat().st_size < MAX_FILE)
    sums_bytes = raw_sums.read_bytes()
    require(digest(sums_bytes) == BASE_MANIFEST_SHA256)
    expected = manifest(sums_bytes, 40)
    actual = {str(p.relative_to(path)) for p in path.rglob('*')
              if p.is_file() and not str(p.relative_to(path)).startswith('server/node_modules/')}
    require(actual == set(expected) | {'SHA256SUMS'})
    content = {}
    for name, h in expected.items():
        p = safe(path / name)
        require(p.stat().st_uid == 0 and not p.stat().st_mode & 0o022 and p.stat().st_size < MAX_FILE)
        content[name] = p.read_bytes()
        require(digest(content[name]) == h)
    require(sum(map(len, content.values())) < MAX_TOTAL)
    return content


def valid_dsn(dsn):
    require(isinstance(dsn, str) and '\n' not in dsn and '\r' not in dsn and '\x00' not in dsn)
    require(bool(re.fullmatch(rf'https://[a-f0-9]+@{re.escape(SENTRY_HOST)}/\d+', dsn)))
    return dsn


def apply_payload(old, payload):
    require(isinstance(payload, dict) and set(payload) == {'sentry_dsn', 'files'})
    dsn = valid_dsn(payload['sentry_dsn'])
    files = payload['files']
    require(isinstance(files, dict) and set(files) == ALLOWED)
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
    require(all(result[name] == data for name, data in old.items() if name not in ALLOWED))
    require(sum(map(len, result.values())) < MAX_TOTAL)
    return dsn, result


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


def runtime_overlay(data, dsn):
    """No environment change: all required config is already live. Validate only."""
    require(b'\x00' not in data and isinstance(dsn, str))
    lines = data.decode('utf-8').splitlines()
    values = {}
    for line in lines:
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
    require(values.get('APP_BASE_URL') == ORIGIN)
    require(values.get('DATABASE_URL') == str(DATABASE))
    require(values.get('NODE_ENV') == 'production')
    require(values.get('AUTH_SECRET') and len(values['AUTH_SECRET']) >= 32)
    require(values.get('ENCRYPTION_SECRET') and values['ENCRYPTION_SECRET'] != 'default-super-secret-emberstage-encryption-key-for-mvp-setup')
    require(values.get('SENTRY_DSN') == dsn)
    require(not any(key.startswith('AWS_') for key in values))
    return data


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


def validate_lock(content):
    for name, expected in FROZEN_DEPENDENCIES.items():
        require(digest(content[name]) == expected)
    require('server/node_modules/@sentry/node/package.json' not in content)


def verify_staged(path, content, dependency_hashes=None):
    path = safe(path)
    nm_root = (path / 'server/node_modules').resolve()
    for base, dirs, files in os.walk(path, followlinks=False):
        safe(base)
        for name in dirs + files:
            p = Path(base) / name
            rel = str(p.relative_to(path))
            if rel.startswith('server/node_modules/') and p.is_symlink():
                target = p.resolve()
                require(nm_root == target or nm_root in target.parents)
                continue
            safe(p)
            require(p.is_dir() or p.is_file())
            require(p.stat().st_uid == 0 and not p.stat().st_mode & 0o022)
    for name, data in content.items():
        p = safe(path / name)
        require(p.stat().st_uid == 0 and not p.stat().st_mode & 0o022 and p.read_bytes() == data)
    require((path / 'SHA256SUMS').read_bytes() == manifest_bytes(content))
    actual = {str(p.relative_to(path)) for p in path.rglob('*') if p.is_file() and not p.is_symlink()}
    deps = {name for name in actual if name.startswith('server/node_modules/')}
    require(actual == set(content) | {'SHA256SUMS'} | deps)
    require('server/node_modules/@sentry/node/package.json' in deps)
    hashes = {name: digest(safe(path / name).read_bytes()) for name in deps}
    if dependency_hashes is not None:
        require(hashes == dependency_hashes)
    return hashes


def stage_tree(path, content):
    path = safe(write_parent(path))
    require(not os.path.lexists(path))
    os.mkdir(path, 0o755)
    try:
        for name, data in sorted(content.items()):
            target = path / name
            for parent in list(target.parents)[::-1]:
                if not os.path.lexists(parent):
                    os.mkdir(parent, 0o755)
            write_new(target, data, 0o644)
        write_new(path / 'SHA256SUMS', manifest_bytes(content), 0o644)
        fsync_dir(path)
    except BaseException:
        raise


def db_check(path):
    p = safe(path)
    s = p.stat()
    require(p.is_file() and not s.st_mode & 0o002 and s.st_nlink == 1)
    for wal in (Path(str(p) + '-wal'), Path(str(p) + '-shm')):
        if wal.exists():
            require(wal.is_file() and stat.S_IMODE(wal.stat().st_mode) & 0o002 == 0)
    conn = sqlite3.connect(f'file:{p}?mode=ro', uri=True)
    try:
        require(conn.execute('PRAGMA integrity_check').fetchone() == ('ok',))
        users = conn.execute('SELECT COUNT(*) FROM users').fetchone()[0]
        devices = conn.execute('SELECT COUNT(*) FROM devices').fetchone()[0]
        return {'dev': s.st_dev, 'ino': s.st_ino, 'users': users, 'devices': devices}
    finally:
        conn.close()


def cgroup_empty(unit='emberstage.service'):
    path_raw = command(['/usr/bin/systemctl', 'show', unit, '--value', '--property=ControlGroup']).decode().strip()
    if not path_raw:
        return True
    cg = Path('/sys/fs/cgroup' + path_raw)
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


def health(release_sha):
    require(os.readlink(ROOT / 'current') == 'releases/' + release_sha)
    deadline = time.monotonic() + 15
    while True:
        try:
            with urllib.request.urlopen(ORIGIN + '/api/auth/config', timeout=5) as r:
                require(r.status == 200)
                cfg = json.loads(r.read())
                require(cfg.get('google', {}).get('enabled') is True)
            with urllib.request.urlopen(ORIGIN + '/app/sentry-browser.js', timeout=5) as r:
                require(r.status == 200)
                body = r.read()
                require(len(body) > 10000 and b'Sentry' in body)
            return
        except (urllib.error.URLError, urllib.error.HTTPError) as err:
            if time.monotonic() >= deadline:
                raise err
            time.sleep(0.5)


def instance_id():
    req = urllib.request.Request('http://169.254.169.254/latest/api/token', method='PUT',
                                 headers={'X-aws-ec2-metadata-token-ttl-seconds': '30'})
    with urllib.request.urlopen(req, timeout=2) as r:
        tok = r.read().decode()
    req2 = urllib.request.Request('http://169.254.169.254/latest/meta-data/instance-id',
                                  headers={'X-aws-ec2-metadata-token': tok})
    with urllib.request.urlopen(req2, timeout=2) as r:
        return r.read().decode().strip()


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


def execute(payload_file, payload_sha):
    require(os.geteuid() == 0)
    require(instance_id() == INSTANCE)
    require(HEX.fullmatch(payload_sha))
    pf = safe(payload_file)
    pbytes = pf.read_bytes()
    require(digest(pbytes) == payload_sha)
    payload = json.loads(pbytes)

    RETENTION.mkdir(parents=True, exist_ok=True)
    os.chmod(RETENTION, 0o700)
    require(not active_journals(RETENTION))

    old_dir = safe(ROOT / 'releases' / OLD)
    require(os.readlink(ROOT / 'current') == 'releases/' + OLD)
    old_content = load_old(old_dir)
    dsn, new_content = apply_payload(old_content, payload)
    validate_lock(new_content)
    new_sha = digest(bundle_bytes(new_content))
    new_dir = safe(ROOT / 'releases' / new_sha)
    require(not new_dir.exists())

    tx_dir = RETENTION / payload_sha
    require(not tx_dir.exists())

    env_meta = file_metadata(ENV)
    old_env = safe(ENV).read_bytes()
    new_env = runtime_overlay(old_env, dsn)
    prot_before = protected()
    db_before = db_check(DATABASE)
    require([db_before['dev'], db_before['ino']] == DB_IDENTITY)

    tx_dir.mkdir(mode=0o700)
    fsync_dir(RETENTION)
    journal_path = tx_dir / 'journal.json'
    journal = {
        'phase': 'rollback_armed_before_any_live_mutation',
        'old_release': OLD,
        'new_release': new_sha,
        'payload_sha256': payload_sha,
        'env_meta': env_meta,
        'db_before': db_before,
        'protected_before': prot_before,
    }
    write_journal(journal_path, journal)
    write_new(tx_dir / 'runtime.env.old', old_env, 0o600)
    write_new(tx_dir / 'runtime.env.new', new_env, 0o600)

    mutated = False
    try:
        stage_tree(new_dir, new_content)
        shutil.copytree(old_dir / 'server/node_modules', new_dir / 'server/node_modules', symlinks=False)
        dep_hashes = verify_staged(new_dir, new_content)
        journal['dependency_hashes'] = dep_hashes
        journal['new_manifest_sha256'] = digest(manifest_bytes(new_content))
        journal['phase'] = 'new_code_env_current_rollback_armed'
        write_journal(journal_path, journal)

        mutated = True
        stop_service()
        atomic_file(ENV, new_env, ENV.with_name(f'.runtime.env.combined.{payload_sha[:12]}'), env_meta)
        replace_current(ROOT, new_sha, f'.current.combined.{payload_sha[:12]}', OLD)
        start_service()
        health(new_sha)
        journal['phase'] = 'prepared_cutover_verify_required_rollback_armed'
        journal['db_after'] = db_check(DATABASE)
        require(journal['db_after'] == db_before)
        require(protected() == prot_before)
        write_journal(journal_path, journal)
        print(f'{PREFIX}PREPARED_CUTOVER_VERIFY_REQUIRED {new_sha}')
    except BaseException:
        recovery_ok = False
        try:
            if mutated:
                stop_service()
                if safe(ENV).read_bytes() != old_env:
                    atomic_file(ENV, old_env, ENV.with_name(f'.runtime.env.rb.{payload_sha[:12]}'), env_meta)
                if os.readlink(ROOT / 'current') != 'releases/' + OLD:
                    replace_current(ROOT, OLD, f'.current.rb.{payload_sha[:12]}', new_sha)
                start_service()
                health(OLD)
                journal['db_after'] = db_check(DATABASE)
                recovery_ok = True
            else:
                recovery_ok = False
        except BaseException:
            pass
        finally:
            journal['phase'] = failure_phase(mutated, recovery_ok)
            write_journal(journal_path, journal)
            raise


def finalize(payload_sha, new_sha):
    require(os.geteuid() == 0)
    tx_dir = safe(RETENTION / payload_sha)
    journal_path = safe(tx_dir / 'journal.json')
    journal = json.loads(journal_path.read_text())
    require(journal['phase'] == 'prepared_cutover_verify_required_rollback_armed')
    require(journal['new_release'] == new_sha)
    health(new_sha)
    require(db_check(DATABASE) == journal['db_before'])
    require(protected() == journal['protected_before'])
    journal['phase'] = 'finalized_after_explicit_parent_verify'
    write_journal(journal_path, journal)
    print(f'{PREFIX}FINALIZED {new_sha}')


def rollback(payload_sha, new_sha):
    require(os.geteuid() == 0)
    tx_dir = safe(RETENTION / payload_sha)
    journal_path = safe(tx_dir / 'journal.json')
    journal = json.loads(journal_path.read_text())
    require(journal['phase'] in ARMED_PHASES)
    require(journal['new_release'] == new_sha)
    old_env = safe(tx_dir / 'runtime.env.old').read_bytes()
    stop_service()
    if safe(ENV).read_bytes() != old_env:
        atomic_file(ENV, old_env, ENV.with_name(f'.runtime.env.rb.{payload_sha[:12]}'), journal['env_meta'])
    if os.readlink(ROOT / 'current') != 'releases/' + OLD:
        replace_current(ROOT, OLD, f'.current.rb.{payload_sha[:12]}', new_sha)
    start_service()
    health(OLD)
    journal['phase'] = 'rolled_back_old_code_env_live_db_retained'
    write_journal(journal_path, journal)
    print(f'{PREFIX}ROLLED_BACK {OLD}')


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
