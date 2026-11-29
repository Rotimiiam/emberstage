"""Synthetic safety tests only: no main(), IMDS, npm, systemctl, or live paths."""
import importlib.util
from contextlib import ExitStack
from contextlib import redirect_stdout
import io
import json
import os
import sqlite3
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('release_email', Path(__file__).with_name('release-email.py'))
release = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(release)


def source_fixture():
    old = {name: ('unique ' + name + '\n').encode() for name in release.ALLOWED - release.NEW_FILES}
    for i in range(23 - len(old)):
        old[f'server/unchanged/fixture-{i}.txt'] = f'untouched-{i}\n'.encode()
    files = {}
    for name in release.REQUIRED:
        files[name] = {'before_sha256': release.digest(old[name]) if name in old else None,
                       'content': 'replacement ' + name + '\n'}
    files[release.DROPIN_NAME]['content'] = release.DROPIN_BYTES.decode()
    return old, {'files': files}


def env_fixture():
    return (b'# existing runtime config\nNODE_ENV=production\n'
            b'APP_BASE_URL="https://account.emberstage.live"\n'
            b'DATABASE_URL=/var/lib/emberstage/emberstage.db\n'
            b'ENCRYPTION_SECRET="synthetic-opaque-secret-never-print"\n'
            b'CAMERA_ROOMS_ENABLED=true\nCAMERA_PUBLIC_ORIGIN=https://live.emberstage.live\n'
            b'PAYSTACK_SECRET_KEY=\nNANGO_SECRET_KEY=\n'
            b'UNRELATED_OPAQUE_VALUE="preserve $literal; bytes"\n')


class EmailReleaseSafety(unittest.TestCase):
    def setUp(self):
        # Resolve platform /var aliases once, so our synthetic root itself is link-free.
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name).resolve()

    def tearDown(self):
        self.temp.cleanup()

    def test_import_has_no_live_side_effects(self):
        with patch.object(release, 'identity_proof', side_effect=AssertionError('network forbidden')), \
             patch.object(release, 'command', side_effect=AssertionError('command forbidden')):
            self.assertEqual(release.main([]), 1)

    def test_full_overlay_is_bound_and_preserves_unrelated_camera_bytes(self):
        old, payload = source_fixture()
        result = release.apply_payload(old, payload)
        for name, data in old.items():
            if name not in release.ALLOWED:
                self.assertEqual(result[name], data)
        self.assertEqual(result[release.DROPIN_NAME], release.DROPIN_BYTES)
        for bad_name in ['server/src/camera-rooms.js', 'server/.env', '../escape', '/etc/shadow']:
            invalid = json.loads(json.dumps(payload))
            invalid['files'][bad_name] = {'before_sha256': None, 'content': 'bad'}
            with self.assertRaises(ValueError):
                release.apply_payload(old, invalid)
        invalid = json.loads(json.dumps(payload))
        invalid['files']['server/src/server.js']['before_sha256'] = '0' * 64
        with self.assertRaises(ValueError):
            release.apply_payload(old, invalid)

    def test_text_hunks_require_exact_unique_anchors_and_original_hash(self):
        old, payload = source_fixture()
        name = 'server/src/server.js'
        payload['files'][name] = {'before_sha256': release.digest(old[name]),
                                  'changes': [{'before': 'unique', 'after': 'auth-only'}]}
        self.assertEqual(release.apply_payload(old, payload)[name], old[name].replace(b'unique', b'auth-only'))
        for before in ['', 'not-present']:
            payload['files'][name]['changes'][0]['before'] = before
            with self.assertRaises(ValueError):
                release.apply_payload(old, payload)
        old[name] = b'repeated repeated'
        payload['files'][name] = {'before_sha256': release.digest(old[name]),
                                  'changes': [{'before': 'repeated', 'after': 'bad'}]}
        with self.assertRaises(ValueError):
            release.apply_payload(old, payload)

    def test_only_known_new_files_and_exact_imds_dropin_are_accepted(self):
        old, payload = source_fixture()
        payload['files']['server/src/server.js']['before_sha256'] = None
        with self.assertRaises(ValueError):
            release.apply_payload(old, payload)
        old, payload = source_fixture()
        payload['files'][release.DROPIN_NAME]['content'] += 'IPAddressAllow=any\n'
        with self.assertRaises(ValueError):
            release.apply_payload(old, payload)
        old, payload = source_fixture()
        del payload['files']['server/package-lock.json']
        with self.assertRaises(ValueError):
            release.apply_payload(old, payload)

    def test_runtime_overlay_preserves_every_non_ses_line_without_evaluation(self):
        original = env_fixture()
        self.assertEqual(release.runtime_overlay(original), original +
                         b'SES_REGION=us-east-1\nSES_FROM_EMAIL=noreply@emberstage.live\n')
        configured = original + b'SES_REGION=other-region\nSES_FROM_EMAIL="old@example.com"\n'
        self.assertEqual(release.runtime_overlay(configured), release.runtime_overlay(original))
        for bad in [original.replace(b'https://account.emberstage.live', b'http://account.emberstage.live'),
                    original + b'APP_BASE_URL=https://other.example\n',
                    original + b'SES_REGION=a\nSES_REGION=b\n',
                    original + b'AWS_ACCESS_KEY_ID=synthetic\n',
                    original + b'export MALICIOUS=ignored\n', original + b'\x00']:
            with self.assertRaises(ValueError):
                release.runtime_overlay(bad)

    def test_recursive_no_links_rejects_parent_target_and_dangling_symlinks(self):
        real = self.root / 'real'
        real.mkdir()
        (self.root / 'link').symlink_to(real, target_is_directory=True)
        for target in [self.root / 'link', self.root / 'link' / 'future-file']:
            with self.assertRaises(ValueError):
                release.safe(target)
        (real / 'dangling').symlink_to(self.root / 'absent')
        with self.assertRaises(ValueError):
            release.safe_tree(real)
        with self.assertRaises(ValueError):
            release.write_new(real / 'dangling', b'no overwrite')

    def test_archive_is_deterministic_exact_and_rejects_tar_links_or_traversal(self):
        old, payload = source_fixture()
        content = release.apply_payload(old, payload)
        archive = release.bundle_bytes(content)
        self.assertEqual(archive, release.bundle_bytes(content))
        release.verify_archive(archive, content)
        for malicious in ['symlink', 'hardlink', 'traversal', 'duplicate']:
            output = io.BytesIO()
            with tarfile.open(fileobj=output, mode='w') as target:
                with tarfile.open(fileobj=io.BytesIO(archive)) as source:
                    for member in source.getmembers():
                        if member.name == 'server/src/server.js':
                            if malicious in ['symlink', 'hardlink']:
                                member.type = tarfile.SYMTYPE if malicious == 'symlink' else tarfile.LNKTYPE
                                member.linkname = '/etc/shadow'
                                member.size = 0
                                target.addfile(member)
                                continue
                            if malicious == 'traversal':
                                member.name = '../escape'
                        target.addfile(member, source.extractfile(member))
                        if malicious == 'duplicate' and member.name == 'server/src/server.js':
                            target.addfile(member, io.BytesIO(content[member.name]))
            with self.assertRaises(ValueError):
                release.verify_archive(output.getvalue(), content)

    def test_atomic_runtime_rollback_preserves_hash_owner_mode_and_timestamp(self):
        env = self.root / 'runtime.env'
        release.write_new(env, env_fixture())
        old_metadata = release.file_metadata(env)
        old_bytes = env.read_bytes()
        backup = self.root / 'runtime.env.rollback'
        release.write_new(backup, old_bytes)
        os.utime(backup, ns=(old_metadata['mtime_ns'], old_metadata['mtime_ns']))
        self.assertEqual(release.file_metadata(backup), old_metadata)
        new_bytes = release.runtime_overlay(old_bytes)
        new_metadata = {**old_metadata, 'sha256': release.digest(new_bytes)}
        release.atomic_file(env, new_bytes, self.root / '.env-stage', new_metadata)
        self.assertEqual(env.read_bytes(), new_bytes)
        release.atomic_file(env, backup.read_bytes(), self.root / '.env-rollback', old_metadata)
        self.assertEqual(release.file_metadata(env), old_metadata)
        self.assertEqual(env.read_bytes(), old_bytes)
        self.assertEqual(backup.read_bytes(), old_bytes)

    def test_failed_atomic_stage_does_not_replace_live_env(self):
        env = self.root / 'runtime.env'
        release.write_new(env, b'original')
        metadata = release.file_metadata(env)
        # Mismatching expected hash fails while old destination is still untouched.
        with self.assertRaises(ValueError):
            release.atomic_file(env, b'new', self.root / '.bad-stage', metadata)
        self.assertEqual(env.read_bytes(), b'original')
        self.assertEqual((self.root / '.bad-stage').read_bytes(), b'new')

    def test_atomic_dropin_stage_is_outside_live_dropin_directory(self):
        dropin_dir = self.root / 'emberstage.service.d'
        dropin_dir.mkdir()
        destination = dropin_dir / 'ses.conf'
        metadata = {'uid': os.getuid(), 'gid': os.getgid(), 'mode': 0o644,
                    'mtime_ns': 0, 'sha256': release.digest(release.DROPIN_BYTES)}
        release.atomic_file(destination, release.DROPIN_BYTES, self.root / '.ses-stage', metadata)
        self.assertEqual(release.file_metadata(destination), metadata)
        self.assertEqual(list(dropin_dir.iterdir()), [destination])

    def test_controller_rollback_restores_only_code_env_dropin_never_database(self):
        releases = self.root / 'releases'
        releases.mkdir()
        new, payload_hash = 'a' * 64, 'b' * 64
        for name in [release.OLD, new]:
            (releases / name).mkdir()
        (self.root / 'current').symlink_to('releases/' + new)
        work = self.root / 'work'
        work.mkdir()
        env = self.root / 'runtime.env'
        release.write_new(env, env_fixture())
        old_metadata = release.file_metadata(env)
        release.write_new(work / 'runtime.env.rollback', env.read_bytes())
        os.utime(work / 'runtime.env.rollback', ns=(old_metadata['mtime_ns'], old_metadata['mtime_ns']))
        new_env = release.runtime_overlay(env.read_bytes())
        new_metadata = {**old_metadata, 'sha256': release.digest(new_env)}
        release.atomic_file(env, new_env, self.root / '.prepare-env', new_metadata)
        dropin = self.root / 'emberstage.service.d' / 'ses.conf'
        dropin.parent.mkdir()
        release.write_new(dropin, release.DROPIN_BYTES, 0o644)
        database = self.root / 'emberstage.db'
        release.write_new(database, b'synthetic-current-db-do-not-restore')
        db_stat = database.stat()
        state = {'old_release': release.OLD, 'new_release': new, 'payload_sha256': payload_hash,
                 'protected': {'synthetic': 'unchanged'}, 'database_identity': [db_stat.st_dev, db_stat.st_ino],
                 'old_env_metadata': old_metadata, 'new_env_metadata': new_metadata,
                 'dropin_metadata': release.file_metadata(dropin), 'old_auth': {}, 'old_billing': {},
                 'old_network_policy': {'IPAddressDeny': ['169.254.169.254/32', 'fd00:ec2::254/128'], 'IPAddressAllow': []}}
        old_content, _ = source_fixture()
        with ExitStack() as stack:
            for key, value in [('ROOT', self.root), ('ENV', env), ('DROPIN', dropin), ('DATABASE', database)]:
                stack.enter_context(patch.object(release, key, value))
            stack.enter_context(patch.object(release, 'protected', return_value=state['protected']))
            stack.enter_context(patch.object(release, 'load_old', return_value=old_content))
            stack.enter_context(patch.object(release, 'schema_snapshot', return_value={}))
            stack.enter_context(patch.object(release, 'rollback_safe_to_reactivate', return_value=True))
            stack.enter_context(patch.object(release, 'network_policy', return_value=state['old_network_policy']))
            commands = stack.enter_context(patch.object(release, 'command', return_value=b''))
            health = stack.enter_context(patch.object(release, 'health'))
            record = stack.enter_context(patch.object(release, 'record'))
            release.rollback(work / 'journal.json', state)
            self.assertEqual(commands.call_count, 2)
            self.assertFalse(health.call_args.args[1])
            self.assertEqual(record.call_args.args[2], 'rolled_back_old_code_env_dropin_live_db_retained')
        self.assertEqual(os.readlink(self.root / 'current'), 'releases/' + release.OLD)
        self.assertEqual(release.file_metadata(env), old_metadata)
        self.assertFalse(os.path.lexists(dropin))
        self.assertTrue((releases / new).is_dir())
        self.assertEqual(database.read_bytes(), b'synthetic-current-db-do-not-restore')
        self.assertEqual([database.stat().st_dev, database.stat().st_ino], state['database_identity'])

    def test_current_switch_and_code_rollback_replace_only_managed_link(self):
        releases = self.root / 'releases'
        releases.mkdir()
        new = 'a' * 64
        for name in [release.OLD, new]:
            (releases / name).mkdir()
            (releases / name / 'keep').write_bytes(name.encode())
        (self.root / 'current').symlink_to('releases/' + release.OLD)
        release.replace_current(self.root, new, '.stage', release.OLD)
        self.assertEqual(os.readlink(self.root / 'current'), 'releases/' + new)
        release.replace_current(self.root, release.OLD, '.rollback', new)
        self.assertEqual(os.readlink(self.root / 'current'), 'releases/' + release.OLD)
        self.assertEqual((releases / new / 'keep').read_bytes(), new.encode())
        with self.assertRaises(ValueError):
            release.replace_current(self.root, new, '.drift', 'b' * 64)

    def test_dependency_env_has_no_ambient_credentials_or_config_paths(self):
        with patch.dict(os.environ, {'AWS_ACCESS_KEY_ID': 'synthetic', 'AWS_SECRET_ACCESS_KEY': 'synthetic',
                                    'NODE_OPTIONS': '--require=unsafe', 'NPM_CONFIG_USERCONFIG': '/private/config'}):
            env = release.clean_env(self.root)
        self.assertNotIn('AWS_ACCESS_KEY_ID', env)
        self.assertNotIn('AWS_SECRET_ACCESS_KEY', env)
        self.assertNotIn('NODE_OPTIONS', env)
        self.assertEqual(env['AWS_EC2_METADATA_DISABLED'], 'true')
        self.assertEqual(env['npm_config_userconfig'], str(self.root / 'user.npmrc'))
        self.assertEqual(env['npm_config_globalconfig'], str(self.root / 'global.npmrc'))
        self.assertNotEqual(env['npm_config_userconfig'], env['npm_config_globalconfig'])
        self.assertFalse(Path(env['npm_config_userconfig']).exists())
        self.assertFalse(Path(env['npm_config_globalconfig']).exists())

    def test_dependency_config_paths_reject_existing_files_and_links(self):
        for name in ['user.npmrc', 'global.npmrc']:
            path = self.root / name
            path.write_bytes(b'//registry.npmjs.org/:_authToken=synthetic-not-loadable')
            with self.assertRaises(ValueError):
                release.clean_env(self.root)
            path.unlink()
            path.symlink_to(self.root / 'absent-config')
            with self.assertRaises(ValueError):
                release.clean_env(self.root)
            path.unlink()

    def test_effective_network_policy_keeps_ipv6_deny_and_only_adds_ipv4_allow(self):
        with patch.object(release, 'command', side_effect=[
                b'169.254.169.254/32 fd00:ec2::254/128\n', b'127.0.0.0/8 ::1/128\n']):
            baseline = release.network_policy()
        metadata = {'synthetic': 'metadata'}
        state = {'protected': {}, 'database_identity': [1, 2],
                 'new_env_metadata': metadata, 'dropin_metadata': metadata, 'old_network_policy': baseline}
        expected = {**baseline, 'IPAddressAllow': sorted(baseline['IPAddressAllow'] + ['169.254.169.254/32'])}
        with patch.object(release, 'protected', return_value={}), \
             patch.object(release, 'database_identity', return_value=[1, 2]), \
             patch.object(release, 'file_metadata', return_value=metadata), \
             patch.object(release, 'network_policy', return_value=expected):
            release.verify_state(state, True)
        with patch.object(release, 'protected', return_value={}), \
             patch.object(release, 'database_identity', return_value=[1, 2]), \
             patch.object(release, 'file_metadata', return_value=metadata), \
             patch.object(release, 'network_policy', return_value={**expected,
                 'IPAddressAllow': expected['IPAddressAllow'] + ['fd00:ec2::254/128']}):
            with self.assertRaises(ValueError):
                release.verify_state(state, True)

    def test_lock_is_pinned_to_official_registry_with_integrity(self):
        package = {'dependencies': {'@aws-sdk/client-sesv2': '3.1179.0'}}
        lock = {'lockfileVersion': 3, 'packages': {
            '': package,
            'node_modules/@aws-sdk/client-sesv2': {'version': '3.1179.0',
                'resolved': 'https://registry.npmjs.org/@aws-sdk/client-sesv2/-/client-sesv2-3.1179.0.tgz',
                'integrity': 'sha512-' + 'A' * 86 + '=='}}}
        content = {'server/package.json': json.dumps(package).encode(), 'server/package-lock.json': json.dumps(lock).encode()}
        release.validate_lock(content)
        for change in [{'resolved': 'https://attacker.example/payload.tgz'}, {'link': True}, {'integrity': ''}, {'version': '3.1.0'}]:
            bad = json.loads(json.dumps(lock))
            bad['packages']['node_modules/@aws-sdk/client-sesv2'].update(change)
            content['server/package-lock.json'] = json.dumps(bad).encode()
            with self.assertRaises(ValueError):
                release.validate_lock(content)

    def test_pending_count_is_metadata_bound_and_missing_or_unreadable_db_is_unknown(self):
        database = self.root / 'synthetic.db'
        with patch.object(release, 'DATABASE', database):
            with self.assertRaises(sqlite3.OperationalError):
                release.pending_verification_count()
            database.write_bytes(b'not a sqlite database')
            with self.assertRaises(sqlite3.DatabaseError):
                release.pending_verification_count()
            database.unlink()
            with sqlite3.connect(database) as db:
                db.execute('CREATE TABLE users(id TEXT, email TEXT)')
            self.assertEqual(release.pending_verification_count(), 0)
            with sqlite3.connect(database) as db:
                db.execute('ALTER TABLE users ADD COLUMN email_verification_required INTEGER DEFAULT 0')
            self.assertEqual(release.pending_verification_count(), 0)
            with sqlite3.connect(database) as db:
                db.execute("INSERT INTO users VALUES('synthetic','synthetic@example.com',1)")
            with self.assertRaises(ValueError):
                release.pending_verification_count()
            with sqlite3.connect(database) as db:
                db.execute('ALTER TABLE users ADD COLUMN email_verified_at TEXT')
            self.assertEqual(release.pending_verification_count(), 1)
            with sqlite3.connect(database) as db:
                db.execute("UPDATE users SET email_verified_at='2026-01-01'")
            self.assertEqual(release.pending_verification_count(), 0)

    def test_stop_is_proven_before_aggregate_and_rechecked_before_reactivation(self):
        events = []
        def command(args):
            self.assertEqual(args, ['/usr/bin/systemctl', 'stop', 'emberstage'])
            events.append('stop')
        with patch.object(release, 'command', side_effect=command), \
             patch.object(release, 'rollback_service_stopped', side_effect=lambda: events.append('inactive')), \
             patch.object(release, 'pending_verification_count', side_effect=lambda: events.append('aggregate') or 0):
            self.assertTrue(release.rollback_safe_to_reactivate())
        self.assertEqual(events, ['stop', 'inactive', 'aggregate', 'inactive'])

    def test_actual_stop_proof_rejects_active_pid_or_populated_control_group(self):
        cgroup = self.root / 'cgroup'
        cgroup.mkdir()
        (cgroup / 'cgroup.controllers').write_bytes(b'cpu memory')
        group = cgroup / 'system.slice' / 'emberstage.service'
        group.mkdir(parents=True)
        (group / 'cgroup.procs').write_bytes(b'')
        (group / 'cgroup.threads').write_bytes(b'')
        (group / 'cgroup.events').write_bytes(b'populated 0\nfrozen 0\n')
        stopped = b'ActiveState=inactive\nSubState=dead\nMainPID=0\nControlPID=0\nControlGroup=\n'
        original_safe = release.safe
        def synthetic_safe(path):
            text = str(path)
            if text.startswith('/sys/fs/cgroup'):
                path = cgroup / text.removeprefix('/sys/fs/cgroup').lstrip('/')
            return original_safe(path)
        with patch.object(release, 'safe', side_effect=synthetic_safe):
            with patch.object(release, 'command', return_value=stopped):
                release.rollback_service_stopped()
            for output in [stopped.replace(b'ActiveState=inactive', b'ActiveState=active'),
                           stopped.replace(b'MainPID=0', b'MainPID=123'),
                           stopped.replace(b'ControlPID=0', b'ControlPID=123')]:
                with patch.object(release, 'command', return_value=output), self.assertRaises(ValueError):
                    release.rollback_service_stopped()
            (group / 'cgroup.procs').write_bytes(b'123\n')
            with patch.object(release, 'command', return_value=stopped), self.assertRaises(ValueError):
                release.rollback_service_stopped()
            (group / 'cgroup.procs').write_bytes(b'')
            (group / 'cgroup.events').write_bytes(b'populated 1\nfrozen 0\n')
            with patch.object(release, 'command', return_value=stopped), self.assertRaises(ValueError):
                release.rollback_service_stopped()

    def test_pending_or_unknown_account_state_blocks_old_restart_and_retains_database(self):
        database = self.root / 'synthetic.db'
        with sqlite3.connect(database) as db:
            db.execute('CREATE TABLE users(id TEXT, email_verification_required INTEGER, email_verified_at TEXT)')
            db.execute("INSERT INTO users VALUES('synthetic-pending',1,NULL)")
        before = database.read_bytes()
        inode = database.stat().st_ino
        state = {'old_release': release.OLD, 'new_release': 'a' * 64, 'payload_sha256': 'b' * 64}
        stopped = []
        def command(args):
            self.assertEqual(args, ['/usr/bin/systemctl', 'stop', 'emberstage'])
            stopped.append(True)
        with patch.object(release, 'DATABASE', database), \
             patch.object(release, 'command', side_effect=command), \
             patch.object(release, 'rollback_service_stopped'), \
             patch.object(release, 'record') as record, \
             patch.object(release, 'atomic_file', side_effect=AssertionError('config mutation forbidden')), \
             patch.object(release, 'replace_current', side_effect=AssertionError('old code forbidden')):
            self.assertFalse(release.rollback(self.root / 'journal.json', state))
            self.assertEqual(record.call_args.args[2], 'rollback_blocked_pending_or_unknown_no_old_code_restart')
        self.assertEqual(stopped, [True])
        self.assertEqual(database.read_bytes(), before)
        self.assertEqual(database.stat().st_ino, inode)
        with patch.object(release, 'command', side_effect=command), \
             patch.object(release, 'rollback_service_stopped'), \
             patch.object(release, 'pending_verification_count', side_effect=sqlite3.DatabaseError('synthetic unreadable')):
            self.assertFalse(release.rollback_safe_to_reactivate())
        self.assertEqual(stopped, [True, True])

    def test_health_signal_is_rethrown_never_prepared(self):
        output = io.StringIO()
        with patch.object(release, 'fetch', side_effect=RuntimeError('SIGNAL_CONTAINMENT')), redirect_stdout(output):
            with self.assertRaisesRegex(RuntimeError, '^SIGNAL_CONTAINMENT$'):
                release.health({}, True, {}, {})
        self.assertNotIn('PREPARED', output.getvalue())
        with patch.object(release, 'command'), \
             patch.object(release, 'rollback_service_stopped', side_effect=RuntimeError('SIGNAL_CONTAINMENT')), \
             patch.object(release, 'pending_verification_count', side_effect=AssertionError('must not sample before stop proof')):
            self.assertFalse(release.rollback_safe_to_reactivate())

    def test_partial_armed_cli_rollback_accepts_old_or_new_current_and_rejects_terminals(self):
        old, payload = source_fixture()
        payload_bytes = json.dumps(payload).encode()
        payload_hash = release.digest(payload_bytes)
        archive = release.bundle_bytes(release.apply_payload(old, payload))
        new = release.digest(archive)
        work = self.root / ('email-release-' + payload_hash)
        work.mkdir()
        (work / 'payload.json').write_bytes(payload_bytes)
        (work / 'release.tar').write_bytes(archive)
        state = {'old_release': release.OLD, 'new_release': new, 'payload_sha256': payload_hash}
        current = self.root / 'current'
        def checked_rollback(journal, current_state):
            self.assertIn(os.readlink(current), ['releases/' + release.OLD, 'releases/' + new])
            return True
        with patch.object(release, 'ROOT', self.root), patch.object(release, 'RETENTION', self.root), \
             patch.object(release, 'file_metadata', return_value={'uid': 0, 'mode': 0o600}), \
             patch.object(release, 'load_old', return_value=old), \
             patch.object(release, 'verify_state', side_effect=AssertionError('partial transaction is not fully new')), \
             patch.object(release, 'rollback', side_effect=checked_rollback) as rollback:
            for phase in release.ARMED_PHASES:
                for target in [release.OLD, new]:
                    if os.path.lexists(current):
                        current.unlink()
                    current.symlink_to('releases/' + target)
                    state['phase'] = phase
                    (work / 'journal.json').write_text(json.dumps(state))
                    self.assertEqual(release.finish('--rollback', payload_hash, new), 0)
            admitted = rollback.call_count
            for phase in release.TERMINAL_PHASES:
                state['phase'] = phase
                (work / 'journal.json').write_text(json.dumps(state))
                with self.assertRaises(ValueError):
                    release.finish('--rollback', payload_hash, new)
            self.assertEqual(rollback.call_count, admitted)

    def test_any_armed_journal_blocks_other_payload_and_malformed_or_linked_journal_fails(self):
        work = self.root / ('email-release-' + 'a' * 64)
        work.mkdir(mode=0o700)
        journal = work / 'journal.json'
        state = {'old_release': release.OLD, 'new_release': 'b' * 64, 'payload_sha256': 'a' * 64}
        metadata = {'uid': 0, 'gid': 0, 'mode': 0o600, 'mtime_ns': 0, 'sha256': 'c' * 64}
        state.update({'protected': {}, 'database_identity': [1, 2], 'old_env_metadata': metadata,
                      'new_env_metadata': metadata, 'dropin_metadata': metadata, 'old_auth': {},
                      'old_billing': {}, 'old_network_policy': {}, 'old_manifest': {}, 'new_manifest': {},
                      'schema_before': {}, 'transaction_paths': []})
        # Pure synthetic ownership projection; production still requires real root ownership.
        real_stat = Path.stat
        def root_stat(path, *args, **kwargs):
            values = list(real_stat(path, *args, **kwargs))
            values[4] = 0
            return os.stat_result(values)
        with patch.object(Path, 'stat', root_stat):
            for phase in release.ARMED_PHASES:
                state['phase'] = phase
                journal.write_text(json.dumps(state))
                journal.chmod(0o600)
                with self.assertRaises(ValueError):
                    release.no_armed_journals(self.root)
            state['phase'] = 'finalized_after_explicit_parent_ui_acceptance'
            journal.write_text(json.dumps(state))
            release.no_armed_journals(self.root)
            for body in ['{}', '{', json.dumps({**state, 'phase': 'unrecognized'})]:
                journal.write_text(body)
                with self.assertRaises((ValueError, json.JSONDecodeError)):
                    release.no_armed_journals(self.root)
            journal.unlink()
            journal.symlink_to(self.root / 'nonexistent')
            with self.assertRaises(ValueError):
                release.no_armed_journals(self.root)


if __name__ == '__main__':
    unittest.main()
