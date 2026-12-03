#!/usr/bin/env python3
"""One app.js-only overlay using the hash-pinned, retained Lens transaction."""
import hashlib
import json
import os
from pathlib import Path
import sys
import types
import urllib.request

ARTIFACTS = Path('/opt/emberstage/device-display-c80ee5a')
ENGINE_SHA256 = '9ed22b4ea3592caef5499085a00019175ac95d7e30d5d77a331841ac9d6107b7'
OLD_RELEASE = 'faeb6416f3257a3384673f4b1b3257dbe011015b32007399bc89c44f199c6178'
OLD_APP_SHA256 = '9d9f8a3f894249906b18368d6fb96e690e444dc07e5fbf799bf119554bd6c065'
NEW_APP_SHA256 = '1427e0ba4661cb77c2e42543184b2e3a0c9b5e946498969f975adbd47fcabfd1'
OVERLAY = 'server/public/app.js'

# The production DB is never opened by root, including read-only SQLite opens
# that can create missing WAL/SHM files. Do not compare changing online rows.
DATABASE_PROBE = r'''
import hashlib,json,os,pathlib,sqlite3,stat,sys
p=pathlib.Path('/var/lib/emberstage/emberstage.db')
def metadata(path):
 s=path.lstat()
 assert stat.S_ISREG(s.st_mode) and s.st_nlink==1 and s.st_uid==999 and s.st_gid==988 and stat.S_IMODE(s.st_mode)==0o600
 return [s.st_dev,s.st_ino,s.st_uid,s.st_gid,stat.S_IMODE(s.st_mode)]
identity=metadata(p);assert identity[:2]==[66305,310626]
db=sqlite3.connect('file:'+str(p)+'?mode=ro',uri=True)
try:
 db.execute('PRAGMA query_only=ON');db.execute('BEGIN')
 assert db.execute('PRAGMA integrity_check').fetchone()==('ok',)
 assert not db.execute('PRAGMA foreign_key_check').fetchall()
 schema=db.execute("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").fetchall()
 if sys.argv[1]=='idle':
  tables={x[1] for x in schema if x[0]=='table'}
  assert {'stream_sessions','stream_workers'}<=tables
  for table,terminal in {'stream_sessions':('stopped',),'streaming_sessions':('stopped',),'stream_workers':('stopped','failed'),'stream_session_destinations':('stopped','failed')}.items():
   if table in tables:
    placeholders=','.join('?' for _ in terminal)
    assert db.execute('SELECT COUNT(*) FROM '+table+' WHERE status IS NULL OR status NOT IN ('+placeholders+')',terminal).fetchone()[0]==0
finally:
 db.close()
for suffix in ('-wal','-shm'):
 sidecar=pathlib.Path(str(p)+suffix)
 if sidecar.exists() or sidecar.is_symlink():metadata(sidecar)
print(json.dumps({'identity':identity,'schema_sha256':hashlib.sha256(json.dumps(schema,separators=(',',':')).encode()).hexdigest()}))
'''


def load_engine():
    path = ARTIFACTS / 'release-lens.py'
    for parent in (path.parent, *path.parents):
        info = parent.lstat()
        if parent.is_symlink() or info.st_uid != os.geteuid() or info.st_mode & 0o022:
            raise RuntimeError('DEVICE_DISPLAY_UNSAFE_ENGINE_DIRECTORY')
    info = path.lstat()
    data = path.read_bytes()
    if (not path.is_file() or path.is_symlink() or info.st_uid != os.geteuid()
            or info.st_nlink != 1 or info.st_mode & 0o022
            or hashlib.sha256(data).hexdigest() != ENGINE_SHA256):
        raise RuntimeError('DEVICE_DISPLAY_ENGINE_HASH')
    engine = types.ModuleType('device_display_transaction')
    engine.__file__ = str(path)
    sys.modules[engine.__name__] = engine
    exec(compile(data, str(path), 'exec'), engine.__dict__)
    engine.OLD_RELEASE = OLD_RELEASE
    engine.OLD_MANIFEST_SHA256 = OLD_RELEASE
    engine.OLD_CAMERA_SHA256 = OLD_APP_SHA256
    engine.NEW_CAMERA_SHA256 = NEW_APP_SHA256
    engine.OVERLAY = OVERLAY
    return engine


def database_state(engine, idle=False):
    result = engine.command(['/usr/sbin/runuser', '-u', 'emberstage', '--',
        '/usr/bin/python3', '-c', DATABASE_PROBE, 'idle' if idle else 'health'])
    return json.loads(result.stdout)


def loaded_asset(engine, release):
    engine.service_runtime(release)
    request = urllib.request.Request('http://127.0.0.1:3000/app/app.js')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(request, timeout=5) as response:
        body = response.read(4 * 1024 * 1024 + 1)
        if response.status != 200 or response.url != request.full_url or len(body) > 4 * 1024 * 1024:
            raise RuntimeError('DEVICE_DISPLAY_ASSET_RESPONSE')
    if hashlib.sha256(body).hexdigest() != engine.digest((release / OVERLAY).read_bytes()):
        raise RuntimeError('DEVICE_DISPLAY_SERVED_ASSET_HASH')


def main():
    if os.geteuid() != 0 or sys.argv[1:] != ['--execute']:
        raise RuntimeError('DEVICE_DISPLAY_EXECUTION_BOUNDARY')
    engine = load_engine()
    engine.instance_identity()
    database_state(engine, idle=True)

    def guarded_run(argv, **kwargs):
        if argv[:3] == ['systemctl', 'restart', 'emberstage']:
            database_state(engine, idle=True)
        return engine.command(argv, **kwargs)

    args = types.SimpleNamespace(overlay=ARTIFACTS / 'app.js', new_release=None,
        backup_sha256=engine.BACKUP_SHA256)
    engine.execute(args, {'database_reader': lambda: database_state(engine),
        'runtime_check': lambda release: loaded_asset(engine, release),
        'command': guarded_run})
    print('EMBERSTAGE_DEVICE_DISPLAY_COMMITTED')


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        print('EMBERSTAGE_DEVICE_DISPLAY_RECONCILE_REQUIRED')
        raise SystemExit(1)
