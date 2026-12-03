import hashlib
from contextlib import closing
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch


SOURCE = Path(__file__).with_name('release-device-display.py')
spec = importlib.util.spec_from_file_location('device_display_under_test', SOURCE)
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class DeviceDisplayTests(unittest.TestCase):
    def test_database_reads_use_service_user_and_separate_idle_mode(self):
        calls = []
        engine = types.SimpleNamespace(command=lambda argv: (
            calls.append(argv) or types.SimpleNamespace(stdout=b'{"identity":[66305,310626]}')))
        release.database_state(engine)
        release.database_state(engine, idle=True)
        for call in calls:
            self.assertEqual(call[:5], ['/usr/sbin/runuser', '-u', 'emberstage', '--', '/usr/bin/python3'])
        self.assertEqual([call[-1] for call in calls], ['health', 'idle'])
        compile(release.DATABASE_PROBE, '<service-user-database-probe>', 'exec')

    def test_exact_binding_changes_only_app_javascript(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as raw:
            root = Path(raw).resolve()
            engine = root / 'release-lens.py'
            engine.write_text('ORIGINAL=True\n')
            # Model root-owned Linux ancestors; Darwin's workspace parents are
            # owned by a mixture of root and the logged-in user.
            actual_lstat = Path.lstat

            def trusted_metadata(path):
                info = actual_lstat(path)
                return types.SimpleNamespace(st_uid=os.geteuid(), st_mode=info.st_mode & ~0o022,
                    st_nlink=info.st_nlink)

            with patch.object(release, 'ARTIFACTS', root), patch.object(
                    release, 'ENGINE_SHA256', hashlib.sha256(engine.read_bytes()).hexdigest()), patch.object(
                    Path, 'lstat', trusted_metadata):
                loaded = release.load_engine()
                self.assertTrue(loaded.ORIGINAL)
                self.assertEqual(loaded.OVERLAY, 'server/public/app.js')
                self.assertEqual(loaded.OLD_RELEASE, release.OLD_RELEASE)
                self.assertEqual(loaded.OLD_MANIFEST_SHA256, release.OLD_RELEASE)
                self.assertEqual(loaded.OLD_CAMERA_SHA256, release.OLD_APP_SHA256)
                self.assertEqual(loaded.NEW_CAMERA_SHA256, release.NEW_APP_SHA256)
                engine.write_text('UNREVIEWED=True\n')
                with self.assertRaisesRegex(RuntimeError, 'ENGINE_HASH'):
                    release.load_engine()

    def test_symlink_engine_directory_rejected(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as raw:
            root = Path(raw).resolve()
            target = root / 'target'; target.mkdir()
            link = root / 'link'; link.symlink_to(target, target_is_directory=True)
            with patch.object(release, 'ARTIFACTS', link):
                with self.assertRaisesRegex(RuntimeError, 'UNSAFE_ENGINE_DIRECTORY'):
                    release.load_engine()

    def test_wrong_cli_cannot_enter_transaction(self):
        with patch.object(release.os, 'geteuid', return_value=0), patch.object(
                release.sys, 'argv', ['controller', '--activate']), patch.object(release, 'load_engine') as load:
            with self.assertRaisesRegex(RuntimeError, 'EXECUTION_BOUNDARY'):
                release.main()
            load.assert_not_called()

    def test_instance_binding_precedes_any_database_open(self):
        def wrong_host():
            raise RuntimeError('wrong-host')
        engine = types.SimpleNamespace(instance_identity=wrong_host)
        with patch.object(release.os, 'geteuid', return_value=0), patch.object(
                release.sys, 'argv', ['controller', '--execute']), patch.object(
                release, 'load_engine', return_value=engine), patch.object(release, 'database_state') as database:
            with self.assertRaisesRegex(RuntimeError, 'wrong-host'):
                release.main()
            database.assert_not_called()

    def test_restart_and_rollback_restart_are_guarded(self):
        commands, idle_checks = [], []
        engine = types.SimpleNamespace(BACKUP_SHA256='backup', instance_identity=lambda: None,
            command=lambda argv, **kwargs: commands.append(argv))

        def execute(args, context):
            self.assertEqual(args.overlay, release.ARTIFACTS / 'app.js')
            context['command'](['systemctl', 'is-active', 'emberstage'])
            context['command'](['systemctl', 'restart', 'emberstage'])
            context['command'](['systemctl', 'restart', 'emberstage'])
            context['database_reader']()

        engine.execute = execute
        with patch.object(release.os, 'geteuid', return_value=0), patch.object(
                release.sys, 'argv', ['controller', '--execute']), patch.object(
                release, 'load_engine', return_value=engine), patch.object(
                release, 'database_state', side_effect=lambda _engine, idle=False: idle_checks.append(idle)), patch('builtins.print'):
            release.main()
        self.assertEqual(idle_checks, [True, True, True, False])
        self.assertEqual(len(commands), 3)

    def test_active_stream_refuses_restart_before_command(self):
        commands = []
        engine = types.SimpleNamespace(BACKUP_SHA256='backup', instance_identity=lambda: None,
            command=lambda argv, **kwargs: commands.append(argv))
        engine.execute = lambda args, context: context['command'](['systemctl', 'restart', 'emberstage'])
        count = 0

        def probe(_engine, idle=False):
            nonlocal count
            count += 1
            if count == 2:
                raise RuntimeError('active-stream')

        with patch.object(release.os, 'geteuid', return_value=0), patch.object(
                release.sys, 'argv', ['controller', '--execute']), patch.object(
                release, 'load_engine', return_value=engine), patch.object(release, 'database_state', side_effect=probe):
            with self.assertRaisesRegex(RuntimeError, 'active-stream'):
                release.main()
        self.assertEqual(commands, [])

    def test_served_asset_must_match_the_loaded_release(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as raw:
            root = Path(raw).resolve()
            path = root / release.OVERLAY; path.parent.mkdir(parents=True)
            path.write_bytes(b'exact staged app')
            response = types.SimpleNamespace(status=200, url='http://127.0.0.1:3000/app/app.js')
            response.read = lambda _limit: path.read_bytes()
            class Response:
                def __enter__(self): return response
                def __exit__(self, *_args): pass

            engine = types.SimpleNamespace(service_runtime=lambda _release: None,
                digest=lambda data: hashlib.sha256(data).hexdigest())
            with patch.object(release.urllib.request, 'build_opener', return_value=types.SimpleNamespace(
                    open=lambda *_args, **_kwargs: Response())):
                release.loaded_asset(engine, root)
                response.read = lambda _limit: b'wrong release'
                with self.assertRaisesRegex(RuntimeError, 'SERVED_ASSET_HASH'):
                    release.loaded_asset(engine, root)

    def test_real_readonly_probe_accepts_online_rows_but_idle_refuses_activity(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as raw:
            path = Path(raw).resolve() / 'fixture.db'
            with closing(sqlite3.connect(path)) as db:
                db.execute('CREATE TABLE stream_sessions(status TEXT)')
                db.execute('CREATE TABLE stream_workers(status TEXT)')
                db.execute("INSERT INTO stream_sessions VALUES ('stopped')")
                db.commit()
            path.chmod(0o600)
            info = path.stat()
            script = release.DATABASE_PROBE.replace('/var/lib/emberstage/emberstage.db', str(path))
            script = script.replace('s.st_uid==999 and s.st_gid==988',
                f's.st_uid=={os.getuid()} and s.st_gid=={os.getgid()}')
            script = script.replace('[66305,310626]', repr([info.st_dev, info.st_ino]))
            before = hashlib.sha256(path.read_bytes()).hexdigest()
            first = subprocess.run([sys.executable, '-c', script, 'idle'], capture_output=True)
            self.assertEqual(first.returncode, 0, first.stderr)
            expected = json.loads(first.stdout)
            self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), before)
            with closing(sqlite3.connect(path)) as db:
                db.execute("INSERT INTO stream_workers VALUES ('active')")
                db.commit()
            health = subprocess.run([sys.executable, '-c', script, 'health'], capture_output=True)
            self.assertEqual(health.returncode, 0, health.stderr)
            self.assertEqual(json.loads(health.stdout), expected)
            idle = subprocess.run([sys.executable, '-c', script, 'idle'], capture_output=True)
            self.assertNotEqual(idle.returncode, 0)


if __name__ == '__main__':
    unittest.main()
