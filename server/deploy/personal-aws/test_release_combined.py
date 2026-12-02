import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location(
    'release_combined',
    Path(__file__).resolve().parent / 'release-combined.py',
)
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)

DSN = 'https://0123456789abcdef@o4512528699752448.ingest.de.sentry.io/12345'


class ReleaseCombinedTests(unittest.TestCase):
    def test_valid_dsn(self):
        self.assertEqual(MOD.valid_dsn(DSN), DSN)
        for bad in ['http://abc@evil.example/1', 'https://abc@o4512528699752448.ingest.de.sentry.io/1\nX=1']:
            with self.assertRaises(ValueError):
                MOD.valid_dsn(bad)

    def test_runtime_overlay_is_identity_and_validates_live_config(self):
        base = b''.join([
            b'NODE_ENV=production\n',
            b'APP_BASE_URL=https://account.emberstage.live\n',
            b'DATABASE_URL=/var/lib/emberstage/emberstage.db\n',
            b'AUTH_SECRET=0123456789abcdef0123456789abcdef\n',
            b'ENCRYPTION_SECRET=real-secret-value\n',
            (f'SENTRY_DSN={DSN}\n').encode(),
        ])
        self.assertEqual(MOD.runtime_overlay(base, DSN), base)
        with self.assertRaises(ValueError):
            MOD.runtime_overlay(base.replace(b'SENTRY_DSN=', b'XENTRY_DSN='), DSN)

    def test_apply_payload_only_allows_intended_files(self):
        old = {}
        for name in MOD.CHANGED_FILES:
            old[name] = b'old-' + name.encode()
        for name, expected in MOD.FROZEN_DEPENDENCIES.items():
            old[name] = b'frozen'
        files = {name: {'before_sha256': MOD.digest(old[name]), 'content': 'new-' + name} for name in MOD.CHANGED_FILES}
        files['server/src/auth-plugin-routes.js'] = {'before_sha256': None, 'content': 'new module'}
        _, res = MOD.apply_payload(old, {'sentry_dsn': DSN, 'files': files})
        self.assertEqual(res['server/src/auth-plugin-routes.js'], b'new module')
        self.assertEqual(res['server/package.json'], b'frozen')
        bad = dict(files)
        bad['camera-rooms.js'] = {'before_sha256': None, 'content': 'nope'}
        with self.assertRaises(ValueError):
            MOD.apply_payload(old, {'sentry_dsn': DSN, 'files': bad})
        bad2 = dict(files)
        bad2['server/src/auth-plugin-routes.js'] = {'before_sha256': 'wrong', 'content': 'x'}
        with self.assertRaises(ValueError):
            MOD.apply_payload(old, {'sentry_dsn': DSN, 'files': bad2})

    def test_validate_lock_enforces_live_dependency_pins(self):
        root = Path(__file__).resolve().parents[3]
        content = {name: (root / name).read_bytes() for name in MOD.FROZEN_DEPENDENCIES}
        MOD.validate_lock(content)
        stale = dict(MOD.FROZEN_DEPENDENCIES)
        stale['server/package.json'] = b'stale-pre-sentry-package'
        with self.assertRaises(ValueError):
            MOD.validate_lock(stale)

    def test_failure_phase_classification(self):
        self.assertEqual(MOD.failure_phase(False, False), 'failed_before_live_mutation_artifacts_retained')
        self.assertEqual(MOD.failure_phase(True, True), 'rolled_back_old_code_env_live_db_retained')
        self.assertEqual(MOD.failure_phase(True, False), 'rollback_incomplete_reconcile_required')
        self.assertIn('rollback_incomplete_reconcile_required', MOD.ARMED_PHASES)

    def test_manifest_requires_explicit_entry_count(self):
        lines = ''.join(f'{"a" * 64}  f{i}\n' for i in range(40)).encode()
        self.assertEqual(len(MOD.manifest(lines, 40)), 40)
        with self.assertRaises(ValueError):
            MOD.manifest(lines, 41)
        self.assertEqual(len(MOD.manifest(lines + b'bb' + b'a' * 62 + b'  f40\n', 41)), 41)

    def test_replace_current_is_atomic_and_reversible(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            releases = root / 'releases'
            old = releases / ('a' * 64)
            new = releases / ('b' * 64)
            old.mkdir(parents=True)
            new.mkdir()
            current = root / 'current'
            current.symlink_to('releases/' + 'a' * 64)
            MOD.replace_current(root, 'b' * 64, '.current.test', 'a' * 64)
            self.assertEqual(os.readlink(current), 'releases/' + 'b' * 64)
            MOD.replace_current(root, 'a' * 64, '.current.rb', 'b' * 64)
            self.assertEqual(os.readlink(current), 'releases/' + 'a' * 64)

    def test_active_journals_blocks_replay(self):
        with tempfile.TemporaryDirectory() as tmp:
            tx = Path(tmp).resolve() / 'payload'
            tx.mkdir()
            (tx / 'journal.json').write_text(json.dumps({'phase': 'prepared_cutover_verify_required_rollback_armed'}))
            self.assertEqual(len(MOD.active_journals(Path(tmp).resolve())), 1)
            (tx / 'journal.json').write_text(json.dumps({'phase': 'finalized_after_explicit_parent_verify'}))
            self.assertEqual(MOD.active_journals(Path(tmp).resolve()), [])

    def test_db_check_readonly(self):
        with tempfile.TemporaryDirectory() as tmp:
            db = Path(tmp).resolve() / 'test.db'
            import sqlite3
            c = sqlite3.connect(db)
            c.execute('CREATE TABLE users (id TEXT PRIMARY KEY)')
            c.execute('CREATE TABLE devices (id TEXT PRIMARY KEY)')
            c.execute("INSERT INTO users VALUES ('u1')")
            c.commit()
            c.close()
            info = MOD.db_check(db)
            self.assertEqual(info['users'], 1)
            self.assertEqual(info['devices'], 0)


if __name__ == '__main__':
    unittest.main()
