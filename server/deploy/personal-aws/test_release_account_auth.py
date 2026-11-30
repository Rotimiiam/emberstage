"""Offline synthetic controller checks. No service/cloud/runtime env access."""
import contextlib
import copy
import difflib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).with_name('release-account-auth.py')
spec = importlib.util.spec_from_file_location('release_account_auth', SOURCE)
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)  # main is guarded; import performs no I/O


def synthetic_env():
    return (b'# retain this comment\r\nNODE_ENV=production\n'
        b'APP_BASE_URL=https://account.emberstage.live\n'
        + f'DATABASE_URL={c.DATABASE}\n'.encode()
        + b'ENCRYPTION_SECRET="synthetic-not-a-real-secret"\r\n'
        b'SES_REGION=us-east-1\nSES_FROM_EMAIL=noreply@emberstage.live\n'
        b'NANGO_SECRET_KEY=synthetic-retained\r\nAUTH_TWITCH_CLIENT_ID=\n'
        b'AUTH_TWITCH_CLIENT_SECRET=""\nOTHER=x\n')


def synthetic_credentials():
    return {'AUTH_GOOGLE_CLIENT_ID': c.CLIENT_IDS['google'],
        'AUTH_GOOGLE_CLIENT_SECRET': 'GOCSPX-' + 'x' * 20,
        'AUTH_FACEBOOK_CLIENT_ID': c.CLIENT_IDS['facebook'],
        'AUTH_FACEBOOK_CLIENT_SECRET': 'a' * 32}


class AccountReleaseTests(unittest.TestCase):
    def test_exact_scope_and_host(self):
        self.assertEqual(c.ALLOWED, {'server/src/account-auth.js', 'server/src/config.js',
            'server/src/db.js', 'server/src/server.js', 'server/public/app.html',
            'server/public/app.css', 'server/public/app.js'})
        self.assertEqual(c.OLD, '8674b919daa1abf1651baf142d3133f1ba634cedd84d86a05adc8fc836e44054')
        self.assertEqual(c.BASE_MANIFEST_SHA256, '2b13d52201a4625e822eff4f2615784340e885c8982a2807b6193f6713a2b643')
        self.assertEqual((c.ACCOUNT, c.INSTANCE, c.EIP), ('962379336291', 'i-0c84a5d8668e47d8b', '54.166.237.147'))
        self.assertEqual(c.RETENTION.parent, c.ENV.parent)

    def test_approved_canonical_backend_hunks_and_ui_hashes(self):
        # Local git object reads only, no working-tree backend/UI or live code.
        repo = SOURCE.parents[3]
        for name, expected in c.CHANGE_HASHES.items():
            old = subprocess.check_output(['git', 'show', 'afa3f31^:' + name], cwd=repo).decode().splitlines(keepends=True)
            new = subprocess.check_output(['git', 'show', 'afa3f31:' + name], cwd=repo).decode().splitlines(keepends=True)
            changes = [{'before': ''.join(old[g[0][1]:g[-1][2]]),
                        'after': ''.join(new[g[0][3]:g[-1][4]])}
                for g in difflib.SequenceMatcher(None, old, new, autojunk=False).get_grouped_opcodes(n=3)]
            self.assertEqual(c.digest(c.packed(changes)), expected)
        for name, expected in c.CONTENT_HASHES.items():
            rev = 'afa3f31' if name.endswith('account-auth.js') else '8645baa'
            data = subprocess.check_output(['git', 'show', rev + ':' + name], cwd=repo)
            self.assertEqual(c.digest(data), expected)

    def test_env_only_four_lines_change_and_unrelated_bytes_exact(self):
        original = synthetic_env() + b'AUTH_GOOGLE_CLIENT_ID=old\r\nAUTH_FACEBOOK_CLIENT_SECRET=old\n'
        merged = c.merge_env(original, synthetic_credentials())
        def unrelated(data):
            return b''.join(line for line in data.splitlines(keepends=True)
                if line.split(b'=', 1)[0].decode() not in c.ENV_KEYS)
        self.assertEqual(unrelated(original), unrelated(merged))
        self.assertIn(('AUTH_GOOGLE_CLIENT_ID=' + c.CLIENT_IDS['google'] + '\r\n').encode(), merged)
        self.assertEqual({k: v for k, v in c.env_values(merged)[0].items() if k in c.ENV_KEYS}, synthetic_credentials())

    def test_reject_duplicate_injectable_or_nonempty_twitch_env(self):
        for extra in (b'OTHER=duplicate\n', b'export EVIL=x\n', b'EVIL=x\x00\n',
                      b'EVIL=x\\\n', b'EVIL="x"y"\n', b'EVIL=x\rY=z\n',
                      b'AUTH_TWITCH_OTHER=nonempty\n', b'GOOGLE_CLIENT_ID=legacy\n',
                      b'EVIL=unquoted space\n', b'EVIL=x'):
            with self.subTest(extra=extra), self.assertRaises((c.Blocked, UnicodeError)):
                c.merge_env(synthetic_env() + extra, synthetic_credentials())

    def test_secret_injection_rejected_without_diagnostics(self):
        credentials = synthetic_credentials()
        credentials['AUTH_GOOGLE_CLIENT_SECRET'] = 'SYNTHETIC_LEAK\nOTHER=evil'
        with self.assertRaises(c.Blocked) as caught:
            c.merge_env(synthetic_env(), credentials)
        self.assertEqual(str(caught.exception), '')

    def test_payload_exact_replacement_preserves_nonallowed_files(self):
        old = {n: ('old:' + n).encode() for n in c.ALLOWED if n != 'server/src/account-auth.js'}
        old['server/package-lock.json'] = b'unchanged-lock'
        changes = {}
        content = {}
        files = {}
        for n in c.ALLOWED:
            before = old.get(n)
            if n in c.CHANGE_HASHES:
                change = [{'before': before.decode(), 'after': before.decode() + '\nadditive'}]
                changes[n] = c.digest(c.packed(change))
                files[n] = {'before_sha256': c.digest(before), 'changes': change}
            else:
                value = 'approved:' + n
                content[n] = c.digest(value.encode())
                files[n] = {'before_sha256': c.digest(before) if before else None, 'content': value}
        pins = {n: f['before_sha256'] for n, f in files.items()}
        with patch.object(c, 'CONTENT_HASHES', content), patch.object(c, 'CHANGE_HASHES', changes), patch.object(c, 'BEFORE_HASHES', pins):
            payload = {'files': files}
            result = c.apply_payload(old, payload)
            self.assertEqual(result['server/package-lock.json'], b'unchanged-lock')
            for change in ('outside', 'source_drift', 'approved_drift', 'ambiguous'):
                bad = copy.deepcopy(payload)
                altered_old = dict(old)
                n = 'server/src/config.js'
                if change == 'outside':
                    bad['files']['server/package.json'] = {'content': 'bad'}
                elif change == 'source_drift':
                    altered_old[n] += b'drift'
                elif change == 'approved_drift':
                    bad['files'][n]['changes'][0]['after'] += 'evil'
                else:
                    altered_old[n] *= 2
                    bad['files'][n]['before_sha256'] = c.digest(altered_old[n])
                with self.subTest(change=change), self.assertRaises(c.Blocked):
                    c.apply_payload(altered_old, bad)

    def test_json_duplicates_rejected(self):
        with self.assertRaises(c.Blocked):
            c.parse(b'{"secret":"synthetic","secret":"other"}')

    def test_manifest_rejects_path_escape_duplicates_and_wrong_count(self):
        data = ''.join(f'{i:064x}  file-{i}\n' for i in range(29)).encode()
        self.assertEqual(len(c.manifest(data)), 29)
        for bad in (data.replace(b'file-1\n', b'../escape\n'),
                    data.replace(b'file-1\n', b'file-0\n'), data.split(b'\n', 1)[1]):
            with self.assertRaises(c.Blocked):
                c.manifest(bad)

    def test_dependency_inventory_uses_path_component_order_and_rejects_drift(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            deps = root / 'server/node_modules'
            (deps / 'a').mkdir(parents=True)
            (deps / 'a/x').write_bytes(b'x')
            (deps / 'a-foo').write_bytes(b'y')
            expected = [{'path': str(p.relative_to(root)), 'kind': 'dir' if p.is_dir() else 'file',
                'mode': p.stat().st_mode & 0o777, 'sha256': None if p.is_dir() else c.digest(p.read_bytes())}
                for p in sorted([deps, *deps.rglob('*')])]
            with patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)), patch.object(c, 'read', side_effect=lambda p, *a, **kw: Path(p).read_bytes()), patch.object(c, 'DEPENDENCIES', c.digest(c.packed(expected))):
                self.assertEqual(c.dependency_inventory(root), expected)
                (deps / 'a/x').write_bytes(b'drift')
                with self.assertRaises(c.Blocked):
                    c.dependency_inventory(root)

    def test_unsafe_paths_rejected_before_writes(self):
        # Mock ancestors to root-owned immutable directories; inject unsafe leaf.
        import stat
        from types import SimpleNamespace
        directory = SimpleNamespace(st_uid=0, st_mode=stat.S_IFDIR | 0o755, st_nlink=1)
        for mode, owner, links in ((stat.S_IFLNK | 0o777, 0, 1),
                                  (stat.S_IFREG | 0o600, 0, 2),
                                  (stat.S_IFREG | 0o600, 1000, 1),
                                  (stat.S_IFREG | 0o666, 0, 1)):
            leaf = SimpleNamespace(st_uid=owner, st_mode=mode, st_nlink=links)
            with patch.object(Path, 'lstat', lambda p: leaf if str(p) == '/safe/file' else directory):
                with self.assertRaises(c.Blocked):
                    c.safe('/safe/file', mode=0o600)

    def test_unsafe_ancestor_rejected(self):
        import stat
        from types import SimpleNamespace
        regular = SimpleNamespace(st_uid=0, st_mode=stat.S_IFREG | 0o600, st_nlink=1)
        directory = SimpleNamespace(st_uid=0, st_mode=stat.S_IFDIR | 0o755, st_nlink=1)
        unsafe = SimpleNamespace(st_uid=0, st_mode=stat.S_IFDIR | 0o777, st_nlink=1)
        with patch.object(Path, 'lstat', lambda p: unsafe if str(p) == '/safe' else regular if str(p) == '/safe/file' else directory):
            with self.assertRaises(c.Blocked):
                c.safe('/safe/file')

    def test_staging_requires_exact_consumed_receipts_and_private_pair(self):
        pairs = {'google': {'clientId': c.CLIENT_IDS['google'], 'secret': 'GOCSPX-' + 'x' * 20},
                 'facebook': {'clientId': c.CLIENT_IDS['facebook'], 'secret': 'a' * 32}}
        def read(path, *args, **kwargs):
            p = Path(path)
            if p.name == 'consumed':
                return b'CONSUMED\n'
            if p.name == 'outcome':
                return b'STAGED\n'
            self.assertEqual(kwargs.get('mode', args[1] if len(args) > 1 else None), 0o600)
            return c.packed(pairs[p.stem])
        with patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)), patch.object(c, 'read', side_effect=read), patch.object(c.os.path, 'lexists', return_value=False):
            self.assertEqual(c.staged_credentials(), synthetic_credentials())
            pairs['facebook']['clientId'] = 'wrong'
            with self.assertRaises(c.Blocked):
                c.staged_credentials()
        with patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)), patch.object(c, 'read', return_value=b'OTHER\n'):
            with self.assertRaises(c.Blocked):
                c.staged_credentials()

    def test_partial_and_armed_transaction_fences(self):
        with tempfile.TemporaryDirectory() as temporary:
            retention = Path(temporary).resolve()
            work = retention / ('a' * 64); work.mkdir()
            with patch.object(c, 'RETENTION', retention), patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)), patch.object(c, 'read', side_effect=lambda p, **kw: Path(p).read_bytes()):
                with self.assertRaises(FileNotFoundError):
                    c.no_armed_transactions()
                for phase in (*c.ARMED, 'validated_before_backup', 'finalized_after_explicit_parent_verification'):
                    (work / 'journal.json').write_bytes(c.packed({'payload_sha256': work.name, 'phase': phase}))
                    with self.subTest(phase=phase), self.assertRaises(c.Blocked):
                        c.no_armed_transactions()
                state = {'payload_sha256': work.name, 'phase': 'rolled_back_live_db_retained',
                    'old_release': c.OLD, 'new_release': 'b' * 64, 'database_identity': [1, 2],
                    'schema_before': [], **{k: {} for k in ('protected', 'old_env_metadata', 'new_env_metadata',
                        'old_auth', 'old_billing', 'old_manifest', 'new_manifest')}}
                (work / 'journal.json').write_bytes(c.packed(state))
                c.no_armed_transactions()

    def test_signal_not_swallowed_by_readiness(self):
        with patch.object(c, 'fetch', side_effect=c.Blocked()):
            with self.assertRaises(c.Blocked):
                c.health({}, True)
        with self.assertRaises(c.Blocked):
            c.signal_stop(15, None)

    def test_signal_armed_before_mutation_and_rollback_on_baseexception(self):
        text = SOURCE.read_text()
        self.assertLess(text.index('armed = True\n'), text.index("record(journal, state, 'rollback_armed')"))
        self.assertLess(text.index("record(journal, state, 'rollback_armed')"), text.index('atomic_env(merged'))
        self.assertIn('except BaseException:\n        if armed:\n            rollback(journal, state)', text)
        execute = text.split('def execute(', 1)[1].split('def finish(', 1)[0]
        self.assertNotIn('atomic_env(', execute)
        self.assertNotIn('replace_current(', execute)

    def test_uncertain_stop_no_env_code_restart(self):
        calls = []
        with patch.object(c, 'stop_service', side_effect=c.Blocked()), patch.object(c, 'record'), patch.object(c, 'atomic_env', side_effect=lambda *a: calls.append('env')), patch.object(c, 'command', side_effect=lambda a: calls.append(a)), contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(c.rollback(Path('/synthetic/journal'), {}))
        self.assertEqual(calls, [])

    def test_partial_armed_state_stops_then_contains_without_restart(self):
        calls = []
        with patch.object(c, 'stop_service', side_effect=lambda: calls.append('stop')), patch.object(c, 'current', return_value=c.OLD), patch.object(c, 'record'), patch.object(c, 'command', side_effect=lambda a: calls.append(a)), contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(c.rollback(Path('/synthetic/journal'), {}))
        self.assertEqual(calls, ['stop', 'stop'])

    def test_rollback_env_integrity_failure_never_restarts_old_code(self):
        state = {'new_release': 'b' * 64, 'protected': {}, 'database_identity': [1, 2], 'old_env_metadata': {'sha256': 'original'}}
        calls = []
        with patch.object(c, 'stop_service', side_effect=lambda: calls.append('stop')), patch.object(c, 'current', return_value=c.OLD), patch.object(c, 'protected', return_value={}), patch.object(c, 'database_identity', return_value=[1, 2]), patch.object(c, 'load_release', return_value={}), patch.object(c, 'metadata', return_value={'sha256': 'tampered'}), patch.object(c, 'record'), patch.object(c, 'command', side_effect=lambda a: calls.append(a)), contextlib.redirect_stdout(io.StringIO()):
            self.assertFalse(c.rollback(Path('/synthetic/journal'), state))
        self.assertEqual(calls, ['stop', 'stop'])

    def test_private_atomic_env_and_backup_metadata_roundtrip(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            env = root / 'runtime.env'
            env.write_bytes(synthetic_env()); env.chmod(0o600)
            # Filesystem semantics are real; safe() ownership is separately tested.
            with patch.object(c, 'ENV', env), patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)):
                old = c.metadata(env)
                c.write_new(root / 'rollback', env.read_bytes(), meta=old)
                self.assertEqual(c.metadata(root / 'rollback'), old)
                merged = c.merge_env(env.read_bytes(), synthetic_credentials())
                new = {**old, 'sha256': c.digest(merged)}
                c.atomic_env(merged, root / 'stage', new)
                self.assertEqual(c.metadata(env), new)
                c.atomic_env((root / 'rollback').read_bytes(), root / 'restore', old)
                self.assertEqual(c.metadata(env), old)

    def test_actual_signal_after_activation_env_switch_invokes_rollback(self):
        state = {'old_release': c.OLD, 'new_release': 'b' * 64, 'payload_sha256': c.PAYLOAD_SHA256,
            'phase': 'staged_source_verify_required', 'schema_before': [],
            'new_env_metadata': {'sha256': 'merged'}}
        rollback = []
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary).resolve(); env = root / 'runtime.env'; env.write_bytes(b'old')
            state['original_env_identity'] = [env.stat().st_dev, env.stat().st_ino]
            def read(path, *args, **kwargs):
                return c.packed(state) if Path(path).name == 'journal.json' else b'{}'
            def dig(data):
                return c.PAYLOAD_SHA256 if data == b'{}' else 'b' * 64 if data == b'archive' else 'merged'
            with patch.object(c, 'ENV', env), patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)), patch.object(c, 'read', side_effect=read), patch.object(c, 'digest', side_effect=dig), patch.object(c, 'load_release', return_value={}), patch.object(c, 'apply_payload', return_value={}), patch.object(c, 'archive_bytes', return_value=(b'archive', b'')), patch.object(c, 'current', return_value=c.OLD), patch.object(c, 'verify_state'), patch.object(c, 'schema_snapshot', return_value=[]), patch.object(c, 'merge_env', return_value=b'merged'), patch.object(c, 'staged_credentials', return_value={}), patch.object(c, 'record'), patch.object(c, 'stop_service'), patch.object(c, 'atomic_env'), patch.object(c, 'replace_current', side_effect=c.Blocked()), patch.object(c, 'rollback', side_effect=lambda j, s: rollback.append(s)), contextlib.redirect_stdout(io.StringIO()):
                # release.tar must match canonical archive for activation proof.
                original_read = c.read
                with patch.object(c, 'read', side_effect=lambda p, *a, **kw: b'archive' if Path(p).name == 'release.tar' else original_read(p, *a, **kw)):
                    self.assertEqual(c.finish('--activate', c.PAYLOAD_SHA256, 'b' * 64), 1)
            self.assertEqual(len(rollback), 1)

    def test_pending_provider_accounts_are_safe_but_malformed_accounts_block(self):
        with tempfile.TemporaryDirectory() as temporary:
            database = Path(temporary) / 'synthetic.db'
            with sqlite3.connect(database) as db:
                db.executescript('CREATE TABLE users(id TEXT,has_password INTEGER,password_hash TEXT,email_verification_required INTEGER,email_verified_at TEXT); CREATE TABLE account_identities(user_id TEXT,provider TEXT);')
                db.execute("INSERT INTO users VALUES ('pending',0,'',1,NULL)")
                db.execute("INSERT INTO account_identities VALUES ('pending','facebook')")
                db.execute("INSERT INTO users VALUES ('verified',0,'',1,'synthetic-time')")
                db.execute("INSERT INTO account_identities VALUES ('verified','google')")
            with patch.object(c, 'DATABASE', database), patch.object(c, 'database_identity', return_value=[1, 2]):
                c.rollback_accounts_safe()  # pending is NOT a rollback blocker with the email-gated OLD
                for sql in ("UPDATE users SET email_verification_required=0 WHERE id='pending'",
                            "UPDATE users SET password_hash='unexpected' WHERE id='pending'",
                            "UPDATE users SET has_password=1 WHERE id='pending'",
                            "DELETE FROM users WHERE id='pending'"):
                    with sqlite3.connect(database) as db:
                        db.execute('BEGIN'); db.execute(sql)
                        # Commit corruption so the controller's independent read sees it.
                        db.commit()
                    with self.assertRaises(c.Blocked):
                        c.rollback_accounts_safe()
                    with sqlite3.connect(database) as db:
                        db.execute("DELETE FROM users WHERE id='pending'")
                        db.execute("INSERT INTO users VALUES ('pending',0,'',1,NULL)")

    def test_old_password_and_email_guard_cannot_expand_social_access(self):
        # Exercise actual OLD-compatible primitives only, not app initialization.
        # Parent owns matched-live code/runtime evidence and full backend tests.
        repo = SOURCE.parents[3]
        old_server = subprocess.check_output(['git', 'show', 'afa3f31^:server/src/server.js'], cwd=repo).decode()
        crypto = subprocess.check_output(['git', 'show', 'afa3f31^:server/src/crypto-utils.js'], cwd=repo).decode()
        self.assertIn('!cryptoUtils.verifyPassword(password, user.password_hash)', old_server)
        self.assertIn('user.email_verification_required === 1 && !user.email_verified_at', old_server)
        node = shutil.which('node')
        if node is None:
            self.skipTest('Node unavailable for isolated password primitive')
        function = crypto.split('export function verifyPassword', 1)[1].split('// AES-', 1)[0]
        script = "import crypto from 'node:crypto';\nfunction verifyPassword" + function + "\n"
        script += "for (const p of ['', 'synthetic', 'a'.repeat(1024)]) if (verifyPassword(p,'')) process.exit(1);\n"
        # The actual old email guard leaves pending blocked and verified permitted,
        # exactly as new code; neither role nor paid entitlement is changed.
        script += "const pending={email_verification_required:1,email_verified_at:null}; const verified={email_verification_required:1,email_verified_at:'synthetic'}; const blocked=u=>u.email_verification_required===1&&!u.email_verified_at; if(!blocked(pending)||blocked(verified))process.exit(2);"
        result = subprocess.run([node, '--input-type=module'], input=script.encode(), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.assertEqual(result.returncode, 0)

    def test_schema_only_two_additive_tables(self):
        before = [['table', 'users', 'users', 'CREATE TABLE users(id TEXT)']]
        after = before + [['table', n, n, 'CREATE TABLE ' + n + '(id TEXT)'] for n in ('account_identities', 'account_auth_states')]
        with patch.object(c, 'schema_snapshot', return_value=after):
            c.verify_migration(before)
        for bad in (after + [['table', 'other', 'other', 'bad']],
                    [['table', 'users', 'users', 'changed']] + after[1:]):
            with patch.object(c, 'schema_snapshot', return_value=bad), self.assertRaises(c.Blocked):
                c.verify_migration(before)

    def test_subprocess_and_top_level_failures_are_marker_only(self):
        with patch.object(c.sys, 'platform', 'linux'), patch.object(c.os, 'getuid', return_value=0), patch.object(c.os, 'geteuid', return_value=0), patch.object(c.os, 'umask'), patch.object(c.resource, 'setrlimit'), patch.object(c.signal, 'signal'), patch.object(c, 'identity_proof', side_effect=RuntimeError('SYNTHETIC_SECRET_DIAGNOSTIC')), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(c.main(['--execute', '/synthetic/payload', 'a' * 64]), 1)
        self.assertEqual(out.getvalue(), c.PREFIX + 'BLOCK_RECONCILE_REQUIRED\n')
        with patch.object(c.subprocess, 'run', return_value=type('R', (), {'returncode': 1, 'stdout': b'SYNTHETIC_SECRET'})()) as run:
            with self.assertRaises(c.Blocked) as caught:
                c.command(['/synthetic/executable'])
        self.assertEqual(str(caught.exception), '')
        self.assertEqual(run.call_args.kwargs['stderr'], subprocess.DEVNULL)


if __name__ == '__main__':
    unittest.main()
