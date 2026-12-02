import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location(
    'release_refactor',
    Path(__file__).resolve().parent / 'release-refactor.py',
)
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)

REPO = Path(__file__).resolve().parents[3]
SENTRY_DSN = 'https://0123456789abcdef@o4512528699752448.ingest.de.sentry.io/12345'
DEFAULTS = {name: getattr(MOD, name) for name in (
    'OLD', 'BASE_MANIFEST_SHA256', 'BASE_MANIFEST_ENTRIES', 'LIVE_CHANGED_HASHES',
    'FROZEN_DEPENDENCIES', 'INSTANCE', 'ACCOUNT', 'ORIGIN', 'DB_IDENTITY',
    'NEW_FILES', 'CHANGED_FILES', 'ALLOWED', 'PROTECTED')}


def env_bytes(database):
    return ''.join([
        'NODE_ENV=production\n',
        'APP_BASE_URL=https://account.emberstage.live\n',
        f'DATABASE_URL={database}\n',
        'AUTH_SECRET=0123456789abcdef0123456789abcdef\n',
        'ENCRYPTION_SECRET=real-live-secret-value\n',
        f'SENTRY_DSN={SENTRY_DSN}\n',
    ]).encode()


class Host:
    def __init__(self, base):
        self.base = Path(base)
        self.root = self.base / 'opt/emberstage'
        self.releases = self.root / 'releases'
        self.old_sha = 'a' * 64
        self.old = self.releases / self.old_sha
        self.env = self.base / 'etc/emberstage/runtime.env'
        self.db = self.base / 'var/lib/emberstage/emberstage.db'
        self.retention = self.base / 'var/backups/refactor'
        self.payloads = self.base / 'payloads'
        self.instance = MOD.INSTANCE
        self.account = MOD.ACCOUNT
        self.build()

    def build(self):
        self.files = {
            'server/package.json': (REPO / 'server/package.json').read_bytes(),
            'server/package-lock.json': (REPO / 'server/package-lock.json').read_bytes(),
            'server/public/app.js': b'// live app\n',
            'server/src/account-auth.js': b'// live account auth\n',
            'server/src/server.js': b'// live server\n',
            'server/src/auth-plugin-routes.js': b'// live plugin routes\n',
        }
        for name, data in self.files.items():
            target = self.old / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        modules = self.old / 'server/node_modules'
        (modules / 'lib').mkdir(parents=True)
        (modules / 'lib/index.js').write_bytes(b'module.exports = 1;\n')
        (modules / '.bin').mkdir()
        (modules / '.bin/lib').symlink_to('../lib/index.js')
        self.sums = MOD.manifest_bytes(MOD.hashes_of(self.files))
        (self.old / 'SHA256SUMS').write_bytes(self.sums)
        self.manifest_sha = MOD.digest(self.sums)
        self.manifest_entries = len(self.files)
        self.changed_hashes = {name: MOD.digest(self.files[name]) for name in MOD.CHANGED_FILES}
        self.root.mkdir(parents=True, exist_ok=True)
        (self.root / 'current').symlink_to('releases/' + self.old_sha)
        self.env.parent.mkdir(parents=True, exist_ok=True)
        self.env.write_bytes(env_bytes(self.db))
        os.chmod(self.env, 0o600)
        self.db.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.db)
        conn.executescript(
            'CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, '
            'email_verification_required INTEGER NOT NULL DEFAULT 0, email_verified_at TEXT);'
            'CREATE TABLE devices (id TEXT PRIMARY KEY);')
        conn.execute("INSERT INTO users VALUES ('u1', 'one@example.test', 0, NULL)")
        conn.execute("INSERT INTO users VALUES ('u2', 'two@example.test', 0, NULL)")
        conn.execute("INSERT INTO devices VALUES ('d1')")
        conn.commit()
        conn.close()
        os.chmod(self.db, 0o600)
        self.payloads.mkdir(parents=True, exist_ok=True)
        self.identity = [self.db.stat().st_dev, self.db.stat().st_ino]

    def journal(self, payload_sha):
        return json.loads((self.retention / payload_sha / 'journal.json').read_text())


class RefactorTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.base = Path(self._tmp.name).resolve()
        self.host = Host(self.base)
        self.events = []
        self.starts = []
        self._saved = {}
        for name, value in [
            ('ROOT', self.host.root), ('ENV', self.host.env), ('DATABASE', self.host.db),
            ('RETENTION', self.host.retention), ('OLD', self.host.old_sha),
            ('PROTECTED', []), ('CGROUP_ROOT', self.base / 'cgroup'),
            ('DB_IDENTITY', list(self.host.identity)),
            ('BASE_MANIFEST_SHA256', self.host.manifest_sha),
            ('BASE_MANIFEST_ENTRIES', self.host.manifest_entries),
            ('LIVE_CHANGED_HASHES', dict(self.host.changed_hashes)),
            ('require_root', lambda: True),
            ('instance_binding', lambda: {'instance': self.host.instance, 'account': self.host.account}),
            ('stop_service', lambda *a, **k: self.events.append(('stop', None))),
            ('start_service', lambda *a, **k: (self.starts.append(1), self.events.append(('start', None)))),
            ('health', lambda sha, before=None, timeout=15: self.events.append(('health', sha))),
            ('emit', lambda message: self.events.append(('emit', message))),
        ]:
            self.set_mod(name, value)

    def tearDown(self):
        for name, value in self._saved.items():
            setattr(MOD, name, value)
        self._tmp.cleanup()

    def set_mod(self, name, value):
        if name not in self._saved:
            self._saved[name] = getattr(MOD, name)
        setattr(MOD, name, value)

    # -- payload helpers -------------------------------------------------
    def payload(self, **overrides):
        files = {}
        for name in MOD.ALLOWED:
            if name in MOD.NEW_FILES:
                files[name] = {'before_sha256': None, 'content': f'// refactor {name}\n'}
            else:
                files[name] = {'before_sha256': self.host.changed_hashes[name],
                               'content': f'// refactor {name}\n'}
        files.update(overrides)
        return {'files': files}

    def write_payload(self, payload):
        data = json.dumps(payload).encode()
        path = self.host.payloads / (MOD.digest(data) + '.json')
        path.write_bytes(data)
        return str(path), MOD.digest(data)

    def execute(self, payload):
        path, sha = self.write_payload(payload)
        MOD.execute(path, sha)
        return sha

    def new_sha(self, payload):
        old_content, _ = MOD.load_old(self.host.old)
        content = MOD.apply_payload(old_content, payload)
        return MOD.digest(MOD.bundle_bytes(content))

    def old_content(self):
        return MOD.load_old(self.host.old)[0]

    # -- bindings --------------------------------------------------------
    def test_exact_supplied_live_bindings(self):
        self.assertEqual(DEFAULTS['OLD'],
                         '57093dc0acb8f3b2d0a938e2bebb3625e0ab757034646f68d715f3fb48980677')
        self.assertEqual(DEFAULTS['BASE_MANIFEST_SHA256'],
                         'a2ec3e88c8892e75e7c12759ac9899cf20fdeb1c97dd925441a37bc507da6ced')
        self.assertEqual(DEFAULTS['BASE_MANIFEST_ENTRIES'], 41)
        self.assertEqual(DEFAULTS['LIVE_CHANGED_HASHES'], {
            'server/public/app.js': '40da1cfc3e37b043ad98c554bc251c7b064c6c6fd5329ebad935fa92bc2bbdba',
            'server/src/account-auth.js': '5919d1effa5407655475df5bbc017bbf8d686bf9e41e6198dc7c574f745dca53',
            'server/src/server.js': '2d8a8be16c8f5d6c1334a618d4489e8c77f2590e0e47e2ae94a6db540dbb63fa',
        })
        self.assertEqual(DEFAULTS['FROZEN_DEPENDENCIES'], {
            'server/package.json': '87b6ebc3dc21eba1384a7ba983b7c73d01701bd41f561bbfe0fc7d74f4b4fea1',
            'server/package-lock.json': '6782dde2a0a7900cff28a00c1422b888708d976d5168f653bccfc05aac270543',
        })
        self.assertEqual((DEFAULTS['INSTANCE'], DEFAULTS['ACCOUNT']),
                         ('i-0c84a5d8668e47d8b', '962379336291'))
        self.assertEqual(DEFAULTS['ORIGIN'], 'https://account.emberstage.live')
        self.assertEqual(DEFAULTS['DB_IDENTITY'], [66305, 310626])
        self.assertEqual(len(DEFAULTS['NEW_FILES']), 21)
        self.assertEqual(len(DEFAULTS['CHANGED_FILES']), 3)
        self.assertEqual(len(DEFAULTS['ALLOWED']), 24)
        self.assertNotIn('server/src/auth-plugin-routes.js', DEFAULTS['ALLOWED'])
        self.assertNotIn('server/src/camera-rooms.js', DEFAULTS['ALLOWED'])
        self.assertNotIn('server/src/index.js', DEFAULTS['ALLOWED'])
        self.assertIn('/etc/systemd/system/emberstage.service', DEFAULTS['PROTECTED'])
        self.assertIn('/etc/systemd/system/emberstage.service.d/ses.conf', DEFAULTS['PROTECTED'])

    # -- allowlist -------------------------------------------------------
    def test_allowlist_is_exact_and_rejects_tests_and_extra_paths(self):
        old_content = self.old_content()
        MOD.apply_payload(old_content, self.payload())

        def rejected(mutation):
            payload = self.payload()
            mutation(payload['files'])
            with self.assertRaises(ValueError):
                MOD.apply_payload(old_content, payload)

        def add_test_file(files):
            files['server/tests/refactor.test.js'] = {'before_sha256': None, 'content': '// test\n'}

        def add_unrelated(files):
            files['server/src/camera-rooms.js'] = {'before_sha256': None, 'content': '// no\n'}

        def remove_allowed(files):
            files.pop('server/src/router.js')

        def add_existing_plugin(files):
            files['server/src/auth-plugin-routes.js'] = {'before_sha256': None, 'content': '// no\n'}

        for mutation in (add_test_file, add_unrelated, remove_allowed, add_existing_plugin):
            rejected(mutation)
        with self.assertRaises(ValueError):
            MOD.apply_payload(old_content, {'files': self.payload()['files'], 'env': {'AUTH_SECRET': 'x'}})
        with self.assertRaises(ValueError):
            MOD.apply_payload(old_content, {'sentry_dsn': 'x', 'files': self.payload()['files']})

    def test_new_file_existence_guard(self):
        old_content = dict(self.old_content())
        old_content['server/src/router.js'] = b'// already live\n'
        with self.assertRaises(ValueError):
            MOD.apply_payload(old_content, self.payload())
        files = dict(self.payload()['files'])
        files['server/src/router.js'] = {'before_sha256': 'b' * 64, 'content': '// no\n'}
        with self.assertRaises(ValueError):
            MOD.apply_payload(old_content, {'files': files})
        with self.assertRaises(ValueError):
            MOD.apply_payload(self.old_content(),
                              self.payload(**{'server/src/router.js': {'before_sha256': 'b' * 64,
                                                                      'content': '// no\n'}}))

    def test_changed_files_must_match_live_pin(self):
        old_content = self.old_content()
        files = dict(self.payload()['files'])
        files['server/src/server.js'] = {'before_sha256': 'c' * 64, 'content': '// x\n'}
        with self.assertRaises(ValueError):
            MOD.apply_payload(old_content, {'files': files})
        files = dict(self.payload()['files'])
        files['server/src/server.js'] = {'before_sha256': None, 'content': '// x\n'}
        with self.assertRaises(ValueError):
            MOD.apply_payload(old_content, {'files': files})
        self.set_mod('LIVE_CHANGED_HASHES', DEFAULTS['LIVE_CHANGED_HASHES'])
        with self.assertRaises(ValueError):
            MOD.apply_payload(old_content, self.payload())

    # -- dependencies ----------------------------------------------------
    def test_dependency_pin_rejection(self):
        old_content = self.old_content()
        new_content = MOD.apply_payload(old_content, self.payload())
        MOD.validate_dependencies(new_content)
        self.assertEqual(MOD.digest(new_content['server/package.json']),
                         DEFAULTS['FROZEN_DEPENDENCIES']['server/package.json'])
        for name in MOD.FROZEN_DEPENDENCIES:
            self.assertEqual(MOD.digest((REPO / name).read_bytes()),
                             DEFAULTS['FROZEN_DEPENDENCIES'][name])
        tampered = dict(new_content)
        tampered['server/package.json'] = b'{"dependencies": {"injected": "1.0.0"}}'
        with self.assertRaises(ValueError):
            MOD.validate_dependencies(tampered)
        with self.assertRaises(ValueError):
            MOD.apply_payload(old_content,
                              {'files': dict(self.payload()['files'],
                                             **{'server/package.json': {'before_sha256': None,
                                                                        'content': '{}'}})})
        with self.assertRaises(ValueError):
            MOD.validate_dependencies({k: v for k, v in new_content.items()
                                       if k != 'server/package-lock.json'})

    def test_node_modules_copied_unchanged_and_symlink_preserved(self):
        payload = self.payload()
        new_sha = self.new_sha(payload)
        sha = self.execute(payload)
        staged = self.host.releases / new_sha
        self.assertTrue((staged / 'server/node_modules/lib/index.js').is_file())
        self.assertTrue((staged / 'server/node_modules/.bin/lib').is_symlink())
        self.assertEqual(os.readlink(staged / 'server/node_modules/.bin/lib'), '../lib/index.js')
        journal = self.host.journal(sha)
        self.assertEqual(journal['dependency_fingerprint'],
                         MOD.dependency_fingerprint(self.host.old))

    # -- manifest --------------------------------------------------------
    def test_manifest_requires_exact_entry_count_and_tree_equality(self):
        lines = ''.join(f'{"a" * 64}  f{i}\n' for i in range(24)).encode()
        self.assertEqual(len(MOD.manifest(lines, 24)), 24)
        with self.assertRaises(ValueError):
            MOD.manifest(lines, 25)
        with self.assertRaises(ValueError):
            MOD.manifest(lines + f'{"b" * 64}  f0\n'.encode(), 25)
        with self.assertRaises(ValueError):
            MOD.manifest(lines + f'{"b" * 64}  SHA256SUMS\n'.encode(), 25)
        self.set_mod('BASE_MANIFEST_ENTRIES', self.host.manifest_entries + 1)
        with self.assertRaises(ValueError):
            MOD.load_old(self.host.old)
        self.set_mod('BASE_MANIFEST_ENTRIES', self.host.manifest_entries)
        extra = self.host.old / 'server/src/injected.js'
        extra.write_bytes(b'// injected\n')
        with self.assertRaises(ValueError):
            MOD.load_old(self.host.old)
        extra.unlink()
        self.set_mod('BASE_MANIFEST_SHA256', 'd' * 64)
        with self.assertRaises(ValueError):
            MOD.load_old(self.host.old)

    def test_manifest_is_computed_from_staged_tree(self):
        payload = self.payload()
        sha = self.execute(payload)
        staged = self.host.releases / self.new_sha(payload)
        journal = self.host.journal(sha)
        actual = {
            str(path.relative_to(staged)): MOD.digest(path.read_bytes())
            for path in staged.rglob('*')
            if path.is_file() and not path.is_symlink()
            and 'node_modules' not in path.relative_to(staged).parts
            and str(path.relative_to(staged)) != 'SHA256SUMS'
        }
        self.assertEqual(set(actual), set(self.old_content()) | MOD.NEW_FILES)
        self.assertEqual(MOD.digest(MOD.manifest_bytes(actual)), journal['new_manifest_sha256'])
        self.assertEqual(journal['new_manifest_sha256'], MOD.digest((staged / 'SHA256SUMS').read_bytes()))
        self.assertEqual(journal['new_manifest_entries'], len(actual))
        self.assertTrue((staged / 'SHA256SUMS').read_bytes().endswith(
            f'{actual["server/src/workspace-routes.js"]}  server/src/workspace-routes.js\n'.encode()))

    # -- environment -----------------------------------------------------
    def test_no_env_change_at_all(self):
        base = env_bytes(self.host.db)
        self.assertEqual(MOD.env_policy(base), base)
        for broken in (base.replace(b'APP_BASE_URL=https://account.emberstage.live',
                                    b'APP_BASE_URL=https://evil.example'),
                       base.replace(b'DATABASE_URL=', b'DATABASE_URL=/tmp/')):
            with self.assertRaises(ValueError):
                MOD.env_policy(broken)
        with self.assertRaises(ValueError):
            MOD.env_policy(base.replace(b'SENTRY_DSN=', b'XENTRY_DSN='))
        before = MOD.file_metadata(self.host.env)
        self.execute(self.payload())
        self.assertEqual(self.host.env.read_bytes(), base)
        after = MOD.file_metadata(self.host.env)
        self.assertEqual(before, after)

    # -- database --------------------------------------------------------
    def test_db_read_only_identity(self):
        state = MOD.db_state(self.host.db)
        self.assertEqual([state['dev'], state['ino']], self.host.identity)
        self.assertTrue(state['integrity_ok'])
        self.assertEqual((state['users'], state['devices'], state['pending']), (2, 1, 0))
        self.assertEqual(self.host.db.read_bytes()[:16], b'SQLite format 3\x00')
        writable = self.base / 'readonly-check.db'
        shutil.copyfile(self.host.db, writable)
        os.chmod(writable, 0o666)
        with self.assertRaises(ValueError):
            MOD.db_state(writable)

    def test_execute_never_writes_database(self):
        before_bytes = self.host.db.read_bytes()
        before_stat = self.host.db.stat()
        sha = self.execute(self.payload())
        after_stat = self.host.db.stat()
        self.assertEqual(self.host.db.read_bytes(), before_bytes)
        self.assertEqual((before_stat.st_mtime_ns, before_stat.st_ino),
                         (after_stat.st_mtime_ns, after_stat.st_ino))
        self.assertEqual(self.host.journal(sha)['db_before'],
                         {'dev': self.host.identity[0], 'ino': self.host.identity[1],
                          'integrity_ok': True, 'users': 2, 'devices': 1, 'pending': 0})

    def test_rollback_never_restores_database(self):
        payload = self.payload()
        new_sha = self.new_sha(payload)
        sha = self.execute(payload)
        before = self.host.db.read_bytes()
        self.starts.clear()
        MOD.rollback(sha, new_sha)
        self.assertEqual(self.host.db.read_bytes(), before)
        self.assertEqual(os.readlink(self.host.root / 'current'), 'releases/' + self.host.old_sha)
        self.assertEqual(self.starts, [1])

    # -- rollback ordering / safety --------------------------------------
    def test_rollback_arms_before_any_live_mutation(self):
        real_write = MOD.write_journal

        def recording_write(path, data):
            self.events.append(('journal', data['phase']))
            return real_write(path, data)

        self.set_mod('write_journal', recording_write)
        self.execute(self.payload())
        kinds = [kind for kind, _ in self.events]
        self.assertEqual(self.events[0], ('journal', 'rollback_armed_before_any_live_mutation'))
        stop_at = kinds.index('stop')
        self.assertGreater(stop_at, 0)
        for index, (kind, value) in enumerate(self.events[:stop_at]):
            if kind == 'journal':
                self.assertIn(value, MOD.ARMED_PHASES)

    def test_signal_safe_current_and_env_restoration(self):
        payload = self.payload()
        new_sha = self.new_sha(payload)
        env_before = self.host.env.read_bytes()
        db_before = self.host.db.read_bytes()

        def failing_health(sha, before=None, timeout=15):
            self.events.append(('health', sha))
            if sha == new_sha:
                raise SystemExit(143)

        self.set_mod('health', failing_health)
        path, payload_sha = self.write_payload(payload)
        with self.assertRaises(SystemExit):
            MOD.execute(path, payload_sha)
        self.assertEqual(os.readlink(self.host.root / 'current'), 'releases/' + self.host.old_sha)
        self.assertEqual(self.host.env.read_bytes(), env_before)
        self.assertEqual(self.host.db.read_bytes(), db_before)
        journal = self.host.journal(payload_sha)
        self.assertEqual(journal['phase'], 'rolled_back_old_code_env_live_db_retained')
        self.assertEqual(self.starts, [1, 1])
        self.assertEqual([e for e in self.events if e[0] == 'health'][-1], ('health', self.host.old_sha))

    def test_env_drift_is_restored_during_recovery(self):
        payload = self.payload()
        new_sha = self.new_sha(payload)
        env_before = self.host.env.read_bytes()
        restored = []
        stops = {'n': 0}
        real_atomic = MOD.atomic_file

        def drifting_stop(*args, **kwargs):
            stops['n'] += 1
            self.events.append(('stop', None))
            if stops['n'] >= 2:
                self.host.env.write_bytes(env_before + b'# external drift\n')

        def recording_atomic(path, data, stage, metadata):
            restored.append(data)
            Path(path).write_bytes(data)

        self.set_mod('stop_service', drifting_stop)
        self.set_mod('atomic_file', recording_atomic)

        def failing_health(sha, before=None, timeout=15):
            if sha == new_sha:
                raise SystemExit(143)

        self.set_mod('health', failing_health)
        path, payload_sha = self.write_payload(payload)
        with self.assertRaises(SystemExit):
            MOD.execute(path, payload_sha)
        self.assertEqual(restored, [env_before])
        self.assertEqual(self.host.env.read_bytes(), env_before)
        self.assertEqual(os.readlink(self.host.root / 'current'), 'releases/' + self.host.old_sha)

    def test_new_user_guard_keeps_service_stopped(self):
        payload = self.payload()
        new_sha = self.new_sha(payload)
        real_state = MOD.db_state
        calls = {'n': 0}

        def growing_state(path):
            calls['n'] += 1
            state = dict(real_state(path))
            if calls['n'] >= 2:
                state['users'] += 1
            return state

        self.set_mod('db_state', growing_state)

        def failing_health(sha, before=None, timeout=15):
            if sha == new_sha:
                raise SystemExit(143)

        self.set_mod('health', failing_health)
        path, payload_sha = self.write_payload(payload)
        with self.assertRaises(SystemExit):
            MOD.execute(path, payload_sha)
        journal = self.host.journal(payload_sha)
        self.assertEqual(journal['phase'], 'rollback_blocked_new_users_reconcile_required')
        self.assertEqual(journal['rollback_blocked_reasons'], ['users_changed_since_cutover'])
        self.assertEqual(self.starts, [1])
        self.assertEqual(os.readlink(self.host.root / 'current'), 'releases/' + self.host.old_sha)
        self.assertNotIn(('health', self.host.old_sha), self.events)
        self.assertTrue(any(kind == 'emit'
                            and msg.startswith(MOD.PREFIX + 'ROLLBACK_BLOCKED_NEW_USERS_RECONCILE_REQUIRED')
                            for kind, msg in self.events))

    def test_pending_account_guard_reason(self):
        self.assertTrue(MOD.rollback_guard(
            {'dev': 1, 'ino': 2, 'integrity_ok': True, 'users': 5, 'devices': 7, 'pending': 3},
            {'dev': 1, 'ino': 2, 'integrity_ok': True, 'users': 5, 'devices': 7, 'pending': 2}))
        self.assertEqual(MOD.rollback_guard(
            {'dev': 1, 'ino': 2, 'integrity_ok': True, 'users': 5, 'devices': 7, 'pending': 2},
            {'dev': 1, 'ino': 2, 'integrity_ok': True, 'users': 5, 'devices': 7, 'pending': 2}), [])
        self.assertIn('pending_count_unavailable', MOD.rollback_guard(
            {'dev': 1, 'ino': 2, 'integrity_ok': True, 'users': 5, 'devices': 7, 'pending': None},
            {'dev': 1, 'ino': 2, 'integrity_ok': True, 'users': 5, 'devices': 7, 'pending': 0}))

    def test_rollback_command_blocks_then_restores(self):
        payload = self.payload()
        new_sha = self.new_sha(payload)
        sha = self.execute(payload)
        self.assertEqual(os.readlink(self.host.root / 'current'), 'releases/' + new_sha)
        self.starts.clear()
        real_state = MOD.db_state
        self.set_mod('db_state', lambda path: dict(real_state(path), devices=99))
        with self.assertRaises(RuntimeError):
            MOD.rollback(sha, new_sha)
        journal = self.host.journal(sha)
        self.assertEqual(journal['phase'], 'rollback_blocked_new_users_reconcile_required')
        self.assertIn('devices_changed_since_cutover', journal['rollback_blocked_reasons'])
        self.assertEqual(self.starts, [])
        self.assertEqual(os.readlink(self.host.root / 'current'), 'releases/' + self.host.old_sha)
        self.set_mod('db_state', real_state)
        MOD.rollback(sha, new_sha)
        self.assertEqual(self.host.journal(sha)['phase'], 'rolled_back_old_code_env_live_db_retained')
        self.assertEqual(self.starts, [1])

    def test_staged_tree_rejects_symlink_and_special_file(self):
        payload = self.payload()
        new_content = MOD.apply_payload(self.old_content(), payload)
        staged = self.base / 'staged'
        MOD.stage_tree(staged, new_content)
        (staged / 'server/src/evil.js').symlink_to('server.js')
        with self.assertRaises(ValueError):
            MOD.verify_staged(staged, new_content, MOD.dependency_fingerprint(self.host.old))
        (staged / 'server/src/evil.js').unlink()
        os.mkfifo(staged / 'server/src/pipe.js')
        with self.assertRaises(ValueError):
            MOD.verify_staged(staged, new_content, MOD.dependency_fingerprint(self.host.old))

    def test_staged_tree_tamper_detected(self):
        payload = self.payload()
        new_content = MOD.apply_payload(self.old_content(), payload)
        staged = self.base / 'staged-tamper'
        MOD.stage_tree(staged, new_content)
        (staged / 'server/src/router.js').write_bytes(b'// tampered\n')
        with self.assertRaises(ValueError):
            MOD.verify_staged(staged, new_content, MOD.dependency_fingerprint(self.host.old))

    # -- service / health -------------------------------------------------
    def test_stop_requires_empty_cgroup(self):
        cgroup = self.base / 'cgroup'
        unit = cgroup / 'unit'
        unit.mkdir(parents=True)
        (unit / 'cgroup.procs').write_text('4242\n')
        self.set_mod('command', lambda args, **kw: b'/unit')
        self.assertFalse(MOD.cgroup_empty('emberstage.service'))
        (unit / 'cgroup.procs').write_text('')
        self.assertTrue(MOD.cgroup_empty('emberstage.service'))

    def test_stop_service_times_out_without_proof(self):
        cgroup = self.base / 'cgroup'
        unit = cgroup / 'unit'
        unit.mkdir(parents=True)
        (unit / 'cgroup.procs').write_text('4242\n')

        def fake_command(args, **kw):
            prop = args[-1].split('=', 1)[-1]
            return {'ControlGroup': b'/unit', 'ActiveState': b'active', 'SubState': b'running',
                    'MainPID': b'4242', 'ControlPID': b'0'}.get(prop, b'')

        self.set_mod('command', fake_command)
        self.set_mod('time', type('T', (), {'sleep': staticmethod(lambda _s: None),
                                            'monotonic': staticmethod(lambda: 0.0)})())
        real_stop = self._saved['stop_service']
        with self.assertRaises(RuntimeError):
            real_stop()

    def test_health_checks(self):
        real_health = self._saved['health']
        new_sha = 'e' * 64
        (self.host.releases / new_sha).mkdir()
        (self.host.root / 'current').unlink()
        (self.host.root / 'current').symlink_to('releases/' + new_sha)
        self.set_mod('command', lambda args, **kw: b'active\n')
        config = {'emailVerification': {'required': True, 'available': True},
                  'google': {'enabled': True}, 'auth0': {'enabled': False},
                  'features': {'twoFactor': True, 'multiSession': True}}
        csp = f"default-src 'self'; connect-src 'self' https://{MOD.SENTRY_HOST};"
        responses = {
            MOD.ORIGIN + '/app': (200, {'content-security-policy': csp}, b'<html>' + b'portal ' * 200 + b'</html>'),
            MOD.ORIGIN + '/app/sentry-browser.js': (200, {}, b'Sentry' + b'x' * 12000),
            MOD.ORIGIN + '/api/auth/config': (200, {}, json.dumps(config).encode()),
        }
        self.set_mod('fetch', lambda url, timeout=5: responses[url])
        real_health(new_sha, MOD.db_state(self.host.db), timeout=0)

        self.set_mod('fetch', lambda url, timeout=5: (
            responses[url] if url != MOD.ORIGIN + '/app' else (200, {}, b'<html>x</html>')))
        with self.assertRaises(ValueError):
            real_health(new_sha, timeout=0)

        bad = dict(config)
        bad['google'] = {'enabled': False}
        self.set_mod('fetch', lambda url, timeout=5: (
            responses[url] if url != MOD.ORIGIN + '/api/auth/config'
            else (200, {}, json.dumps(bad).encode())))
        with self.assertRaises(ValueError):
            real_health(new_sha, timeout=0)

        self.set_mod('fetch', lambda url, timeout=5: responses[url])
        stale = dict(MOD.db_state(self.host.db), users=99)
        with self.assertRaises(ValueError):
            real_health(new_sha, stale, timeout=0)
        self.set_mod('command', lambda args, **kw: b'inactive\n')
        with self.assertRaises(ValueError):
            real_health(new_sha, timeout=0)

    # -- execute ---------------------------------------------------------
    def test_execute_cutover_journal_and_release_tree(self):
        payload = self.payload()
        new_sha = self.new_sha(payload)
        env_before = self.host.env.read_bytes()
        sha = self.execute(payload)
        journal = self.host.journal(sha)
        self.assertEqual(journal['phase'], 'prepared_cutover_verify_required_rollback_armed')
        self.assertEqual(journal['old_release'], self.host.old_sha)
        self.assertEqual(journal['new_release'], new_sha)
        self.assertEqual(journal['base_manifest_sha256'], self.host.manifest_sha)
        self.assertEqual(journal['base_manifest_entries'], self.host.manifest_entries)
        self.assertEqual(journal['allowed_files'], sorted(MOD.ALLOWED))
        self.assertEqual(journal['instance'], MOD.INSTANCE)
        self.assertEqual(journal['account'], MOD.ACCOUNT)
        self.assertEqual(journal['origin'], MOD.ORIGIN)
        self.assertEqual(len(journal['allowed_files']), 24)
        self.assertEqual(os.readlink(self.host.root / 'current'), 'releases/' + new_sha)
        self.assertEqual(self.host.env.read_bytes(), env_before)
        staged = self.host.releases / new_sha
        for name in MOD.ALLOWED:
            self.assertEqual((staged / name).read_bytes(), payload['files'][name]['content'].encode())
        self.assertFalse((staged / 'server/src/camera-rooms.js').exists())
        self.assertEqual([e for e in self.events if e[0] == 'health'][-1], ('health', new_sha))
        on_disk = {str(path.relative_to(staged)) for path in staged.rglob('*') if path.is_file()}
        expected_files = set(self.old_content()) | MOD.NEW_FILES | {'SHA256SUMS'}
        self.assertEqual(on_disk, expected_files
                         | {n for n in on_disk if n.startswith('server/node_modules/')})

    def test_second_execute_blocked_by_active_journal(self):
        self.execute(self.payload())
        other = self.payload(**{'server/src/router.js': {'before_sha256': None,
                                                         'content': '// second\n'}})
        path, sha = self.write_payload(other)
        with self.assertRaises(ValueError):
            MOD.execute(path, sha)

    def test_finalize_requires_env_bytes_unchanged(self):
        payload = self.payload()
        new_sha = self.new_sha(payload)
        sha = self.execute(payload)
        MOD.finalize(sha, new_sha)
        self.assertEqual(self.host.journal(sha)['phase'], 'finalized_after_explicit_parent_verify')

    def test_apply_payload_preserves_untouched_files(self):
        old_content = self.old_content()
        result = MOD.apply_payload(old_content, self.payload())
        for name, data in old_content.items():
            if name not in MOD.ALLOWED:
                self.assertEqual(result[name], data)
        self.assertEqual(set(result) - set(old_content), MOD.NEW_FILES)


if __name__ == '__main__':
    unittest.main()
