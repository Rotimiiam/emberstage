import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location(
    'release_sentry',
    Path(__file__).resolve().parent / 'release-sentry.py',
)
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class ReleaseSentryTests(unittest.TestCase):
    def test_valid_dsn(self):
        good = 'https://0123456789abcdef@o4512528699752448.ingest.de.sentry.io/4512528778264657'
        self.assertEqual(MOD.valid_dsn(good), good)
        for bad in [
            'http://abc@o4512528699752448.ingest.de.sentry.io/1',
            'https://abc@evil.example/1',
            'https://abc@o4512528699752448.ingest.de.sentry.io/1\nEXTRA=1',
        ]:
            with self.assertRaises(ValueError):
                MOD.valid_dsn(bad)

    def test_runtime_overlay_preserves_existing_and_rejects_duplicate_sentry(self):
        base = (
            b'NODE_ENV=production\n'
            b'APP_BASE_URL=https://account.emberstage.live\n'
            b'DATABASE_URL=/var/lib/emberstage/emberstage.db\n'
            b'AUTH_SECRET=0123456789abcdef0123456789abcdef\n'
            b'ENCRYPTION_SECRET=real-secret-value\n'
            b'SES_FROM_EMAIL=noreply@emberstage.live\n'
        )
        dsn = 'https://0123456789abcdef@o4512528699752448.ingest.de.sentry.io/12345'
        out = MOD.runtime_overlay(base, dsn).decode()
        self.assertIn('SES_FROM_EMAIL=noreply@emberstage.live\n', out)
        self.assertIn(f'SENTRY_DSN={dsn}\n', out)
        self.assertIn('SENTRY_ENVIRONMENT=production\n', out)
        self.assertIn('SENTRY_RELEASE=emberstage-server@1.0.0\n', out)
        with self.assertRaises(ValueError):
            MOD.runtime_overlay(out.encode(), dsn)

    def test_apply_payload_rejects_unallowed_paths_and_mismatched_hashes(self):
        old = {name: b'old-' + name.encode() for name in MOD.CHANGED_FILES}
        files = {name: {'before_sha256': MOD.digest(old[name]), 'content': 'new-' + name} for name in MOD.CHANGED_FILES}
        for name in MOD.NEW_FILES:
            files[name] = {'before_sha256': None, 'content': 'new-' + name}
        dsn = 'https://0123456789abcdef@o4512528699752448.ingest.de.sentry.io/12345'
        got_dsn, res = MOD.apply_payload(old, {'sentry_dsn': dsn, 'files': files})
        self.assertEqual(got_dsn, dsn)
        self.assertEqual(res['server/src/sentry-instrument.js'], b'new-server/src/sentry-instrument.js')

        bad = dict(files)
        bad['server/public/app.js'] = {'before_sha256': None, 'content': 'nope'}
        with self.assertRaises(ValueError):
            MOD.apply_payload(old, {'sentry_dsn': dsn, 'files': bad})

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
