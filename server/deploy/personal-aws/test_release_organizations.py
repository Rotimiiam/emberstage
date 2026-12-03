"""Synthetic local files/fakes only. No AWS, SSH, browser, systemd or host calls."""
import copy
from contextlib import redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('organizations', HERE / 'release-organizations.py')
c = importlib.util.module_from_spec(spec); spec.loader.exec_module(c)


class ControllerTests(unittest.TestCase):
    def setUp(self):
        output = redirect_stdout(io.StringIO()); output.__enter__(); self.addCleanup(output.__exit__, None, None, None)
        self.tmp = tempfile.TemporaryDirectory(dir=HERE)
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name).resolve(); self.root = self.path / 'root'; self.root.mkdir()
        (self.root / 'releases').mkdir(); self.retention = self.path / 'retained'
        self.old = {p: ('old:' + p).encode() for p in c.BEFORE}
        self.old.update({'server/package.json': b'package', 'server/package-lock.json': b'lock'})
        for n in range(62 - len(self.old)):
            self.old['server/unchanged-' + str(n)] = ('unchanged-' + str(n)).encode()
        self.target = {p: ('new:' + p).encode() for p in c.TARGET}
        self.value = {'files': {p: {'before_sha256': c.digest(self.old[p]) if p in self.old else None,
                                    'content': v.decode()} for p, v in self.target.items()}}
        self.raw = c.encoded(self.value); self.sha = c.digest(self.raw)
        self.payload = self.path / 'payload.json'; self.payload.write_bytes(self.raw)
        self.binding = {'instance': c.INSTANCE, 'account': c.ACCOUNT, 'ip': c.IP, 'origin': c.ORIGIN}
        self.protection = {'env': {'sha256': 'original'}, 'unit': 'original',
                           'required_timers': {unit: {'ActiveState': 'active', 'UnitFileState': 'enabled'}
                                               for unit in c.REQUIRED_TIMERS}}
        self.events = []; self.stopped = False; self.live = 'before'
        self.activity = {name: 0 for name in ['stream_sessions','streaming_sessions','stream_workers','stream_session_destinations']}
        self.migration = {'before': {'tables': {'all': {'columns': ['original'], 'count': 2, 'digest': 'x'}}, 'schema': []},
                          'after': {'tables': {'all': {'columns': ['original', 'additive'], 'count': 2, 'digest': 'y'}}, 'schema': []},
                          'projection': {'all': {'columns': ['original'], 'count': 2, 'digest': 'x'}}, 'idempotent': True}
        self.patches = []
        def mock(name, value):
            p = patch.object(c, name, value); self.patches.append(p); p.start(); self.addCleanup(p.stop)
        mock('ROOT', self.root); mock('RETENTION', self.retention); mock('PAYLOAD', self.sha)
        mock('FOREIGN_ROOTS', [self.path / 'foreign-transactions'])
        mock('BEFORE', {p: c.digest(self.old[p]) for p in c.BEFORE})
        mock('TARGET', {p: c.digest(v) for p, v in self.target.items()})
        mock('DEPENDENCIES', {p: c.digest(self.old[p]) for p in c.DEPENDENCIES})
        mock('BASE_MANIFEST', c.digest(c.sums(self.old)))
        mock('trusted', lambda p, private=False: c.safe(p))
        mock('parent', lambda p: c.safe(p))
        mock('preflight', lambda: dict(self.binding))
        mock('tools_binding', lambda: {'controller': 'synthetic-controller', 'runner': 'synthetic-runner', 'node': 'synthetic-node'})
        mock('identity', lambda: c.DB_ID)
        mock('protected', lambda: copy.deepcopy(self.protection))
        mock('deps', lambda p: c.digest((p / 'server/node_modules/frozen.js').read_bytes()))
        mock('run', lambda *a, **k: self.fail('HOST COMMAND ATTEMPTED'))
        mock('instance_binding', lambda: self.fail('IMDS ATTEMPTED'))
        mock('service_uid', lambda: (12345, 12345))
        mock('backup', self.backup)
        mock('clone', lambda tx, backup_path, label: backup_path)
        mock('runner', self.runner)
        mock('stop', self.stop); mock('start', self.start); mock('prove_stopped', self.prove_stopped)
        mock('health', self.health)
        signal_patch = patch.object(c.signal, 'signal', lambda *a: None); signal_patch.start(); self.addCleanup(signal_patch.stop)
        old_dir = self.root / 'releases' / c.BASE; old_dir.mkdir()
        for p, data in self.old.items():
            f = old_dir / p; f.parent.mkdir(parents=True, exist_ok=True); f.write_bytes(data)
        (old_dir / 'SHA256SUMS').write_bytes(c.sums(self.old))
        (old_dir / 'server/node_modules').mkdir()
        (old_dir / 'server/node_modules/frozen.js').write_bytes(b'copied frozen dependency')
        os.symlink('releases/' + c.BASE, self.root / 'current')

    def backup(self, path):
        self.events.append('backup'); c.write_new(path, b'host-local-synthetic-backup')

    def runner(self, mode, database, schema_path=None, request=None):
        self.events.append(mode)
        if mode == 'activity':
            return dict(self.activity)
        if mode == 'rehearse':
            return copy.deepcopy(self.migration)
        if mode == 'migrate':
            self.prove_stopped(); self.live = 'upgraded'; return copy.deepcopy(self.migration)
        if mode == 'verify':
            c.require(self.live == 'upgraded'); return copy.deepcopy(self.migration['after'])
        if mode == 'health':
            c.require(request['schema'] == self.migration['after']['schema'])
            return {'schema': copy.deepcopy(request['schema']), 'integrity_ok': True, 'foreign_keys_ok': True}
        if mode == 'compatibility':
            return copy.deepcopy(self.migration['after'])
        raise AssertionError(mode)

    def stop(self):
        self.events.append('stop'); self.stopped = True

    def prove_stopped(self):
        c.require(self.stopped)

    def start(self):
        self.prove_stopped(); self.events.append('start'); self.stopped = False

    def health(self, j, old=False):
        self.events.append('health'); c.require(not self.stopped and self.live in {'upgraded', 'legitimate_activity'})
        c.require(c.current() == (c.BASE if old else j['release']))

    def staged(self):
        c.stage(self.payload, self.sha)
        j = json.loads((self.retention / self.sha / 'journal.json').read_bytes())
        return self.sha, j['release'], j['receipt']

    def journal(self):
        return json.loads((self.retention / self.sha / 'journal.json').read_bytes())

    def activated(self):
        args = self.staged(); c.activate(*args); return args

    def test_stage_only_exact_overlay_frozen_dependencies_receipt(self):
        args = self.staged(); j = self.journal()
        self.assertEqual(j['phase'], 'staged'); self.assertEqual(c.current(), c.BASE)
        self.assertNotIn('stop', self.events); self.assertNotIn('migrate', self.events)
        new = c.release_tree(self.root / 'releases' / args[1], 63, j['manifest'])
        self.assertEqual({p for p in new if new[p] != self.old.get(p)}, set(c.TARGET))
        self.assertEqual(c.deps(self.root / 'releases' / args[1]), j['dependencies'])
        self.assertEqual((self.retention / self.sha).stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.retention / self.sha / 'stage.backup.db').stat().st_mode & 0o777, 0o600)

    def test_activation_separate_fresh_rehearsal_journal_armed_before_mutation(self):
        args = self.staged(); self.events.clear()
        original_stop = self.stop
        def armed_stop():
            self.assertEqual(self.journal()['phase'], 'activation_armed'); original_stop()
        with patch.object(c, 'stop', armed_stop):
            c.activate(*args)
        self.assertEqual(self.events, ['activity','activity','stop','activity','backup','rehearse','migrate','start','health'])
        self.assertEqual(self.journal()['phase'], 'awaiting_finalize')
        self.assertEqual(self.live, 'upgraded')

    def test_finalize_explicit_and_consumed(self):
        args = self.activated(); c.finalize(*args)
        self.assertEqual(self.journal()['phase'], 'finalized')
        for operation in [c.activate, c.finalize, c.rollback]:
            with self.assertRaises(ValueError): operation(*args)

    def test_finalize_does_not_stop_for_legitimate_online_data_activity(self):
        args = self.activated(); self.live = 'legitimate_activity'; self.events.clear()
        c.finalize(*args)
        self.assertEqual(self.journal()['phase'], 'finalized'); self.assertFalse(self.stopped)
        self.assertNotIn('stop', self.events); self.assertNotIn('verify', self.events)

    def test_stage_replay_and_active_journal_fence(self):
        self.staged()
        with self.assertRaises(ValueError): c.stage(self.payload, self.sha)

    def test_activation_replay(self):
        args = self.activated()
        with self.assertRaises(ValueError): c.activate(*args)

    def test_active_sessions_workers_or_destinations_refuse_activation_without_stopping(self):
        args = self.staged()
        for name in self.activity:
            self.activity[name] = 1
            with self.assertRaises(ValueError): c.activate(*args)
            self.assertNotIn('stop', self.events); self.assertNotIn('start', self.events)
            self.assertNotIn('migrate', self.events); self.assertFalse(self.stopped)
            self.assertEqual(c.current(), c.BASE)
            self.assertEqual(self.journal()['activation_activity_initial'][name], 1)
            self.assertEqual(self.journal()['phase'], 'activation_refused_active_streams')
            self.activity[name] = 0

    def test_pre_stop_stream_refusal_can_retry_only_after_fresh_zero_counts(self):
        args = self.staged(); self.activity['stream_sessions'] = 1
        with self.assertRaises(ValueError): c.activate(*args)
        self.assertEqual(self.journal()['phase'], 'activation_refused_active_streams')
        self.assertFalse(self.stopped); self.assertEqual(c.current(), c.BASE)
        self.assertNotIn('stop', self.events); self.assertNotIn('migrate', self.events)
        with self.assertRaises(ValueError): c.activate(*args)  # Still active: still no stop.
        self.assertNotIn('stop', self.events); self.assertFalse(self.stopped)
        self.activity['stream_sessions'] = 0; c.activate(*args)
        self.assertEqual(self.journal()['phase'], 'awaiting_finalize')
        self.assertEqual(self.journal()['activation_activity_initial']['stream_sessions'], 0)
        self.assertEqual(self.journal()['activation_activity_immediate']['stream_sessions'], 0)
        self.assertEqual(c.current(), args[1]); self.assertEqual(self.events.count('start'), 1)
        with self.assertRaises(ValueError): c.activate(*args)  # Mutation cannot be replayed.

    def test_pre_stop_refusal_retry_revalidates_exact_receipt_and_protected_state(self):
        args = self.staged(); self.activity['stream_workers'] = 1
        with self.assertRaises(ValueError): c.activate(*args)
        self.activity['stream_workers'] = 0
        with self.assertRaises(ValueError): c.activate(args[0], args[1], 'f' * 64)
        self.protection['env']['sha256'] = 'changed'
        with self.assertRaises(ValueError): c.activate(*args)
        self.assertFalse(self.stopped); self.assertNotIn('stop', self.events)

    def test_stream_activity_rechecked_immediately_before_stop_and_new_activity_refused(self):
        args = self.staged(); original = self.runner; calls = 0
        def activity_started(mode, *a, **k):
            nonlocal calls
            if mode == 'activity':
                calls += 1
                if calls == 2: self.activity['stream_workers'] = 1
            return original(mode, *a, **k)
        with patch.object(c, 'runner', activity_started), self.assertRaises(ValueError): c.activate(*args)
        self.assertEqual(calls, 2); self.assertNotIn('stop', self.events)
        self.assertEqual(self.journal()['activation_activity_initial']['stream_workers'], 0)
        self.assertEqual(self.journal()['activation_activity_immediate']['stream_workers'], 1)
        self.assertFalse(self.stopped); self.assertEqual(c.current(), c.BASE)

    def test_unavailable_or_malformed_activity_proof_never_stops_service(self):
        args = self.staged(); original = self.runner
        def bad_activity(mode, *a, **k):
            if mode == 'activity': return {'stream_sessions': 0}
            return original(mode, *a, **k)
        with patch.object(c, 'runner', bad_activity), self.assertRaises(ValueError): c.activate(*args)
        self.assertNotIn('stop', self.events); self.assertFalse(self.stopped)

    def test_stream_activity_racing_last_pre_stop_snapshot_blocks_migration_and_restart(self):
        args = self.staged(); original = self.runner; calls = 0
        def raced_activity(mode, *a, **k):
            nonlocal calls
            if mode == 'activity':
                calls += 1
                if calls == 3: self.activity['stream_sessions'] = 1
            return original(mode, *a, **k)
        with patch.object(c, 'runner', raced_activity), self.assertRaises(ValueError): c.activate(*args)
        self.assertTrue(self.stopped); self.assertNotIn('migrate', self.events); self.assertNotIn('start', self.events)
        self.assertEqual(self.journal()['activation_activity_stopped']['stream_sessions'], 1)
        self.assertEqual(self.journal()['phase'], 'reconcile_required')

    def test_wrong_base(self):
        (self.root / 'current').unlink(); os.symlink('releases/' + 'a' * 64, self.root / 'current')
        with self.assertRaises((ValueError, FileNotFoundError)): c.stage(self.payload, self.sha)
        self.assertFalse(self.retention.exists())

    def test_wrong_manifest(self):
        p = self.root / 'releases' / c.BASE / 'SHA256SUMS'; p.write_bytes(p.read_bytes() + b'\n')
        with self.assertRaises(ValueError): c.stage(self.payload, self.sha)

    def test_before_path_hash(self):
        (self.root / 'releases' / c.BASE / 'server/src/auth-migration.js').write_bytes(b'drift')
        with self.assertRaises(ValueError): c.stage(self.payload, self.sha)

    def test_new_file_must_be_absent_even_unmanifested(self):
        (self.root / 'releases' / c.BASE / c.NEW).write_bytes(b'exists')
        with self.assertRaises(ValueError): c.stage(self.payload, self.sha)

    def test_payload_tamper(self):
        self.payload.write_bytes(self.raw + b' ')
        with self.assertRaises(ValueError): c.stage(self.payload, self.sha)

    def test_overlay_rejects_missing_extra_traversal_new_before_and_wrong_target(self):
        for mutate in [lambda v: v['files'].pop('server/src/auth-migration.js'),
                       lambda v: v['files'].update({'server/.env': {'content': 'x'}}),
                       lambda v: v['files'].update({'../escape': {'content': 'x'}}),
                       lambda v: v['files'][c.NEW].update(before_sha256='a'*64),
                       lambda v: v['files'][c.NEW].update(content='not pinned')]:
            v = copy.deepcopy(self.value); mutate(v); raw = c.encoded(v); sha = c.digest(raw)
            with patch.object(c, 'PAYLOAD', sha), self.assertRaises(ValueError): c.payload_overlay(self.old, raw, sha)

    def test_duplicate_json_keys_denied(self):
        raw = b'{"files":{},"files":{}}'; sha = c.digest(raw)
        with patch.object(c, 'PAYLOAD', sha), self.assertRaises(ValueError): c.payload_overlay(self.old, raw, sha)

    def test_dependencies_drift_before_stage(self):
        (self.root / 'releases' / c.BASE / 'server/package.json').write_bytes(b'npm change')
        with self.assertRaises(ValueError): c.stage(self.payload, self.sha)

    def test_env_drift_between_stage_activation(self):
        args = self.staged(); self.protection['env']['sha256'] = 'changed'
        with self.assertRaises(ValueError): c.activate(*args)
        self.assertNotIn('stop', self.events)

    def test_dependency_tree_drift_after_stage(self):
        args = self.staged()
        (self.root / 'releases' / args[1] / 'server/node_modules/frozen.js').write_bytes(b'changed')
        with self.assertRaises(ValueError): c.activate(*args)

    def test_receipt_tamper_and_wrong_binding(self):
        args = self.staged()
        with self.assertRaises(ValueError): c.activate(args[0], args[1], 'f' * 64)
        with patch.object(c, 'tools_binding', lambda: {'controller': 'changed'}), self.assertRaises(ValueError): c.activate(*args)
        with patch.object(c, 'preflight', lambda: {'instance': 'wrong'}), self.assertRaises(ValueError): c.activate(*args)

    def test_stage_backup_tamper(self):
        args = self.staged(); (self.retention / self.sha / 'stage.backup.db').write_bytes(b'tampered')
        with self.assertRaises(ValueError): c.activate(*args)

    def test_second_active_journal_fence(self):
        args = self.staged(); other = self.retention / ('f' * 64); other.mkdir(mode=0o700)
        c.write_new(other / 'journal.json', c.encoded({'phase': 'activation_armed'}))
        with self.assertRaises(ValueError): c.activate(*args)

    def test_foreign_dormant_journal_fence_and_known_finalized_acceptance(self):
        foreign = c.FOREIGN_ROOTS[0]; foreign.mkdir()
        transaction = foreign / 'synthetic-prior'; transaction.mkdir()
        path = transaction / 'journal.json'
        path.write_bytes(c.encoded({'phase': 'migration_started'}))
        with self.assertRaises(ValueError): c.stage(self.payload, self.sha)
        path.write_bytes(c.encoded({'phase': 'finalized_after_explicit_parent_verify'}))
        self.staged()

    def test_terminal_foreign_journal_prunes_service_owned_rehearsal_only_after_verification(self):
        foreign = c.FOREIGN_ROOTS[0]; foreign.mkdir()
        transaction = foreign / 'synthetic-prior'; transaction.mkdir()
        path = transaction / 'journal.json'
        guest = transaction / 'guest' / 'data'; guest.mkdir(parents=True)
        original = c.trusted
        def reject_guest(p, private=False):
            if transaction / 'guest' in [Path(p), *Path(p).parents]:
                raise ValueError('SERVICE_OWNED_REHEARSAL')
            return original(p, private)
        with patch.object(c, 'trusted', reject_guest):
            path.write_bytes(c.encoded({'phase': 'migration_started'}))
            with self.assertRaises(ValueError): c.active_journals()
            path.write_bytes(c.encoded({'phase': 'finalized_after_explicit_parent_verification'}))
            self.assertEqual(c.active_journals(), [])
            path.write_text('{invalid')
            with self.assertRaises(ValueError): c.active_journals()

    def test_sigterm_during_migration_is_stopped_ambiguous_and_never_restarted(self):
        args = self.staged()
        original = self.runner
        def interrupted(mode, *a, **k):
            if mode == 'migrate':
                self.live = 'upgraded'; raise SystemExit(143)
            return original(mode, *a, **k)
        with patch.object(c, 'runner', interrupted), self.assertRaises(SystemExit): c.activate(*args)
        self.assertTrue(self.stopped); self.assertEqual(c.current(), c.BASE)
        self.assertEqual(self.journal()['phase'], 'reconcile_required')
        self.assertNotIn('start', self.events)

    def test_cgroup_stop_failure_never_migrates_or_switches(self):
        args = self.staged()
        with patch.object(c, 'stop', lambda: c.require(False)), self.assertRaises(ValueError): c.activate(*args)
        self.assertEqual(self.journal()['contained_stopped'], False)
        self.assertNotIn('migrate', self.events); self.assertEqual(c.current(), c.BASE)

    def test_health_failure_contained_without_automatic_rollback(self):
        args = self.staged()
        with patch.object(c, 'health', lambda *a, **k: c.require(False)), self.assertRaises(ValueError): c.activate(*args)
        self.assertTrue(self.stopped); self.assertEqual(c.current(), args[1]); self.assertEqual(self.live, 'upgraded')
        self.assertEqual(self.events.count('start'), 1)

    def test_containment_journal_write_failure_cannot_prevent_stop_or_restart_service(self):
        args = self.staged(); original_write = c.journal_write
        writes = []
        def failed_reconcile_write(tx, journal):
            if journal['phase'] == 'reconcile_required':
                writes.append('first_reconcile_write_failed')
                self.assertTrue(self.stopped)
                self.assertEqual(self.events[-1], 'stop')
                raise OSError('SYNTHETIC_STORAGE_FAILURE')
            return original_write(tx, journal)
        with patch.object(c, 'journal_write', failed_reconcile_write), \
             patch.object(c, 'health', lambda *a, **k: c.require(False)), self.assertRaises(OSError):
            c.activate(*args)
        self.assertEqual(writes, ['first_reconcile_write_failed'])
        self.assertTrue(self.stopped)
        self.assertEqual(self.events.count('start'), 1)
        self.assertEqual(self.events.count('stop'), 2)
        self.assertEqual(self.journal()['phase'], 'code_switched')  # Prior durable armed evidence survives.

    def test_rollback_retains_database_and_schema(self):
        args = self.activated(); c.rollback(*args)
        self.assertEqual(c.current(), c.BASE); self.assertEqual(self.live, 'upgraded')
        self.assertEqual(self.journal()['phase'], 'rolled_back'); self.assertFalse(self.stopped)
        self.assertTrue((self.retention / self.sha / 'activation.backup.db').exists())
        self.assertTrue((self.retention / self.sha / 'rollback.backup.db').exists())

    def test_rollback_active_stream_refusal_never_stops_and_can_retry_after_broadcast_ends(self):
        args = self.activated(); self.events.clear(); self.activity['stream_sessions'] = 1
        for _ in range(2):
            with self.assertRaises(ValueError): c.rollback(*args)
            self.assertEqual(self.journal()['phase'], 'rollback_refused_active_streams')
            self.assertNotIn('stop', self.events); self.assertNotIn('start', self.events)
            self.assertEqual(c.current(), args[1]); self.assertFalse(self.stopped)
        self.activity['stream_sessions'] = 0; c.rollback(*args)
        self.assertEqual(self.journal()['phase'], 'rolled_back'); self.assertEqual(c.current(), c.BASE)
        self.assertEqual(self.live, 'upgraded'); self.assertFalse(self.stopped)

    def test_rollback_immediate_active_stream_recheck_refuses_without_stop(self):
        args = self.activated(); self.events.clear(); original = self.runner; calls = 0
        def started(mode, *a, **k):
            nonlocal calls
            if mode == 'activity':
                calls += 1
                if calls == 2: self.activity['stream_workers'] = 1
            return original(mode, *a, **k)
        with patch.object(c, 'runner', started), self.assertRaises(ValueError): c.rollback(*args)
        self.assertEqual(self.journal()['phase'], 'rollback_refused_active_streams')
        self.assertEqual(self.journal()['rollback_activity_initial']['stream_workers'], 0)
        self.assertEqual(self.journal()['rollback_activity_immediate']['stream_workers'], 1)
        self.assertNotIn('stop', self.events); self.assertFalse(self.stopped); self.assertEqual(c.current(), args[1])
        self.activity['stream_workers'] = 0; c.rollback(*args)
        self.assertEqual(self.journal()['phase'], 'rolled_back')

    def test_rollback_post_stop_active_stream_race_stays_stopped_without_code_switch(self):
        args = self.activated(); self.events.clear(); original = self.runner; calls = 0
        def raced(mode, *a, **k):
            nonlocal calls
            if mode == 'activity':
                calls += 1
                if calls == 3: self.activity['streaming_sessions'] = 1
            return original(mode, *a, **k)
        with patch.object(c, 'runner', raced), self.assertRaises(ValueError): c.rollback(*args)
        self.assertEqual(self.journal()['phase'], 'reconcile_required')
        self.assertEqual(self.journal()['rollback_activity_stopped']['streaming_sessions'], 1)
        self.assertTrue(self.stopped); self.assertEqual(c.current(), args[1]); self.assertNotIn('start', self.events)
        self.assertNotIn('verify', self.events)

    def test_rollback_uncertain_preservation_stays_stopped(self):
        args = self.activated(); self.live = 'changed-by-user'
        with self.assertRaises(ValueError): c.rollback(*args)
        self.assertTrue(self.stopped); self.assertEqual(c.current(), args[1])
        self.assertEqual(self.journal()['phase'], 'reconcile_required')

    def test_rollback_compatibility_failure_stays_stopped(self):
        args = self.activated(); original = self.runner
        def incompatible(mode, *a, **k):
            c.require(mode != 'compatibility'); return original(mode, *a, **k)
        with patch.object(c, 'runner', incompatible), self.assertRaises(ValueError): c.rollback(*args)
        self.assertTrue(self.stopped); self.assertEqual(c.current(), args[1])

    def test_safe_symlink_checks(self):
        p = self.path / 'link'; os.symlink(self.root, p)
        with self.assertRaises(ValueError): c.safe(p / 'child')
        with self.assertRaises(ValueError): c.relative('../escape')
        with self.assertRaises(ValueError): c.relative('/absolute')

    def test_cgroup_recursive_containment(self):
        cg = self.path / 'cgroup'; p = cg / 'service/child'; p.mkdir(parents=True)
        for directory in [p, p.parent]:
            (directory / 'cgroup.procs').write_text(''); (directory / 'cgroup.threads').write_text('')
        s = {'ControlGroup': '/service', 'MainPID': '0', 'ControlPID': '0'}
        with patch.object(c, 'CGROUP', cg):
            self.assertTrue(c.cgroup_empty(s)); (p / 'cgroup.procs').write_text('123')
            self.assertFalse(c.cgroup_empty(s))
            with self.assertRaises(ValueError): c.cgroup_empty({**s, 'ControlGroup': '/../escape'})

    def test_health_contract_false_two_factor_not_stale_refactor_true(self):
        valid = {'google': {'enabled': True}, 'facebook': {'enabled': True}, 'features': {'twoFactor': False}}
        c.auth_contract(valid)
        for bad in [{**valid, 'features': {'twoFactor': True}}, {**valid, 'twitch': {'enabled': True}},
                    {**valid, 'google': {'enabled': False}}, {**valid, 'facebook': {'enabled': False}}]:
            with self.assertRaises(ValueError): c.auth_contract(bad)

    def test_host_preflight_wrong_host_account_ip_and_db_identity(self):
        fresh_spec = importlib.util.spec_from_file_location('host_fakes', HERE / 'release-organizations.py')
        fresh = importlib.util.module_from_spec(fresh_spec); fresh_spec.loader.exec_module(fresh)
        for key in ['instance', 'account', 'ip']:
            wrong = {**self.binding, key: 'wrong'}
            with patch.object(fresh.os, 'geteuid', lambda: 0), patch.object(fresh, 'instance_binding', lambda: wrong), \
                 patch.object(fresh, 'run', lambda *a, **k: self.fail('HOST COMMAND ATTEMPTED')), \
                 self.assertRaises(ValueError): fresh.preflight()
        db = self.path / 'wrong-inode.db'; db.write_bytes(b'synthetic')
        with patch.object(fresh, 'DATABASE', db), self.assertRaises(ValueError): fresh.identity()

    def test_database_and_sidecars_require_service_owner_group_0600_and_single_link(self):
        fresh_spec = importlib.util.spec_from_file_location('identity_fakes', HERE / 'release-organizations.py')
        fresh = importlib.util.module_from_spec(fresh_spec); fresh_spec.loader.exec_module(fresh)
        db = self.path / 'identity.db'; db.write_bytes(b'synthetic'); db.chmod(0o600)
        sidecars = [Path(str(db) + suffix) for suffix in ('-wal', '-shm')]
        for path in sidecars:
            path.write_bytes(b'synthetic'); path.chmod(0o600)
        initial = db.stat(); original_stat = Path.stat
        with patch.object(fresh, 'DATABASE', db), patch.object(fresh, 'DB_ID', [initial.st_dev, initial.st_ino]), \
             patch.object(fresh, 'service_uid', lambda: (initial.st_uid, initial.st_gid)), \
             patch.object(fresh, 'run', lambda *a, **k: self.fail('HOST COMMAND ATTEMPTED')):
            self.assertEqual(fresh.identity(), [initial.st_dev, initial.st_ino])
            for target in [db, *sidecars]:
                for field, value in [('st_uid', initial.st_uid + 1), ('st_gid', initial.st_gid + 1),
                                     ('st_mode', 0o100640), ('st_mode', 0o100400),
                                     ('st_nlink', 2), ('st_mode', 0o040600)]:
                    def bad_stat(path, *args, **kwargs):
                        state = original_stat(path, *args, **kwargs)
                        if path == target:
                            values = {name: getattr(state, name) for name in
                                      ['st_dev','st_ino','st_mode','st_uid','st_gid','st_nlink']}
                            values[field] = value
                            return SimpleNamespace(**values)
                        return state
                    with self.subTest(path=target.name, field=field, value=value), \
                         patch.object(Path, 'stat', bad_stat), self.assertRaises(ValueError):
                        fresh.identity()
            for sidecar in sidecars:
                sidecar.unlink(); os.symlink(db, sidecar)
                with self.subTest(symlink=sidecar.name), self.assertRaises(ValueError): fresh.identity()
                sidecar.unlink(); sidecar.write_bytes(b'synthetic'); sidecar.chmod(0o600)

    def test_required_timer_states_are_read_only_active_enabled_and_exclude_nango(self):
        calls = []
        def query(args, **kwargs):
            calls.append(args)
            self.assertEqual(args[0:2], ['/usr/bin/systemctl', 'show'])
            self.assertIn(args[2], c.REQUIRED_TIMERS)
            self.assertEqual(set(args[3:]), {'--property=ActiveState', '--property=UnitFileState'})
            return b'UnitFileState=enabled\nActiveState=active\n'
        with patch.object(c, 'run', query):
            self.assertEqual(c.timer_states(), self.protection['required_timers'])
        self.assertEqual(len(calls), 2)
        self.assertNotIn('emberstage-nango-backup.timer', [args[2] for args in calls])
        for state in [b'ActiveState=inactive\nUnitFileState=enabled\n',
                      b'ActiveState=active\nUnitFileState=disabled\n',
                      b'ActiveState=active\nUnitFileState=enabled-runtime\n']:
            with patch.object(c, 'run', lambda *a, **k: state), self.assertRaises(ValueError): c.timer_states()

    def test_required_timer_drift_since_stage_blocks_activation(self):
        args = self.staged()
        self.protection['required_timers']['certbot.timer']['ActiveState'] = 'inactive'
        with self.assertRaises(ValueError): c.activate(*args)
        self.assertNotIn('stop', self.events)

    def test_service_identity_is_pinned_to_verified_uid_gid(self):
        fresh_spec = importlib.util.spec_from_file_location('service_fakes', HERE / 'release-organizations.py')
        fresh = importlib.util.module_from_spec(fresh_spec); fresh_spec.loader.exec_module(fresh)
        with patch.object(fresh, 'run', lambda *a, **k: b'emberstage\n'):
            for uid, gid in [(999,988),(998,988),(999,999),(0,988)]:
                with patch.object(fresh.pwd, 'getpwnam', lambda _: SimpleNamespace(pw_uid=uid,pw_gid=gid)):
                    if (uid,gid) == (999,988):
                        self.assertEqual(fresh.service_uid(), (999,988))
                    else:
                        with self.assertRaises(ValueError): fresh.service_uid()

    def test_every_sqlite_runner_mode_launches_as_verified_service_uid_gid_not_root(self):
        fresh_spec = importlib.util.spec_from_file_location('launcher_fakes', HERE / 'release-organizations.py')
        fresh = importlib.util.module_from_spec(fresh_spec); fresh_spec.loader.exec_module(fresh)
        calls = []
        def fake_launch(args, data=None, **kwargs):
            calls.append(args)
            self.assertIn('--net', args); self.assertIn('--pid', args)
            self.assertIn('--propagation=private', args); self.assertIn('--mount-proc', args)
            self.assertIn('--reuid=999', args); self.assertIn('--regid=988', args)
            self.assertIn('--clear-groups', args); self.assertIn('--no-new-privs', args)
            request = json.loads(data)
            self.assertEqual((request['uid'], request['gid']), (999,988))
            self.assertTrue(request['host']); self.assertEqual(request['host_netns'], 111)
            self.assertEqual(request['host_mntns'], 111); self.assertEqual(request['host_pidns'], 111)
            return b'{}'
        with patch.object(fresh, 'service_uid', lambda: (999,988)), patch.object(fresh, 'run', fake_launch), \
             patch.object(fresh.os, 'stat', lambda *a, **k: SimpleNamespace(st_ino=111)):
            for mode in ['backup','activity','inspect','verify','rehearse','migrate','compatibility','health']:
                self.assertEqual(fresh.runner(mode, Path('/synthetic/live.db')), {})
        self.assertEqual(len(calls), 8)

    def test_real_health_function_exact_assets_schema_dependencies_and_unauthorized_org_route(self):
        fresh_spec = importlib.util.spec_from_file_location('health_fakes', HERE / 'release-organizations.py')
        fresh = importlib.util.module_from_spec(fresh_spec); fresh_spec.loader.exec_module(fresh)
        content = {'server/public/app.html': b'synthetic-html', 'server/public/app.css': b'synthetic-css',
                   'server/public/app.js': b'synthetic-js', 'server/public/sentry-browser.js': b'Sentry' + b'x' * 11000}
        state = {'ActiveState': 'active', 'SubState': 'running', 'MainPID': '123', 'ControlPID': '0',
                 'ControlGroup': '/synthetic', 'NRestarts': '0'}
        config = {'google': {'enabled': True}, 'facebook': {'enabled': True}, 'features': {'twoFactor': False}}
        routes = {'/app': (200, {'content-security-policy': fresh.SENTRY}, content['server/public/app.html']),
                  '/app/app.css': (200, {}, content['server/public/app.css']),
                  '/app/app.js': (200, {}, content['server/public/app.js']),
                  '/app/sentry-browser.js': (200, {}, content['server/public/sentry-browser.js']),
                  '/api/auth/config': (200, {}, c.encoded(config)), '/api/auth/me': (401, {}, b''),
                  '/api/workspaces/org-release-proof/invitations': (401, {}, b'')}
        j = {'release': 'a' * 64, 'manifest': 'b' * 64, 'migration': self.migration,
             'db_identity': c.DB_ID, 'protected': self.protection, 'dependencies': 'frozen'}
        def online_schema_only(mode, database, schema_path=None, request=None):
            self.assertEqual(mode, 'health')
            self.assertEqual(request, {'schema': self.migration['after']['schema']})
            return {'schema': request['schema'], 'integrity_ok': True, 'foreign_keys_ok': True}
        with patch.object(fresh, 'current', lambda: j['release']), patch.object(fresh, 'unit_state', lambda: state), \
             patch.object(fresh, 'release_tree', lambda *a: content), patch.object(fresh, 'fetch', lambda p: routes[p]), \
             patch.object(fresh, 'runner', online_schema_only), \
             patch.object(fresh, 'identity', lambda: c.DB_ID), patch.object(fresh, 'protected', lambda: self.protection), \
             patch.object(fresh, 'deps', lambda *a: 'frozen'), \
             patch.object(fresh, 'run', lambda *a, **k: self.fail('HOST COMMAND ATTEMPTED')):
            fresh.health(j)
            self.live = 'legitimate_activity'; j['phase'] = 'awaiting_finalize'
            with patch.object(c, 'load', lambda *a: (self.path, j)), patch.object(c, 'health', fresh.health):
                c.finalize(self.sha, j['release'], 'c' * 64)
            self.assertEqual(j['phase'], 'finalized'); self.assertFalse(self.stopped)
            for path, replacement in [('/app/app.js', (200, {}, b'tampered')),
                                      ('/api/workspaces/org-release-proof/invitations', (404, {}, b'')),
                                      ('/api/auth/config', (200, {}, c.encoded({**config, 'features': {'twoFactor': True}})))]:
                prior = routes[path]; routes[path] = replacement
                with self.assertRaises(ValueError): fresh.health(j)
                routes[path] = prior
            state['NRestarts'] = '1'
            with self.assertRaises(ValueError): fresh.health(j)

    def test_online_backup_consistent_host_local_and_never_restored(self):
        db = self.path / 'synthetic.db'; conn = sqlite3.connect(db)
        conn.execute('PRAGMA journal_mode=WAL'); conn.execute('CREATE TABLE sample(value TEXT)')
        conn.execute("INSERT INTO sample VALUES ('synthetic-private-value')"); conn.commit()
        dest = self.path / 'root-only.db'
        # Retrieve original function from a fresh import; deny all host entry points.
        fresh_spec = importlib.util.spec_from_file_location('local_backup', HERE / 'release-organizations.py')
        fresh = importlib.util.module_from_spec(fresh_spec); fresh_spec.loader.exec_module(fresh)
        owner = db.stat(); calls = []
        def local_service_runner(mode, source, schema_path=None, request=None):
            calls.append(mode); self.assertEqual(mode, 'backup'); self.assertEqual(source, db)
            # Local synthetic CLI only; the production namespace/UID launcher is
            # never called by this test. Production runner always drops to UID.
            result = subprocess.run([c.shutil.which('node'), str(HERE / 'organization-schema-runner.mjs'), mode, str(source)],
                                    input=c.encoded(request), capture_output=True,
                                    env={'PATH': '/usr/bin:/bin'}, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)
        def local_scratch(destination, uid, gid):
            self.assertEqual((uid, gid), (owner.st_uid, owner.st_gid))
            path = self.path / 'backup-scratch'; path.mkdir(mode=0o700); return path
        with patch.object(fresh, 'DATABASE', db), patch.object(fresh, 'identity', lambda: [1,2]), \
             patch.object(fresh, 'parent', lambda p: fresh.safe(p)), \
             patch.object(fresh, 'service_uid', lambda: (owner.st_uid, owner.st_gid)), \
             patch.object(fresh, 'backup_scratch', local_scratch), patch.object(fresh, 'runner', local_service_runner), \
             patch.object(fresh.os, 'chown', lambda path, uid, gid: self.assertEqual((path,uid,gid),(dest,0,0))), \
             patch.object(fresh, 'run', lambda *a, **k: self.fail('HOST COMMAND ATTEMPTED')):
            fresh.backup(dest)
        self.assertEqual(calls, ['backup'])
        conn.close()
        clone = sqlite3.connect(dest)
        self.assertEqual(clone.execute('SELECT COUNT(*) FROM sample').fetchone(), (1,)); clone.close()
        self.assertEqual(dest.stat().st_mode & 0o777, 0o600)


if __name__ == '__main__':
    unittest.main()
