#!/usr/bin/env python3
"""One-use, host-bound single-worker preview release. Never restores a database.

SG8443 is managed separately, after host acceptance; rollback requires closing
that one new ingress rule first. The sealed-guest media proof is a prerequisite,
not repeated against production accounts. Historical controllers are not run.
"""
import fcntl
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import ssl
import stat
import sys
import tarfile
import time
import urllib.request

HERE = Path(__file__).resolve().parent
ENGINE_SHA = 'b0dfa7a1d8e8ebfa4c8dce8f000e495f31e52f42b50af2626c26c120265745bb'
engine_path = HERE / 'release-organizations.py'
if hashlib.sha256(engine_path.read_bytes()).hexdigest() != ENGINE_SHA:
    raise ValueError('ENGINE_MISMATCH')
spec = importlib.util.spec_from_file_location('preview_primitives', engine_path)
e = importlib.util.module_from_spec(spec)
spec.loader.exec_module(e)
# Both package metadata files are explicitly pinned in the approved overlay.
# The installed dependency tree remains frozen; no package manager is invoked.
e.DEPENDENCIES = {}
OLD = 'dd1c352da5f8aa6ee34022eb9fdd28cb95e860aef8c54d51eb864836e3f799eb'
SOURCE = Path('/opt/emberstage/preview-rehearsal-79f4b50')
TX = Path('/var/backups/emberstage/preview-79f4b50')
MODULE = Path('/opt/emberstage/modules/ngx_stream_module-1.24.0-2ubuntu7.21.so')
MODULE_SHA = 'd6f44a0b88b0e5155527e0c2311ea4aa3cca95c64239bba5b0fbc1243ace00b4'
ARCHIVE_SHA = '0b8fc4f9fc8ef056875d980f36a4e2b564a7e056c61c2382610808a4662876bf'
META_SHA = '6837a64ec93cd468fd628b4f27867ee77d79e4782c6605963af6425313e1451f'
NGINX_SHA = 'f8ee7e28bde69eda25aa95c61a890e21f071ca6f03415d70c457eb48877a0b31'
NGINX = Path('/etc/nginx/nginx.conf')
RTMPS = Path('/etc/nginx/emberstage-rtmps.conf')
DROPIN = Path('/etc/systemd/system/emberstage.service.d/preview.conf')
PREVIEW_ENV = Path('/etc/emberstage/preview.env')
CONFIG_PATHS = (NGINX, RTMPS, DROPIN, PREVIEW_ENV)
ENV_BYTES = b'STREAM_PREVIEW_ENABLED=true\nRTMP_INGEST_BASE_URL=rtmps://live.emberstage.live:8443/live\n'
LOCAL_SOURCE = 'rtmp://127.0.0.1/live'
TERMINAL = e.FOREIGN_TERMINAL | e.TERMINAL | {'finalized', 'rolled_back'}


def require(value, message='PREVIEW_RELEASE_BOUNDARY_DENIED'):
    if not value:
        raise ValueError(message)


def artifact_bindings():
    return {p.name: e.metadata(e.trusted(p))['sha256'] for p in (
        Path(__file__).absolute(), engine_path, HERE / 'preview.conf', HERE / 'rtmps-ingest.conf', Path(e.NODE))}


def config_bytes(old):
    require(e.digest(old) == NGINX_SHA, 'NGINX_BASE_MISMATCH')
    require(old.count(b'worker_processes auto;') == 1)
    new = old.replace(b'worker_processes auto;', b'worker_processes 1;')
    return {
        str(NGINX): (f'load_module {MODULE};\n'.encode() + new + f'\ninclude {RTMPS};\n'.encode()),
        str(RTMPS): (HERE / 'rtmps-ingest.conf').read_bytes(),
        str(DROPIN): (HERE / 'preview.conf').read_bytes() + f'EnvironmentFile={PREVIEW_ENV}\n'.encode(),
        str(PREVIEW_ENV): ENV_BYTES,
    }


def overlay(old, raw, metadata):
    require(e.digest(raw) == ARCHIVE_SHA and e.digest(metadata) == META_SHA)
    meta = json.loads(metadata)
    require(meta['live_base_expected'] == OLD and meta['unchanged_production_dependencies'] is True)
    expected = {'server/' + item['path']: item for item in meta['files']}
    require(len(expected) == 15)
    result = dict(old)
    with tarfile.open(fileobj=io.BytesIO(raw)) as tar:
        members = tar.getmembers()
        require(len(members) == 15 and {'server/' + m.name for m in members} == set(expected))
        for member in members:
            require(member.isfile()); e.relative(member.name)
            name = 'server/' + member.name
            entry = expected[name]
            require((e.digest(old[name]) if name in old else None) == entry['before_sha256'])
            data = tar.extractfile(member).read()
            require(len(data) == entry['size'] and e.digest(data) == entry['sha256'])
            result[name] = data
    require(len(result) == 66)
    return result


DB_SCRIPT = r'''
import hashlib,json,os,sqlite3,sys
assert (os.getuid(),os.getgid())==(999,988)
db=sqlite3.connect('file:/var/lib/emberstage/emberstage.db?mode=ro',uri=True,timeout=1)
db.execute('PRAGMA query_only=ON')
db.execute('BEGIN')
assert db.execute('PRAGMA integrity_check').fetchall()==[('ok',)]
assert db.execute('PRAGMA foreign_key_check').fetchall()==[]
schema=db.execute('SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name').fetchall()
tables={r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
activity={}
for table,terminal in {'stream_sessions':['stopped'],'streaming_sessions':['stopped'],'stream_workers':['stopped','failed'],'stream_session_destinations':['stopped','failed']}.items():
    activity[table]=db.execute('SELECT COUNT(*) FROM '+table+' WHERE status IS NULL OR status NOT IN ('+','.join('?' for _ in terminal)+')',terminal).fetchone()[0] if table in tables else 0
assert {'stream_sessions','stream_workers'}.issubset(tables)
value={'schema':hashlib.sha256(json.dumps(schema,separators=(',',':')).encode()).hexdigest(),'activity':activity}
if len(sys.argv)>1:
    target=sys.argv[1]
    fd=os.open(target,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600);os.close(fd)
    out=sqlite3.connect(target);db.backup(out);out.close()
    value['backup_sha256']=hashlib.sha256(open(target,'rb').read()).hexdigest()
db.close()
print(json.dumps(value))
'''


def database(backup=None):
    e.identity()
    args = ['/usr/bin/setpriv', '--reuid=999', '--regid=988', '--clear-groups', '--no-new-privs',
            '/usr/bin/python3', '-c', DB_SCRIPT]
    if backup:
        args.append(str(backup))
    result = json.loads(e.run(args)); e.identity()
    return result


def idle():
    result = database()
    require(not any(result['activity'].values()), 'ACTIVE_BROADCAST_REFUSED_NO_STOP')
    return result


def state(unit):
    names = ['ActiveState', 'SubState', 'MainPID', 'ControlPID', 'ControlGroup', 'NRestarts']
    return dict(line.split('=', 1) for line in e.run(
        ['/usr/bin/systemctl', 'show', unit, *['-p' + name for name in names]]).decode().splitlines())


def stop(unit):
    e.run(['/usr/bin/systemctl', 'stop', unit])
    s = state(unit)
    require(s['ActiveState'] == 'inactive' and s['MainPID'] == s['ControlPID'] == '0' and e.cgroup_empty(s))


def foreign_journals():
    for root in e.FOREIGN_ROOTS:
        if not root.exists():
            continue
        for base, dirs, files in os.walk(root):
            if Path(base) == TX:
                dirs.clear(); continue
            e.trusted(base)
            for name in files:
                if name == 'journal.json' or (name.startswith(('static-release-', 'lens-release-')) and name.endswith('.json')):
                    value = json.loads(e.trusted(Path(base) / name, True).read_bytes())
                    require(value.get('phase') in TERMINAL, 'FOREIGN_TRANSACTION_ACTIVE')
                    if name == 'journal.json':
                        dirs.clear()
            for name in dirs:
                e.trusted(Path(base) / name)


def protected():
    result = e.protected()
    # This deployment can only add its exact three config files and change main
    # nginx bytes. All preexisting siblings, renewal hooks and secrets stay exact.
    result['/etc/nginx'].pop(NGINX.name, None)
    result['/etc/nginx'].pop(RTMPS.name, None)
    result['/etc/systemd/system/emberstage.service.d'].pop(DROPIN.name, None)
    result['certificates'] = e.protected_inventory(Path('/etc/letsencrypt'))
    require(Path('/etc/letsencrypt/renewal-hooks/deploy/emberstage-nginx').stat().st_mode & 0o100)
    return result


def contracts():
    output = {}
    for route in ('/api/auth/config', '/api/billing/plan'):
        code, _, body = e.fetch(route); require(code == 200)
        output[route] = e.digest(e.encoded(json.loads(body)))
    return output


def verify_configs(j, new):
    for name in map(str, CONFIG_PATHS):
        p = Path(name)
        expected = j['config_after'][name] if new else j['config_before'][name]
        if expected is None:
            require(not os.path.lexists(p), 'CONFIG_DRIFT')
        else:
            actual = e.metadata(e.trusted(p))
            require(actual == expected, 'CONFIG_DRIFT')


def write_phase(j, phase):
    j['phase'] = phase
    e.journal_write(TX, j)


def load(receipt):
    require(e.HEX.fullmatch(receipt))
    raw = e.trusted(TX / 'receipt.json', True).read_bytes()
    require(e.digest(raw) == receipt)
    frozen = json.loads(raw)
    j = json.loads(e.trusted(TX / 'journal.json', True).read_bytes())
    require(j['receipt'] == receipt and j['release'] == frozen['release'])
    require(all(j.get(key) == value for key, value in frozen.items() if key != 'phase'), 'RECEIPT_JOURNAL_MISMATCH')
    require(j['tools'] == artifact_bindings())
    require(j['binding'] == e.instance_binding())
    foreign_journals()
    return j


def verify_staging(j):
    e.release_tree(e.ROOT / 'releases' / OLD, 63, OLD)
    e.release_tree(e.ROOT / 'releases' / j['release'], 66, j['release'])
    require(all(e.deps(e.ROOT / 'releases' / release) == j['dependencies'] for release in (OLD, j['release'])))
    require(e.metadata(e.trusted(MODULE))['sha256'] == MODULE_SHA)
    require(e.digest(e.trusted(TX / 'nginx.original').read_bytes()) == j['config_before'][str(NGINX)]['sha256'])


def stage():
    require(e.current() == OLD and not os.path.lexists(TX))
    e.preflight(); foreign_journals(); idle()
    old = e.release_tree(e.ROOT / 'releases' / OLD, 63, OLD)
    content = overlay(old, e.trusted(SOURCE / 'runtime-overlay.tar').read_bytes(),
                      e.trusted(SOURCE / 'overlay.json').read_bytes())
    module = e.trusted(SOURCE / 'module/usr/lib/nginx/modules/ngx_stream_module.so').read_bytes()
    require(e.digest(module) == MODULE_SHA and not os.path.lexists(MODULE))
    expected_configs = config_bytes(e.trusted(NGINX).read_bytes())
    require(all(not os.path.lexists(p) for p in CONFIG_PATHS if p != NGINX))
    j = {'phase': 'staging', 'created_at': time.time(), 'binding': e.instance_binding(), 'tools': artifact_bindings(),
         'release': e.digest(e.sums(content)), 'protected': protected(), 'contracts': contracts(),
         'dependencies': e.deps(e.ROOT / 'releases' / OLD), 'database': idle(),
         'service': state('emberstage.service'), 'nginx': state('nginx.service'),
         'config_before': {str(p): e.metadata(p) if p == NGINX else None for p in CONFIG_PATHS}, 'config_after': {}}
    require(all(j[k]['ActiveState'] == 'active' for k in ('service', 'nginx')))
    e.parent(TX).mkdir(mode=0o700); e.syncdir(TX.parent); e.journal_write(TX, j)
    e.write_new(TX / 'nginx.original', NGINX.read_bytes())
    # Same-filesystem atomic restore, prepared before any live mutation. The
    # original evidence remains retained even after this replacement is used.
    e.write_new(TX / 'nginx.rollback', NGINX.read_bytes(), j['config_before'][str(NGINX)]['mode'])
    stamp = j['config_before'][str(NGINX)]['mtime_ns']
    os.utime(TX / 'nginx.rollback', ns=(stamp, stamp))
    require(e.metadata(TX / 'nginx.rollback') == j['config_before'][str(NGINX)])
    require(all(p.parent.stat().st_dev == TX.stat().st_dev for p in CONFIG_PATHS))
    release = e.parent(e.ROOT / 'releases' / j['release'])
    require(not os.path.lexists(release))
    shutil.copytree(e.ROOT / 'releases' / OLD, release, symlinks=True)
    for name, data in content.items():
        p = e.parent(release / name)
        if p.exists():
            require(e.metadata(p)['sha256'] == e.digest(old[name])); p.write_bytes(data)
        else:
            e.write_new(p, data, 0o644)
    (release / 'SHA256SUMS').write_bytes(e.sums(content))
    require(e.release_tree(release, 66, j['release']) == content and e.deps(release) == j['dependencies'])
    if not MODULE.parent.exists():
        e.parent(MODULE.parent).mkdir(mode=0o755); os.chmod(MODULE.parent, 0o755)
    e.write_new(MODULE, module, 0o644)
    for index, p in enumerate(CONFIG_PATHS):
        target = TX / f'config-{index}'
        mode = 0o644 if p in (NGINX, RTMPS, DROPIN) else 0o600
        e.write_new(target, expected_configs[str(p)], mode)
        j['config_after'][str(p)] = e.metadata(target)
        e.write_new(TX / f'config-{index}.evidence', expected_configs[str(p)])
    # Validate the candidate with live certificates while SG8443 remains closed.
    # nginx -t parses only; it neither starts workers nor replaces the live config.
    candidate = expected_configs[str(NGINX)].replace(f'include {RTMPS};'.encode(), f'include {TX / "config-1"};'.encode())
    e.write_new(TX / 'nginx.check', candidate)
    e.run(['/usr/sbin/nginx', '-t', '-c', TX / 'nginx.check'])
    require(protected() == j['protected'] and contracts() == j['contracts'])
    require(state('emberstage.service') == j['service'] and state('nginx.service') == j['nginx'])
    verify_configs(j, False)
    j['phase'] = 'staged'
    raw = e.encoded(j); e.write_new(TX / 'receipt.json', raw)
    j['receipt'] = e.digest(raw); e.journal_write(TX, j)
    print(json.dumps({'phase': j['phase'], 'release': j['release'], 'receipt': j['receipt'], 'activation': False}))


def install_configs(j):
    verify_configs(j, False)
    for index, p in enumerate(CONFIG_PATHS):
        source = TX / f'config-{index}'
        require(e.metadata(source) == j['config_after'][str(p)])
        # No partially copied sibling in /etc. Each move is atomic; a crash
        # leaves this target at its exact before or after state.
        require(source.stat().st_dev == p.parent.stat().st_dev)
        os.replace(source, p); e.syncdir(p.parent); e.syncdir(TX)
    verify_configs(j, True)


def ingress_health(pid, nginx_pid):
    raw = e.run(['/usr/bin/ss', '-H', '-lntp']).decode()
    ports = {1935: [], 3000: [], 8443: [], 443: []}
    for line in raw.splitlines():
        fields = line.split()
        if len(fields) < 5:
            continue
        address, port = fields[3].rsplit(':', 1)
        if port.isdigit() and int(port) in ports:
            ports[int(port)].append((address, line))
    for port, owner in ((1935, nginx_pid), (3000, pid)):
        require(len(ports[port]) == 1 and ports[port][0][0] == '127.0.0.1')
        require(f'pid={owner},' in ports[port][0][1])
    for port in (8443, 443):
        require(len(ports[port]) == 1 and ports[port][0][0] == '0.0.0.0')
        require(f'pid={nginx_pid},' in ports[port][0][1])
    context = ssl.create_default_context()
    with socket.create_connection(('127.0.0.1', 8443), timeout=5) as conn:
        with context.wrap_socket(conn, server_hostname='live.emberstage.live') as tls:
            require(tls.version() in ('TLSv1.2', 'TLSv1.3'))
            pem = Path('/etc/letsencrypt/live/live.emberstage.live/fullchain.pem').read_text()
            first = pem.split('-----END CERTIFICATE-----', 1)[0] + '-----END CERTIFICATE-----\n'
            require(tls.getpeercert(binary_form=True) == ssl.PEM_cert_to_DER_cert(first))


STORAGE_CHECK = r'''
import os,subprocess,tempfile
p='/run/emberstage-preview';s=os.stat(p);v=os.statvfs(p)
assert (os.getuid(),os.getgid())==(999,988)
assert (s.st_uid,s.st_gid,s.st_mode&511)==(999,988,448)
assert v.f_blocks*v.f_frsize==67108864 and not v.f_flag&1
assert subprocess.check_output(['/usr/bin/stat','-f','-c','%T',p]).strip()==b'tmpfs'
with tempfile.TemporaryFile(dir=p) as f:
 f.write(b'preview-storage-proof');f.flush();os.fsync(f.fileno())
for tool in ('/usr/bin/prlimit','/usr/bin/ffmpeg','/usr/bin/ffprobe'):
 assert os.access(tool,os.X_OK)
print('PRIVATE_PREVIEW_STORAGE_OK')
'''


def health(j, old=False):
    target = OLD if old else j['release']
    require(e.current() == target)
    content = e.release_tree(e.ROOT / 'releases' / target, 63 if old else 66, target)
    require(e.deps(e.ROOT / 'releases' / target) == j['dependencies'])
    if not old:
        require(e.metadata(e.trusted(MODULE))['sha256'] == MODULE_SHA)
    verify_configs(j, not old)
    before = state('emberstage.service'); nginx = state('nginx.service')
    require(before['ActiveState'] == nginx['ActiveState'] == 'active')
    require(before['NRestarts'] == j['service']['NRestarts'])
    pid = int(before['MainPID']); require(pid > 1)
    require(Path(f'/proc/{pid}/cwd').resolve() == e.ROOT / 'releases' / target / 'server')
    for route, name in {'/app': 'server/public/app.html', '/app/app.js': 'server/public/app.js', '/app/app.css': 'server/public/app.css', **({} if old else {'/app/hls.light.min.js': 'server/public/hls.light.min.js'})}.items():
        code, _, body = e.fetch(route); require(code == 200 and e.digest(body) == e.digest(content[name]))
    require(contracts() == j['contracts'] and protected() == j['protected'])
    require(database()['schema'] == j['database']['schema'])
    if not old:
        environment = dict(item.split(b'=', 1) for item in Path(f'/proc/{pid}/environ').read_bytes().split(b'\0') if b'=' in item)
        require(environment.get(b'STREAM_PREVIEW_ENABLED') == b'true')
        require(environment.get(b'RTMP_INGEST_BASE_URL') == b'rtmps://live.emberstage.live:8443/live')
        require(environment.get(b'CONTRIBUTION_INGEST_URL', LOCAL_SOURCE.encode()) == LOCAL_SOURCE.encode())
        require(e.run(['/usr/bin/nsenter', '--target', str(pid), '--mount', '/usr/bin/setpriv', '--reuid=999',
            '--regid=988', '--clear-groups', '--no-new-privs', '/usr/bin/python3', '-c', STORAGE_CHECK]).strip() == b'PRIVATE_PREVIEW_STORAGE_OK')
        workers = []
        for p in Path('/proc').iterdir():
            if not p.name.isdigit():
                continue
            try:
                command = (p / 'cmdline').read_bytes()
                if b'nginx: worker process' in command and int((p / 'stat').read_text().split(') ')[1].split()[1]) == int(nginx['MainPID']):
                    workers.append(int(p.name))
            except FileNotFoundError:
                pass
        require(len(workers) == 1)
        ingress_health(pid, int(nginx['MainPID']))
    require(state('emberstage.service') == before and state('nginx.service') == nginx)
    return {'app_pid': pid, 'nginx_pid': int(nginx['MainPID']), 'release': target, 'database_schema_preserved': True}


def contain(j):
    errors = []
    for unit in ('emberstage.service', 'nginx.service'):
        try:
            stop(unit)
        except BaseException:
            errors.append(unit)
    j['containment_unproven'] = errors
    write_phase(j, 'reconcile_required')


def activate(receipt):
    j = load(receipt)
    require(j['phase'] == 'staged' and time.time() - j['created_at'] < 7200)
    require(e.current() == OLD and protected() == j['protected'] and contracts() == j['contracts'])
    verify_configs(j, False)
    verify_staging(j)
    require(state('emberstage.service') == j['service'] and state('nginx.service') == j['nginx'])
    idle(); write_phase(j, 'activation_armed'); idle()
    try:
        stop('emberstage.service'); stop('nginx.service')
        require(idle()['schema'] == j['database']['schema'])
        scratch = e.parent(Path('/run/emberstage-preview-cutover-backup'))
        require(not scratch.exists()); scratch.mkdir(mode=0o700); os.chown(scratch, 999, 988)
        backup = database(scratch / 'database.db')
        e.write_new(TX / 'database-before.db', (scratch / 'database.db').read_bytes())
        require(e.digest((TX / 'database-before.db').read_bytes()) == backup['backup_sha256'])
        j['backup_sha256'] = backup['backup_sha256']; write_phase(j, 'stopped_backup_retained')
        install_configs(j)
        e.run(['/usr/sbin/nginx', '-t'])
        e.switch(OLD, j['release'], 'preview-' + receipt[:16])
        write_phase(j, 'code_config_switched')
        e.run(['/usr/bin/systemctl', 'daemon-reload'])
        e.run(['/usr/bin/systemctl', 'start', 'emberstage.service'])
        e.run(['/usr/bin/systemctl', 'start', 'nginx.service'])
        # The HTTP primitive already bounds transient startup 502/503 retries.
        result = health(j)
        j['health'] = result; write_phase(j, 'awaiting_finalize')
        print(json.dumps({'phase': j['phase'], **result}))
    except BaseException:
        contain(j); raise


def rollback(receipt):
    j = load(receipt)
    require(j['phase'] in {'activation_armed', 'stopped_backup_retained', 'code_config_switched', 'awaiting_finalize', 'reconcile_required', 'rollback_armed'})
    require(e.current() in {OLD, j['release']} and protected() == j['protected'])
    require(database()['schema'] == j['database']['schema'])
    e.release_tree(e.ROOT / 'releases' / OLD, 63, OLD)
    require(e.deps(e.ROOT / 'releases' / OLD) == j['dependencies'])
    require(e.digest(e.trusted(TX / 'nginx.original').read_bytes()) == j['config_before'][str(NGINX)]['sha256'])
    # Partial installation is recoverable only when every file is a known exact
    # before/after state. Unexpected edits are never overwritten.
    for p in CONFIG_PATHS:
        value = e.metadata(p) if os.path.lexists(p) else None
        require(value in (j['config_before'][str(p)], j['config_after'][str(p)]), 'ROLLBACK_CONFIG_DRIFT')
    idle(); write_phase(j, 'rollback_armed'); idle()
    try:
        stop('emberstage.service'); stop('nginx.service'); idle()
        for index, p in enumerate(CONFIG_PATHS):
            if not os.path.lexists(p) or e.metadata(p) == j['config_before'][str(p)]:
                continue
            require(e.metadata(p) == j['config_after'][str(p)])
            if p == NGINX:
                original = TX / 'nginx.rollback'
                require(e.metadata(e.trusted(original)) == j['config_before'][str(p)])
                os.replace(original, p)
            else:
                retained = TX / f'rolled-back-config-{index}'
                require(not retained.exists()); os.rename(p, retained)
            e.syncdir(p.parent); e.syncdir(TX)
        verify_configs(j, False)
        if e.current() != OLD:
            e.switch(j['release'], OLD, 'preview-rollback-' + receipt[:16])
        e.run(['/usr/bin/systemctl', 'daemon-reload']); e.run(['/usr/sbin/nginx', '-t'])
        e.run(['/usr/bin/systemctl', 'start', 'emberstage.service']); e.run(['/usr/bin/systemctl', 'start', 'nginx.service'])
        result = health(j, old=True); write_phase(j, 'rolled_back')
        print(json.dumps({'phase': j['phase'], **result}))
    except BaseException:
        contain(j); raise


def finalize(receipt):
    j = load(receipt); require(j['phase'] == 'awaiting_finalize')
    result = health(j); write_phase(j, 'finalized')
    print(json.dumps({'phase': j['phase'], **result}))


def main():
    require(os.geteuid() == 0); os.umask(0o077)
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(SystemExit(143)))
    e.parent(Path(__file__).absolute()); artifact_bindings()
    lock = e.parent(Path('/run/emberstage-static-release.lock'))
    fd = os.open(lock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        s = os.fstat(fd); require(s.st_uid == 0 and s.st_nlink == 1 and not s.st_mode & 0o077)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        args = sys.argv[1:]
        if args == ['--stage']:
            stage()
        elif len(args) == 2 and args[0] in {'--activate', '--rollback', '--finalize'}:
            {'--activate': activate, '--rollback': rollback, '--finalize': finalize}[args[0]](args[1])
        else:
            raise ValueError('USAGE')
    finally:
        os.close(fd)


if __name__ == '__main__':
    try:
        main()
    except BaseException as exc:
        # Never expose subprocess output, runtime.env, account rows or tokens.
        print('PREVIEW_RELEASE_DENIED ' + type(exc).__name__, file=sys.stderr)
        sys.exit(1)
