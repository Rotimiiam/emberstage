"""Synthetic, local-only tests. No cloud calls, production paths or credentials."""
import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).with_name('release-better-auth.py')
spec = importlib.util.spec_from_file_location('release_better_auth', SOURCE)
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)
TEST_NODE = Path('/Users/timiiiiiiii/.nvm/versions/node/v24.22.1/bin/node')
MIGRATOR = SOURCE.parents[2] / 'scripts/migrate-auth.js'


def synthetic_env():
    return (b'# exact synthetic bytes\r\nNODE_ENV=production\n'
        b'APP_BASE_URL=https://account.emberstage.live\n'
        + f'DATABASE_URL={c.DATABASE}\n'.encode()
        + b'ENCRYPTION_SECRET="synthetic-only"\r\nSES_REGION=us-east-1\n'
        b'SES_FROM_EMAIL=noreply@emberstage.live\nNANGO_SECRET_KEY=synthetic\n'
        b'AUTH_TWITCH_CLIENT_ID=\nAUTH_TWITCH_CLIENT_SECRET=""\n'
        + ''.join(f'AUTH_{p.upper()}_CLIENT_ID={client}\nAUTH_{p.upper()}_CLIENT_SECRET=synthetic-{p}\n'
                  for p, client in c.CLIENT_IDS.items()).encode())


def fixture(path):
    with sqlite3.connect(path) as db:
        db.executescript('''
            PRAGMA foreign_keys=ON;
            CREATE TABLE users(id TEXT PRIMARY KEY,email TEXT,password_hash TEXT,
                has_password INTEGER,email_verification_required INTEGER,email_verified_at TEXT,created_at TEXT);
            CREATE TABLE workspaces(id TEXT PRIMARY KEY);
            CREATE TABLE memberships(workspace_id TEXT REFERENCES workspaces(id),user_id TEXT REFERENCES users(id),role TEXT);
            CREATE TABLE devices(id TEXT PRIMARY KEY,workspace_id TEXT REFERENCES workspaces(id));
            CREATE TABLE device_sessions(id TEXT PRIMARY KEY,device_id TEXT REFERENCES devices(id),token TEXT);
            CREATE TABLE web_sessions(id TEXT PRIMARY KEY,user_id TEXT REFERENCES users(id),token TEXT);
            CREATE TABLE account_identities(provider TEXT,issuer TEXT,subject TEXT,user_id TEXT REFERENCES users(id),created_at TEXT);
        ''')
        password = 'a' * 32 + ':' + 'b' * 128
        db.execute('INSERT INTO users VALUES(?,?,?,?,?,?,?)', ('original', 'old@example.test', password,
            1, 1, '2026-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z'))
        db.execute("INSERT INTO workspaces VALUES('workspace')")
        db.execute("INSERT INTO memberships VALUES('workspace','original','owner')")
        db.execute("INSERT INTO devices VALUES('device','workspace')")
        db.execute("INSERT INTO device_sessions VALUES('device-session','device','keep-device-token')")
        db.execute("INSERT INTO web_sessions VALUES('legacy-session','original','revoke-web-token')")
        db.execute("INSERT INTO account_identities VALUES('google','https://accounts.google.com','subject','original','2025-01-01T00:00:00.000Z')")
    path.chmod(0o600)


def migrate(path, execute=True):
    args = [str(TEST_NODE), str(MIGRATOR), '--database', str(path)]
    if execute:
        args += ['--execute', '--accept-web-reauth']
    return subprocess.run(args, capture_output=True, timeout=20, env={
        'PATH': str(TEST_NODE.parent) + ':/usr/bin:/bin', 'AWS_EC2_METADATA_DISABLED': 'true'})


def receipt(state):
    return {'bindings': c.receipt_bindings(state), 'isolation': {
        'network_namespace': True, 'mount_namespace': True, 'mount_make_rprivate': True,
        'pid_namespace': True, 'private_proc': True,
        'fake_config_bound': True, 'clone_db_bound': True, 'service_uid': state['service_uid'],
        'clean_environment': True}, 'checks': {'migration': True, 'legacy_rows_preserved': True,
        'device_sessions_preserved': True, 'legacy_web_sessions_revoked': True,
        'provider_transport_bounds': True,
        'old_code_retained_db': True, 'google_facebook_enabled': True, 'twitch_disabled': True,
        'ses_required_available': True, 'anonymous_me_401': True, 'new_user_rollback_block': True},
        'result': 'PASS'}


class PureSafetyTests(unittest.TestCase):
    def test_private_npm_umask_becomes_service_readable_without_following_links(self):
        with tempfile.TemporaryDirectory() as temporary:
            target = Path(temporary).resolve()
            modules = target / 'server/node_modules'
            package = modules / 'package'
            package.mkdir(parents=True, mode=0o700)
            source = package / 'index.js'
            source.write_bytes(b'public package bytes')
            source.chmod(0o600)
            alias = modules / 'alias'
            alias.symlink_to('package/index.js')
            with patch.object(c, 'safe', side_effect=lambda path, **kwargs: Path(path)):
                c.normalize_dependencies(target)
                self.assertEqual(stat.S_IMODE(modules.stat().st_mode), 0o755)
                self.assertEqual(stat.S_IMODE(package.stat().st_mode), 0o755)
                self.assertEqual(stat.S_IMODE(source.stat().st_mode), 0o644)
                self.assertEqual(source.read_bytes(), b'public package bytes')
                self.assertEqual(os.readlink(alias), 'package/index.js')
                alias.unlink()
                alias.symlink_to('../../../outside')
                with self.assertRaises(c.Blocked):
                    c.normalize_dependencies(target)

    def test_host_and_scope_bindings(self):
        self.assertEqual(c.OLD, '331b7d81702d272e03b94e458076ab67b4495992daceb06100a2a8529a905713')
        self.assertEqual(c.DB_IDENTITY, [66305, 310626])
        self.assertEqual((c.ACCOUNT, c.INSTANCE, c.EIP), ('962379336291', 'i-0c84a5d8668e47d8b', '54.166.237.147'))
        self.assertEqual(c.RETENTION.parent, c.ENV.parent)
        self.assertFalse(any('/public/' in n for n in c.FULL_FILES | c.HUNK_FILES | c.NEW_MODULES))
        self.assertIn('/etc/systemd/system/emberstage-backup.timer', c.PROTECTED)

    def test_unpinned_fails_closed_before_identity_or_runtime_reads(self):
        with patch.object(c, 'PAYLOAD_SHA256', None), patch.object(c, 'identity_proof') as identity, \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(c.main(['--execute', '/synthetic', 'a' * 64]), 1)
            identity.assert_not_called()
            with self.assertRaises(c.Blocked):
                c.pins_ready()

    def test_env_add_only_exact_original_bytes(self):
        before = synthetic_env()
        after = c.merge_env(before, 'a' * 64)
        self.assertEqual(after, before + b'AUTH_SECRET=' + b'a' * 64 + b'\n')
        self.assertEqual(c.env_values(after)[0], {**c.env_values(before)[0], 'AUTH_SECRET': 'a' * 64})

    def test_env_rejects_secret_reuse_and_injection_and_twitch(self):
        for extra in (b'AUTH_SECRET=old\n', b'NANGO_SECRET_KEY=duplicate\n', b'AUTH_TWITCH_OTHER=enabled\n',
                      b'EVIL=x\x00\n', b'EVIL=x', b'EVIL="x"y"\n'):
            with self.subTest(extra=extra), self.assertRaises(c.Blocked):
                c.merge_env(synthetic_env() + extra, 'a' * 64)
        with self.assertRaises(c.Blocked):
            c.merge_env(synthetic_env(), 'a' * 64 + '\nOTHER=evil')
        with self.assertRaises(c.Blocked):
            c.merge_env(synthetic_env().replace(b'ENCRYPTION_SECRET="synthetic-only"',
                b'ENCRYPTION_SECRET="' + b'a' * 64 + b'"'), 'a' * 64)

    def test_payload_exact_scope_hunks_and_inventory(self):
        contents, changes, before, files = {}, {}, {}, {}
        old = {n: ('old:' + n).encode() for n in c.FULL_FILES | c.HUNK_FILES}
        old['server/public/app.js'] = b'preserved UI'
        for n in c.FULL_FILES | c.NEW_MODULES | c.HUNK_FILES:
            before[n] = c.digest(old[n]) if n in old else None
            if n in c.HUNK_FILES:
                hunk = [{'before': old[n].decode(), 'after': 'new:' + n}]
                changes[n] = c.digest(c.packed(hunk))
                files[n] = {'before_sha256': before[n], 'changes': hunk}
            else:
                contents[n] = c.digest(('new:' + n).encode())
                files[n] = {'before_sha256': before[n], 'content': 'new:' + n}
        with patch.multiple(c, CONTENT_HASHES=contents, CHANGE_HASHES=changes, BEFORE_HASHES=before,
                PAYLOAD_SHA256='a' * 64, NEW_DEPENDENCIES='b' * 64, REHEARSAL_RUNNER_SHA256='c' * 64):
            result = c.apply_payload(old, {'files': files})
            self.assertEqual(result['server/public/app.js'], b'preserved UI')
            self.assertEqual(set(result), set(old) | c.NEW_MODULES)
            for kind in ('extra', 'missing', 'drift', 'hunk', 'ambiguous'):
                bad = copy.deepcopy(files)
                base = dict(old)
                n = 'server/src/server.js'
                if kind == 'extra':
                    bad['server/public/app.js'] = {'content': 'bad'}
                elif kind == 'missing':
                    del bad['server/src/auth-schema.js']
                elif kind == 'drift':
                    base[n] += b'drift'
                elif kind == 'hunk':
                    bad[n]['changes'][0]['after'] += 'outside-approved-hunk'
                else:
                    base[n] *= 2
                with self.subTest(kind=kind), self.assertRaises(c.Blocked):
                    c.apply_payload(base, {'files': bad})

    def test_json_duplicates_and_manifest_escapes(self):
        with self.assertRaises(c.Blocked):
            c.parse(b'{"files":{},"files":{}}')
        good = ''.join(f'{i:064x}  file-{i}\n' for i in range(30)).encode()
        self.assertEqual(len(c.manifest(good)), 30)
        for bad in (good.replace(b'file-1\n', b'../escape\n'), good.replace(b'file-1\n', b'file-0\n'),
                    good.replace(b'file-1\n', b'server/node_modules/evil\n')):
            with self.assertRaises(c.Blocked):
                c.manifest(bad)

    def test_install_dependencies_clean_environment_and_only_new_tree(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            target = root / 'releases' / ('b' * 64)
            work = root / 'private'
            work.mkdir()
            (target / 'server').mkdir(parents=True)
            (target / 'server/package-lock.json').write_bytes(b'locked')
            with patch.object(c, 'ROOT', root), patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)), \
                    patch.object(c, 'current', return_value=c.OLD), patch.object(c, 'dependency_inventory') as inventory, \
                    patch.object(c, 'command') as command:
                command.side_effect = lambda *args, **kwargs: (target / 'server/node_modules').mkdir(mode=0o700)
                c.install_dependencies(target, work)
                args, kw = command.call_args
                self.assertIn('--ignore-scripts', args[0])
                self.assertIn('--omit=dev', args[0])
                self.assertEqual(kw['cwd'], target / 'server')
                self.assertNotEqual(kw['env']['NPM_CONFIG_USERCONFIG'], kw['env']['NPM_CONFIG_GLOBALCONFIG'])
                self.assertEqual(set(kw['env']), {'HOME', 'NPM_CONFIG_USERCONFIG', 'NPM_CONFIG_GLOBALCONFIG', 'NPM_CONFIG_CACHE'})
                self.assertEqual(stat.S_IMODE((target / 'server/node_modules').stat().st_mode), 0o755)
                inventory.assert_called_once_with(target, c.NEW_DEPENDENCIES)
                with self.assertRaises(c.Blocked):
                    c.install_dependencies(root / 'releases' / c.OLD, work)

    def test_command_drops_inherited_credentials(self):
        result = type('Result', (), {'returncode': 0, 'stdout': b'ok'})()
        with patch.dict(os.environ, {'AUTH_SECRET': 'synthetic', 'AWS_ACCESS_KEY_ID': 'synthetic',
                'HOME': '/synthetic-secret-home', 'NODE_OPTIONS': '--require=evil'}), \
                patch.object(c.subprocess, 'run', return_value=result) as run:
            self.assertEqual(c.command(['synthetic']), b'ok')
            env = run.call_args.kwargs['env']
            self.assertEqual(env['AWS_EC2_METADATA_DISABLED'], 'true')
            self.assertFalse({'AUTH_SECRET', 'AWS_ACCESS_KEY_ID', 'HOME', 'NODE_OPTIONS'} & set(env))

    def test_receipt_all_bindings_and_guest_proofs_required(self):
        state = {'fence': 'f' * 64, 'controller_sha256': 'c' * 64, 'payload_sha256': 'p' * 64,
            'new_release': 'r' * 64, 'new_manifest_sha256': 'm' * 64,
            'old_env_metadata': {'sha256': 'old'}, 'new_env_metadata': {'sha256': 'new'},
            'clone_sha256': 'clone', 'protected': {}, 'service_uid': 999}
        data = receipt(state)
        with patch.object(c, 'read', return_value=c.packed(data)):
            c.validate_receipt(state, '/synthetic', c.digest(c.packed(data)))
        for section in ('bindings', 'isolation', 'checks'):
            for key in data[section]:
                bad = copy.deepcopy(data)
                bad[section][key] = 'tampered'
                with self.subTest(section=section, key=key), patch.object(c, 'read', return_value=c.packed(bad)), \
                        self.assertRaises(c.Blocked):
                    c.validate_receipt(state, '/synthetic', c.digest(c.packed(bad)))
        with patch.object(c, 'read', return_value=c.packed(data)), self.assertRaises(c.Blocked):
            c.validate_receipt(state, '/synthetic', 'a' * 64)

    def test_stage_never_switches_live_service_env_or_database(self):
        text = SOURCE.read_text().split('def execute(', 1)[1].split('def rollback_users_safe(', 1)[0]
        self.assertNotIn('atomic_env(', text)
        self.assertNotIn('replace_current(', text)
        self.assertNotIn('stop_service(', text)
        self.assertNotIn("'--execute'", text)

    def test_stop_requires_inactive_dead_zero_pids_and_empty_cgroup(self):
        good = b'ActiveState=inactive\nSubState=dead\nMainPID=0\nControlPID=0\nControlGroup=\n'
        with patch.object(c, 'command', return_value=good), patch.object(c, 'safe'), \
                patch.object(c.os.path, 'lexists', return_value=False):
            c.service_stopped()
        for old, new in ((b'inactive', b'active'), (b'dead', b'running'), (b'MainPID=0', b'MainPID=1'),
                         (b'ControlPID=0', b'ControlPID=1')):
            with patch.object(c, 'command', return_value=good.replace(old, new)), self.assertRaises(c.Blocked):
                c.service_stopped()

    def test_uncertain_stop_never_mutates_or_starts(self):
        with patch.object(c, 'stop_service', side_effect=c.Blocked()), patch.object(c, 'record'), \
                patch.object(c, 'atomic_env') as env, patch.object(c, 'replace_current') as link, \
                patch.object(c, 'command') as command, contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(c.rollback(Path('/synthetic/journal'), {}))
            env.assert_not_called()
            link.assert_not_called()
            command.assert_not_called()

    def test_missing_partial_and_armed_journals_never_replay(self):
        with tempfile.TemporaryDirectory() as tmp:
            retention = Path(tmp).resolve()
            work = retention / ('a' * 64)
            work.mkdir()
            with patch.object(c, 'RETENTION', retention), patch.object(c, 'ENV', retention / 'runtime.env'), \
                    patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)):
                with self.assertRaises(FileNotFoundError):
                    c.no_armed_transactions()
                for phase in (*c.ARMED, 'validated_before_backup', 'unknown'):
                    (work / 'journal.json').write_bytes(c.packed({'phase': phase}))
                    with self.subTest(phase=phase), self.assertRaises(c.Blocked):
                        c.no_armed_transactions()

    def test_signal_not_swallowed_in_health(self):
        with self.assertRaises(c.Blocked):
            c.signal_stop(15, None)
        with patch.object(c, 'fetch', side_effect=c.Blocked()), self.assertRaises(c.Blocked):
            c.health({}, True)

    def test_root_private_safe_paths_reject_links_hardlinks_and_unsafe_owners(self):
        directory = SimpleNamespace(st_uid=0, st_mode=stat.S_IFDIR | 0o755, st_nlink=1)
        for mode, owner, links in ((stat.S_IFLNK | 0o777, 0, 1), (stat.S_IFREG | 0o600, 0, 2),
                                  (stat.S_IFREG | 0o600, 1000, 1), (stat.S_IFREG | 0o666, 0, 1)):
            leaf = SimpleNamespace(st_uid=owner, st_mode=mode, st_nlink=links)
            with patch.object(Path, 'lstat', lambda p: leaf if str(p) == '/safe/file' else directory), \
                    self.assertRaises(c.Blocked):
                c.safe('/safe/file', mode=0o600)

    def test_nonempty_process_thread_or_populated_cgroup_blocks(self):
        output = b'ActiveState=inactive\nSubState=dead\nMainPID=0\nControlPID=0\nControlGroup=/system.slice/emberstage.service\n'
        for unsafe in ('cgroup.procs', 'cgroup.threads', 'cgroup.events'):
            def read(path, *args, **kw):
                name = Path(path).name
                if name == 'cgroup.events':
                    return b'populated 1\n' if unsafe == name else b'populated 0\n'
                return b'123\n' if unsafe == name else b''
            with patch.object(c, 'command', return_value=output), patch.object(c, 'safe'), \
                    patch.object(c, 'read', side_effect=read), patch.object(c.os.path, 'lexists', return_value=True), \
                    patch.object(Path, 'rglob', return_value=[]), self.assertRaises(c.Blocked):
                c.service_stopped()


@unittest.skipUnless(TEST_NODE.is_file(), 'explicit synthetic Node24 unavailable')
class SQLiteMigrationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name).resolve()
        self.db = self.root / 'fixture.db'
        fixture(self.db)

    def tearDown(self):
        self.tmp.cleanup()

    def test_actual_pinned_migrator_ddl_ids_passwords_and_device_rows(self):
        with c.db_open(self.db) as db:
            before = c.preserved_snapshot(db)
        result = migrate(self.db)
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        self.assertEqual(json.loads(result.stdout)['status'], 'migrated')
        with c.db_open(self.db) as db:
            self.assertEqual(c.preserved_snapshot(db, {n: v['columns'] for n, v in before.items()}), before)
            self.assertEqual(c.user_ids(db), ['original'])
            self.assertEqual(db.execute('SELECT user_id,provider_id FROM auth_accounts ORDER BY provider_id').fetchall(),
                [('original', 'credential'), ('original', 'google')])
            self.assertTrue(db.execute("SELECT password FROM auth_accounts WHERE provider_id='credential'").fetchone()[0].startswith('emberstage-v1:'))
        with patch.object(c, 'DATABASE', self.db), patch.object(c, 'database_identity', return_value=c.DB_IDENTITY), \
                patch.object(c, 'service_stopped'):
            c.purge_legacy_sessions(before)
        with c.db_open(self.db) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM web_sessions').fetchone(), (0,))
            self.assertEqual(db.execute('SELECT token FROM device_sessions').fetchone(), ('keep-device-token',))
            self.assertEqual(c.preserved_snapshot(db, {n: v['columns'] for n, v in before.items()}), before)

    def test_migration_email_collision_rolls_back_all_ddl(self):
        with sqlite3.connect(self.db) as db:
            db.execute("INSERT INTO users SELECT 'other',' OLD@example.test ',password_hash,has_password,email_verification_required,email_verified_at,created_at FROM users")
        result = migrate(self.db)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'AUTH_MIGRATION_EMAIL_COLLISION', result.stderr)
        with c.db_open(self.db) as db:
            self.assertFalse(db.execute("SELECT 1 FROM sqlite_master WHERE name='auth_accounts'").fetchone())
            self.assertFalse(any(r[1].startswith('auth_') for r in db.execute('PRAGMA table_info(users)')))

    def test_session_purge_rejects_original_row_drift_without_deleting(self):
        with c.db_open(self.db) as db:
            before = c.preserved_snapshot(db)
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE device_sessions SET token='drift'")
        with patch.object(c, 'DATABASE', self.db), patch.object(c, 'database_identity', return_value=c.DB_IDENTITY), \
                patch.object(c, 'service_stopped'), self.assertRaises(c.Blocked):
            c.purge_legacy_sessions(before)
        with c.db_open(self.db) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM web_sessions').fetchone(), (1,))

    def test_backup_is_private_separate_inode_and_integrity_checked(self):
        with patch.object(c, 'DATABASE', self.db), patch.object(c, 'database_identity', return_value=c.DB_IDENTITY), \
                patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)):
            target = self.root / 'backup.db'
            sha = c.db_backup(target)
            self.assertEqual(sha, c.digest(target.read_bytes()))
            self.assertNotEqual(target.stat().st_ino, self.db.stat().st_ino)
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            with c.db_open(target) as db:
                c.db_integrity(db)

    def test_legacy_auth0_table_is_not_excluded_by_sql_wildcard(self):
        with sqlite3.connect(self.db) as db:
            db.execute('CREATE TABLE auth0_identities(subject TEXT,user_id TEXT)')
        with c.db_open(self.db) as db:
            self.assertIn('auth0_identities', c.preserved_snapshot(db))

    def test_authoritative_preflight_rejects_canonical_email_collision(self):
        with sqlite3.connect(self.db) as db:
            db.execute("INSERT INTO users SELECT 'collision',?,password_hash,has_password,email_verification_required,email_verified_at,created_at FROM users", ('\ufeff OLD@example.test \u00a0',))
        with c.db_open(self.db) as db, self.assertRaises(c.Blocked):
            c.db_preflight(db)
        with patch.object(c, 'DATABASE', self.db), patch.object(c, 'database_identity', return_value=c.DB_IDENTITY), \
                patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)), self.assertRaises(c.Blocked):
            c.db_backup(self.root / 'rejected-backup.db')

    def test_authoritative_preflight_requires_existing_user_owner_for_every_device(self):
        with c.db_open(self.db) as db:
            c.db_preflight(db)
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE memberships SET role='operator'")
        with c.db_open(self.db) as db:
            c.db_integrity(db)  # FK validity alone is not an ownership proof.
            with self.assertRaises(c.Blocked):
                c.db_preflight(db)
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE memberships SET role='owner',user_id='nonexistent'")
        with c.db_open(self.db) as db, self.assertRaises(c.Blocked):
            c.db_preflight(db)


@unittest.skipUnless(TEST_NODE.is_file(), 'explicit synthetic Node24 unavailable')
class TransactionTests(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.tmp = self.stack.enter_context(tempfile.TemporaryDirectory())
        self.root = Path(self.tmp).resolve()
        self.db = self.root / 'fixture.db'
        fixture(self.db)
        self.payload = 'a' * 64
        self.work = self.root / 'transactions' / self.payload
        self.work.mkdir(parents=True)
        self.env = self.root / 'runtime.env'
        self.env.write_bytes(b'placeholder')
        self.env.chmod(0o600)
        self.code = self.root / 'code'
        self.code.mkdir()
        self.content = {'server/public/app.js': b'unchanged'}
        archive, sums = c.archive_bytes(self.content)
        self.new = c.digest(archive)
        (self.code / 'current').symlink_to('releases/' + c.OLD)
        for target in (c.OLD, self.new):
            (self.code / 'releases' / target).mkdir(parents=True)
        self.calls = []
        self.failure = None
        self.stack.enter_context(patch.multiple(c, ROOT=self.code, ENV=self.env, DATABASE=self.db,
            RETENTION=self.work.parent, PAYLOAD_SHA256=self.payload,
            NEW_DEPENDENCIES='d' * 64, REHEARSAL_RUNNER_SHA256='e' * 64))
        self.stack.enter_context(patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)))
        # Real atomic symlink operations; ownership checks are isolated from the
        # non-root synthetic filesystem, never relaxed in production code.
        self.stack.enter_context(patch.object(c, 'current', side_effect=lambda:
            os.readlink(self.code / 'current').removeprefix('releases/')))
        self.stack.enter_context(patch.object(c, 'pins_ready'))
        self.stack.enter_context(patch.object(c, 'no_armed_transactions'))
        self.stack.enter_context(patch.object(c, 'protected', return_value={}))
        self.stack.enter_context(patch.object(c, 'database_identity', return_value=c.DB_IDENTITY))
        self.stack.enter_context(patch.object(c, 'load_release', return_value=self.content))
        self.stack.enter_context(patch.object(c, 'apply_payload', return_value=self.content))
        self.stack.enter_context(patch.object(c, 'command', side_effect=self.command))
        self.stack.enter_context(patch.object(c, 'service_stopped', side_effect=lambda: self.calls.append('stopped-proof')))
        self.stack.enter_context(patch.object(c, 'stop_service', side_effect=lambda: self.calls.append('stop')))
        self.stack.enter_context(patch.object(c, 'health', side_effect=lambda s, a: self.calls.append('health-new' if a else 'health-old')))
        self.stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        original = synthetic_env()
        self.env.write_bytes(original)
        old_meta = c.metadata(self.env)
        merged = c.merge_env(original, 'f' * 64)
        new_meta = {**old_meta, 'sha256': c.digest(merged)}
        c.write_new(self.work / 'runtime.env.rollback', original, meta=old_meta)
        c.write_new(self.work / 'runtime.env.new', merged, meta=new_meta)
        stage_sha = c.db_backup(self.work / 'database.stage.db')
        c.write_new(self.work / 'database.rehearsal.db', (self.work / 'database.stage.db').read_bytes())
        raw = b'{"files":{}}'
        self.stack.enter_context(patch.object(c, 'PAYLOAD_SHA256', c.digest(raw)))
        # Payload hash used for lookup is bound to actual retained bytes.
        self.work.rename(self.work.parent / c.digest(raw))
        self.payload = c.digest(raw)
        self.work = self.work.parent / self.payload
        self.state = {'old_release': c.OLD, 'new_release': self.new, 'payload_sha256': self.payload,
            'phase': 'staged_guest_rehearsal_required', 'controller_sha256': c.digest(SOURCE.read_bytes()),
            'fence': 'f' * 64, 'protected': {}, 'database_identity': c.DB_IDENTITY, 'service_uid': 999,
            'original_env_identity': [self.env.stat().st_dev, self.env.stat().st_ino],
            'old_env_metadata': old_meta, 'new_env_metadata': new_meta,
            'stage_backup_sha256': stage_sha, 'clone_sha256': stage_sha,
            'old_auth': {}, 'old_billing': {}, 'new_manifest_sha256': c.digest(sums),
            'old_manifest': {'server/public/app.js': c.digest(b'unchanged')},
            'new_manifest': {'server/public/app.js': c.digest(b'unchanged')}}
        c.write_new(self.work / 'fence', self.state['fence'].encode())
        c.write_new(self.work / 'payload.json', raw)
        c.write_new(self.work / 'release.tar', archive)
        c.write_new(self.work / 'journal.json', c.packed(self.state))
        self.receipt = self.root / 'receipt.json'
        self.receipt.write_bytes(c.packed(receipt(self.state)))
        self.receipt.chmod(0o600)

    def tearDown(self):
        self.stack.close()

    def command(self, args, **kw):
        if '--database' in args:
            executing = '--execute' in args
            self.calls.append('migrate' if executing else 'plan')
            if executing and self.failure == 'migration':
                raise c.Blocked()
            result = migrate(self.db, executing)
            c.require(result.returncode == 0)
            return result.stdout
        if 'start' in args:
            self.calls.append('start')
        return b''

    def activate(self):
        return c.finish('--activate', self.payload, self.new, self.receipt, c.digest(self.receipt.read_bytes()))

    def state_now(self):
        return c.parse((self.work / 'journal.json').read_bytes())

    def assert_retained_db(self, migrated=True):
        with c.db_open(self.db) as db:
            self.assertEqual(db.execute('SELECT COUNT(*) FROM web_sessions').fetchone(), (0,))
            self.assertEqual(db.execute('SELECT token FROM device_sessions').fetchone(), ('keep-device-token',))
            self.assertEqual(c.user_ids(db), ['original'])
            if migrated:
                self.assertEqual(db.execute('SELECT COUNT(*) FROM auth_migration').fetchone(), (1,))

    def test_activate_prepared_then_explicit_finalize(self):
        self.assertEqual(self.activate(), 0)
        self.assertEqual(self.state_now()['phase'], 'prepared_parent_verify_required')
        self.assertEqual(c.current(), self.new)
        self.assert_retained_db()
        self.assertEqual(c.finish('--finalize', self.payload, self.new), 0)
        self.assertEqual(self.state_now()['phase'], 'finalized_after_explicit_parent_verification')

    def test_rollback_keeps_migration_and_session_revoke_restores_env_code_only(self):
        self.assertEqual(self.activate(), 0)
        self.assertEqual(c.finish('--rollback', self.payload, self.new), 0)
        self.assertEqual(c.current(), c.OLD)
        self.assertEqual(c.metadata(self.env), self.state['old_env_metadata'])
        self.assert_retained_db()

    def test_migration_failure_rollback_never_restores_db_or_sessions(self):
        self.failure = 'migration'
        self.assertEqual(self.activate(), 1)
        self.assertEqual(c.current(), c.OLD)
        self.assertEqual(self.state_now()['phase'], 'rolled_back_live_db_retained')
        self.assert_retained_db(migrated=False)

    def test_new_framework_user_blocks_rollback_and_retains_gated_stopped(self):
        self.assertEqual(self.activate(), 0)
        with sqlite3.connect(self.db) as db:
            db.execute("INSERT INTO users(id,auth_email,auth_name,auth_updated_at) VALUES('new-framework','new@example.test','new','2026-01-01')")
        self.calls.clear()
        self.assertEqual(c.finish('--rollback', self.payload, self.new), 1)
        self.assertEqual(c.current(), self.new)
        self.assertEqual(self.state_now()['phase'], 'blocked_reconcile_required')
        self.assertNotIn('start', self.calls)
        self.assertEqual(self.calls[0], 'stop')

    def test_missing_backup_blocks_without_database_write_or_restart(self):
        self.assertEqual(self.activate(), 0)
        (self.work / 'database.final.db').unlink()
        before = self.db.read_bytes()
        self.calls.clear()
        self.assertEqual(c.finish('--rollback', self.payload, self.new), 1)
        self.assertEqual(self.db.read_bytes(), before)
        self.assertNotIn('start', self.calls)

    def test_unreadable_database_retains_gated_stopped_without_restore(self):
        self.assertEqual(self.activate(), 0)
        self.db.write_bytes(b'synthetic-invalid-database')
        self.calls.clear()
        self.assertEqual(c.finish('--rollback', self.payload, self.new), 1)
        self.assertEqual(c.current(), self.new)
        self.assertEqual(self.db.read_bytes(), b'synthetic-invalid-database')
        self.assertNotIn('start', self.calls)

    def test_unknown_rollback_journal_stops_before_rejecting(self):
        (self.work / 'journal.json').write_bytes(b'{}')
        self.calls.clear()
        with self.assertRaises(c.Blocked):
            c.finish('--rollback', self.payload, self.new)
        self.assertEqual(self.calls, ['stop'])

    def test_protected_drift_stops_without_env_link_or_start(self):
        self.assertEqual(self.activate(), 0)
        self.calls.clear()
        with patch.object(c, 'protected', return_value={'unknown-drift': {}}):
            self.assertEqual(c.finish('--rollback', self.payload, self.new), 1)
        self.assertEqual(c.current(), self.new)
        self.assertNotIn('start', self.calls)

    def test_signal_after_env_switch_rolls_back_retaining_migration(self):
        original = c.atomic_env
        def interrupted(data, stage, meta):
            original(data, stage, meta)
            if stage.name == 'env.stage':
                c.signal_stop(15, None)
        with patch.object(c, 'atomic_env', side_effect=interrupted):
            self.assertEqual(self.activate(), 1)
        self.assertEqual(c.current(), c.OLD)
        self.assertEqual(c.metadata(self.env), self.state['old_env_metadata'])
        self.assert_retained_db()

    def test_signal_after_symlink_switch_rolls_back_retaining_migration(self):
        original = c.replace_current
        def interrupted(target, label):
            original(target, label)
            c.signal_stop(15, None)
        with patch.object(c, 'replace_current', side_effect=interrupted):
            self.assertEqual(self.activate(), 1)
        self.assertEqual(c.current(), c.OLD)
        self.assert_retained_db()

    def test_signal_during_armed_journal_attempt_runs_rollback(self):
        original = c.record
        def interrupted(journal, state, phase):
            if phase == 'rollback_armed':
                c.signal_stop(15, None)
            return original(journal, state, phase)
        with patch.object(c, 'record', side_effect=interrupted):
            self.assertEqual(self.activate(), 1)
        self.assertIn('stop', self.calls)
        self.assertNotIn('migrate', self.calls)
        self.assertEqual(self.state_now()['phase'], 'rolled_back_live_db_retained')

    def test_rejected_receipt_never_arms_or_stops(self):
        data = json.loads(self.receipt.read_bytes())
        data['isolation']['mount_make_rprivate'] = False
        self.receipt.write_bytes(c.packed(data))
        self.assertEqual(self.activate(), 1)
        self.assertNotIn('stop', self.calls)
        self.assertEqual(self.state_now()['phase'], 'staged_guest_rehearsal_required')

    def test_final_owner_preflight_catches_drift_after_stage_before_migration(self):
        with sqlite3.connect(self.db) as db:
            db.execute("UPDATE memberships SET role='operator'")
        self.assertEqual(self.activate(), 1)
        self.assertNotIn('migrate', self.calls)
        with c.db_open(self.db) as db:
            self.assertFalse(db.execute("SELECT 1 FROM sqlite_master WHERE name='auth_migration'").fetchone())

    def test_retained_ambiguous_armed_phase_cannot_reactivate(self):
        c.record(self.work / 'journal.json', self.state, 'migration_started')
        with self.assertRaises(c.Blocked):
            self.activate()
        self.assertNotIn('migrate', self.calls)


if __name__ == '__main__':
    unittest.main()
