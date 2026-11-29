#!/usr/bin/python3
"""One exact static-only guest release; preserve live DB/secret and code rollback."""
import fcntl
import hashlib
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

OLD = 'f8620d63907cd71902cfb6ca6d4d3e27ef79be72bf37644c53e61f3af347957a'
SOURCE_MANIFEST_SHA256 = '543ace85272cd1f2a333f1e5f02f8b08023e7247ceb50b739aa10baefb9267b3'
SOURCE_DEPENDENCY_TREE_SHA256 = 'aa140309070baa0789fb9cd71ab968656b32d0756a1632663cd0216340e1b82a'
INSTANCE = 'i-0c84a5d8668e47d8b'
ORIGIN = 'https://account.emberstage.live'
ALLOWED = {'server/public/app.html', 'server/public/app.css', 'server/public/app.js',
           'assets/brand/favicon.svg', 'assets/brand/emberstage-logo.svg',
           'assets/brand/emberstage-wordmark.svg',
           'assets/css/emberstage_brand.css'}
PROTECTED = ['/etc/emberstage/runtime.env', '/etc/nginx/nginx.conf',
             '/etc/nginx/emberstage-tls.conf', '/etc/systemd/system/emberstage.service',
             '/etc/systemd/system/emberstage.service.d/ses.conf',
             '/etc/systemd/system/emberstage-backup.service',
             '/etc/systemd/system/emberstage-backup.timer']


def safe(path):
    path = Path(path).absolute()
    assert not any(p.is_symlink() for p in [path, *path.parents])
    return path


def digest(data):
    return hashlib.sha256(data).hexdigest()


def protected():
    result = {}
    for raw in PROTECTED:
        p = safe(raw); s = p.stat()
        result[raw] = [s.st_uid, s.st_gid, s.st_mode, s.st_ino, digest(p.read_bytes())]
    assert result['/etc/emberstage/runtime.env'][0] == 0
    assert result['/etc/emberstage/runtime.env'][2] & 0o777 == 0o600
    return result


def manifest(data):
    result = {}
    for line in data.decode().splitlines():
        h, n = line.split('  ', 1)
        assert re.fullmatch('[a-f0-9]{64}', h) and n not in result
        p = Path(n)
        assert not p.is_absolute() and '..' not in p.parts
        result[n] = h
    assert len(result) == 29
    return result


def pinned_manifest(data):
    assert digest(data) == SOURCE_MANIFEST_SHA256
    return manifest(data)


def dependency_inventory(release, owner=0):
    release = safe(release)
    root = safe(release / 'server/node_modules')
    assert root.is_dir()
    entries = []
    for path in sorted([root, *root.rglob('*')]):
        path = safe(path)
        info = path.lstat()
        assert info.st_uid == owner and not info.st_mode & 0o022
        mode = stat.S_IMODE(info.st_mode)
        if stat.S_ISDIR(info.st_mode):
            entries.append({'path': str(path.relative_to(release)), 'kind': 'dir', 'mode': mode, 'sha256': None})
        else:
            assert stat.S_ISREG(info.st_mode)
            entries.append({'path': str(path.relative_to(release)), 'kind': 'file', 'mode': mode,
                            'sha256': digest(path.read_bytes())})
    package = json.loads((release / 'server/package.json').read_bytes())
    lock = json.loads((release / 'server/package-lock.json').read_bytes())
    assert package['dependencies'].get('@aws-sdk/client-sesv2') == '3.1179.0'
    assert lock['packages']['node_modules/@aws-sdk/client-sesv2']['version'] == '3.1179.0'
    return entries


def dependency_digest(entries):
    return digest(json.dumps(entries, sort_keys=True, separators=(',', ':')).encode())


def command(args):
    r = subprocess.run(args, capture_output=True, timeout=60)
    assert r.returncode == 0
    return r


def fetch(url):
    with urllib.request.urlopen(url, timeout=10) as r:
        return r.status, r.read(4 * 1024 * 1024)


def health(expected):
    ready = False
    for _ in range(30):
        try:
            status, _ = fetch('http://127.0.0.1:3000/api/auth/config')
            ready = status == 200
        except (OSError, urllib.error.URLError):
            pass
        if ready:
            break
        time.sleep(0.5)
    assert ready
    command(['systemctl', 'is-active', 'emberstage'])
    status, body = fetch(ORIGIN + '/api/auth/config')
    auth = json.loads(body)
    assert status == 200 and not auth['google']['enabled'] and not auth['auth0']['enabled']
    email_verification = auth.get('emailVerification')
    assert isinstance(email_verification, dict)
    assert email_verification.get('required') is True and email_verification.get('available') is True
    status, body = fetch(ORIGIN + '/api/billing/plan')
    billing = json.loads(body)
    assert status == 200 and not billing['checkoutAvailable'] and billing['mode'] == 'unconfigured'
    routes = {'/app': 'server/public/app.html', '/app/app.css': 'server/public/app.css',
              '/app/app.js': 'server/public/app.js',
              '/assets/brand/favicon.svg': 'assets/brand/favicon.svg',
              '/assets/brand/emberstage-logo.svg': 'assets/brand/emberstage-logo.svg',
              '/assets/brand/emberstage-wordmark.svg': 'assets/brand/emberstage-wordmark.svg',
              '/assets/css/emberstage_brand.css': 'assets/css/emberstage_brand.css'}
    for route, file in routes.items():
        status, body = fetch(ORIGIN + route)
        assert status == 200 and digest(body) == expected[file]


state = {}
journal = None
armed = False
switched = False
start = time.monotonic()


def record(phase):
    state['phase'] = phase
    with journal.open('w') as f:
        json.dump(state, f, sort_keys=True)
        f.flush(); os.fsync(f.fileno())


def stop(signum, frame):
    raise RuntimeError('SIGNAL_CONTAINMENT')


def replace_current(target, label):
    link = safe('/opt/emberstage/' + label)
    assert not link.exists()
    os.symlink('releases/' + target, link)
    os.replace(link, '/opt/emberstage/current')  # no target-directory semantics
    fd = os.open('/opt/emberstage', os.O_RDONLY | os.O_DIRECTORY)
    try: os.fsync(fd)
    finally: os.close(fd)


try:
    assert os.geteuid() == 0 and sys.argv[1] == '--execute'
    bundle = safe(sys.argv[2]); new = sys.argv[3]
    assert re.fullmatch('[a-f0-9]{64}', new) and new != OLD
    os.umask(0o077)
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP): signal.signal(sig, stop)
    token_req = urllib.request.Request('http://169.254.169.254/latest/api/token',
        method='PUT', headers={'X-aws-ec2-metadata-token-ttl-seconds': '60'})
    with urllib.request.urlopen(token_req, timeout=10) as r: token = r.read().decode()
    req = urllib.request.Request('http://169.254.169.254/latest/dynamic/instance-identity/document',
        headers={'X-aws-ec2-metadata-token': token})
    with urllib.request.urlopen(req, timeout=10) as r: identity = json.load(r)
    assert identity['instanceId'] == INSTANCE and identity['accountId'] == '962379336291' and identity['region'] == 'us-east-1'
    del token, identity
    lock_path = safe('/run/emberstage-static-release.lock')
    lock = lock_path.open('a'); os.chmod(lock_path, 0o600)
    assert lock_path.stat().st_uid == 0
    fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    root = safe('/opt/emberstage'); old_path = safe(root / 'releases' / OLD)
    current = root / 'current'
    assert current.is_symlink() and os.readlink(current) == 'releases/' + OLD
    old_manifest = pinned_manifest(safe(old_path / 'SHA256SUMS').read_bytes())
    for n, h in old_manifest.items():
        p = safe(old_path / n); assert p.stat().st_uid == 0 and digest(p.read_bytes()) == h
    old_dependencies = dependency_inventory(old_path)
    assert dependency_digest(old_dependencies) == SOURCE_DEPENDENCY_TREE_SHA256
    assert digest(bundle.read_bytes()) == new
    with tarfile.open(bundle) as archive:
        members = archive.getmembers()
        assert len(members) == 30 and len({m.name for m in members}) == 30
        assert all(m.isfile() and m.size < 4 * 1024 * 1024 for m in members)
        new_manifest = manifest(archive.extractfile('SHA256SUMS').read())
        assert set(new_manifest) == set(old_manifest)
        assert {m.name for m in members} == set(new_manifest) | {'SHA256SUMS'}
        assert all(new_manifest[n] == old_manifest[n] for n in old_manifest if n not in ALLOWED)
        content = {m.name: archive.extractfile(m).read() for m in members}
        assert all(digest(content[n]) == h for n, h in new_manifest.items())
    state = {'old_release': OLD, 'new_release': new, 'protected': protected(),
             'dependency_tree_sha256': SOURCE_DEPENDENCY_TREE_SHA256}
    database = safe('/var/lib/emberstage/emberstage.db')
    db_stat = database.stat(); state['database_identity'] = [db_stat.st_dev, db_stat.st_ino]
    journal = safe('/var/backups/emberstage/static-release-' + new + '.json')
    journal.open('x').close(); journal.chmod(0o600)
    record('validated_before_backup')
    backup = command(['/usr/local/sbin/emberstage-backup'])
    assert backup.stdout == b'EMBERSTAGE_BACKUP_VERIFIED\n'
    print('EMBERSTAGE_STATIC_RELEASE_BACKUP_VERIFIED', flush=True)
    target = safe(root / 'releases' / new)
    assert not target.exists()
    os.umask(0o022)  # staged code directories must be traversable by service UID
    target.mkdir(mode=0o755)
    for n, data in content.items():
        p = safe(target / n)
        p.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
        p.write_bytes(data); p.chmod(0o644)
    shutil.copytree(old_path / 'server/node_modules', target / 'server/node_modules', symlinks=False,
                    copy_function=shutil.copy2)
    staged_dependencies = dependency_inventory(target)
    assert staged_dependencies == old_dependencies
    assert dependency_digest(staged_dependencies) == state['dependency_tree_sha256']
    dependency_files = {item['path'] for item in staged_dependencies if item['kind'] == 'file'}
    actual_files = {str(p.relative_to(target)) for p in target.rglob('*') if p.is_file()}
    assert actual_files == set(new_manifest) | {'SHA256SUMS'} | dependency_files
    os.umask(0o077)
    assert protected() == state['protected']
    assert current.is_symlink() and os.readlink(current) == 'releases/' + OLD
    record('rollback_armed_before_atomic_switch'); armed = True
    switch_start = time.monotonic()
    replace_current(new, '.current-stage-' + new)
    switched = True; record('new_code_current')
    command(['systemctl', 'restart', 'emberstage'])
    health(new_manifest)
    assert dependency_inventory(target) == old_dependencies
    assert protected() == state['protected']
    now = database.stat(); assert [now.st_dev, now.st_ino] == state['database_identity']
    with sqlite3.connect('file:' + str(database) + '?mode=ro', uri=True) as db:
        assert db.execute('PRAGMA integrity_check').fetchone() == ('ok',)
    state['transaction_ms'] = round((time.monotonic() - start) * 1000)
    state['restart_window_ms'] = round((time.monotonic() - switch_start) * 1000)
    record('committed_protected_state_preserved'); armed = False
    print('EMBERSTAGE_STATIC_RELEASE_SOURCE_EXACT')
    print('EMBERSTAGE_STATIC_RELEASE_DB_SECRET_CONFIG_PRESERVED')
    print('EMBERSTAGE_STATIC_RELEASE_ASSET_HASHES_VERIFIED')
    print('EMBERSTAGE_STATIC_RELEASE_COMMITTED')
except Exception:
    if armed:
        try:
            replace_current(OLD, '.current-rollback-' + state['new_release'])
            command(['systemctl', 'restart', 'emberstage'])
            health(old_manifest)
            assert dependency_inventory(old_path) == old_dependencies
            assert protected() == state['protected']
            record('rolled_back_old_code_live_db_retained')
            print('EMBERSTAGE_STATIC_RELEASE_ROLLED_BACK_CODE_ONLY')
        except Exception:
            print('EMBERSTAGE_STATIC_RELEASE_ROLLBACK_BLOCK_RECONCILE_REQUIRED')
    else:
        print('EMBERSTAGE_STATIC_RELEASE_FAILED_BEFORE_SWITCH')
    raise SystemExit(1)
