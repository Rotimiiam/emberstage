"""Narrow local runner contract tests; actual Linux guest execution is separate."""
import contextlib
import ast
import copy
import importlib.util
import io
import os
from pathlib import Path
import stat
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


SOURCE = Path(__file__).with_name('rehearse-better-auth.py')
r = load('rehearse_better_auth', SOURCE)
c = load('controller_contract', SOURCE.with_name('release-better-auth.py'))
NODE = Path('/Users/timiiiiiiii/.nvm/versions/node/v24.22.1/bin/node')


class RunnerContractTests(unittest.TestCase):
    def test_clean_synthetic_environment_has_no_real_or_unrelated_credentials(self):
        env = r.clean_env(c, 'synthetic-seed')
        self.assertEqual(env['NODE_ENV'], 'production')
        self.assertEqual(env['APP_BASE_URL'], c.ORIGIN)
        self.assertEqual(env['DATABASE_URL'], str(c.DATABASE))
        self.assertEqual(env['AWS_EC2_METADATA_DISABLED'], 'true')
        self.assertNotEqual(env['AUTH_SECRET'], env['ENCRYPTION_SECRET'])
        for key in ('NANGO_SECRET_KEY', 'PAYSTACK_SECRET_KEY', 'CAMERA_ROOMS_ENABLED',
                    'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS', 'NODE_TEST_CONTEXT'):
            self.assertNotIn(key, env)
        self.assertFalse(env['AUTH_TWITCH_CLIENT_ID'])
        self.assertFalse(env['AUTH_TWITCH_CLIENT_SECRET'])

    def test_probe_drops_ids_groups_and_privileges_and_streams_source(self):
        launch = {'uid': 1001, 'gid': 1002, 'new_release': 'a' * 64, 'seed_id': 'synthetic'}
        with patch.object(r, 'run', return_value=r.NODE_MARKER) as run:
            r.probe(c, launch, 'new')
            args = run.call_args.args[0]
            self.assertEqual(args[:6], ['/usr/bin/setpriv', '--reuid=1001', '--regid=1002',
                '--clear-groups', '--no-new-privs', '--'])
            self.assertIn('--input-type=module', args)
            self.assertIn('-', args)
            self.assertIn(b'handleRequest(req,res)', run.call_args.kwargs['input'])
            self.assertNotIn('AUTH_SECRET', run.call_args.kwargs['env']['PATH'])

    @unittest.skipUnless(NODE.is_file(), 'explicit local Node24 unavailable')
    def test_all_embedded_node_probes_parse_without_running(self):
        for phase, code in (('seed', r.NODE_SEED), ('old', r.NODE_OLD), ('new', r.NODE_NEW)):
            result = subprocess.run([str(NODE), '--check', '--input-type=module'],
                input=(r.NODE_COMMON + code + r.NODE_END).encode(), capture_output=True,
                env={'PATH': str(NODE.parent) + ':/usr/bin:/bin'}, timeout=15)
            self.assertEqual(result.returncode, 0, phase + ': ' + result.stderr.decode())

    def test_namespace_guard_rejects_parent_namespaces_and_incorrect_bindings(self):
        launch = {'parent_namespaces': {'mnt': 1, 'net': 2, 'pid': 3},
            'clone_identity': [4, 5], 'fake_config_identity': [6, 7], 'uid': 1001}
        actual = {'mnt': 11, 'net': 12, 'pid': 13}
        dbstat = SimpleNamespace(st_uid=1001, st_mode=stat.S_IFREG | 0o600, st_nlink=1)
        def path_stat(path):
            if str(path) == '/proc/1/ns/pid':
                return SimpleNamespace(st_ino=13)
            if path == c.ENV.parent:
                return SimpleNamespace(st_dev=6, st_ino=7)
            return dbstat
        def read_text(path):
            if str(path) == '/proc/self/mountinfo':
                return '1 2 0:1 / /proc rw - proc proc rw\n'
            if str(path) == '/proc/net/dev':
                return 'Inter-| Receive | Transmit\n lo: 0 0 0 0\n'
            return 'Iface Destination Gateway Flags RefCnt Use Metric Mask MTU Window IRTT\n'
        with patch.object(r.os, 'getuid', return_value=0), patch.object(r.os, 'geteuid', return_value=0), \
                patch.object(r.os, 'getpid', return_value=1), patch.object(r, 'namespaces', return_value=actual), \
                patch.object(Path, 'stat', side_effect=path_stat, autospec=True), \
                patch.object(Path, 'read_text', side_effect=read_text, autospec=True), \
                patch.object(c, 'database_identity', return_value=[4, 5]):
            r.namespace_guard(c, launch)
            with patch.object(Path, 'read_text', lambda path:
                    '' if str(path) == '/proc/net/route' else read_text(path)):
                r.namespace_guard(c, launch)
            for routes in ('unexpected-header\n',
                    read_text(Path('/proc/net/route')) + 'lo 00000000 00000000 0001 0 0 0 00000000 0 0 0\n'):
                with patch.object(Path, 'read_text', lambda path:
                        routes if str(path) == '/proc/net/route' else read_text(path)), \
                        self.assertRaises(r.RehearsalBlocked):
                    r.namespace_guard(c, launch)
            for name in actual:
                bad = copy.deepcopy(launch)
                bad['parent_namespaces'][name] = actual[name]
                with self.subTest(namespace=name), self.assertRaises(r.RehearsalBlocked):
                    r.namespace_guard(c, bad)
            for key in ('clone_identity', 'fake_config_identity'):
                bad = copy.deepcopy(launch)
                bad[key] = [99, 100]
                with self.subTest(binding=key), self.assertRaises(r.RehearsalBlocked):
                    r.namespace_guard(c, bad)

    def test_namespace_guard_rejects_nonprivate_pid_and_proc(self):
        with patch.object(r.os, 'getuid', return_value=0), patch.object(r.os, 'geteuid', return_value=0), \
                patch.object(r.os, 'getpid', return_value=50), self.assertRaises(r.RehearsalBlocked):
            r.namespace_guard(c, {})

    def test_receipt_is_exact_controller_contract_private_atomic_and_no_replay(self):
        state = {'service_uid': 1001, 'fence': 'f' * 64, 'controller_sha256': 'c' * 64,
            'payload_sha256': 'a' * 64, 'new_release': 'b' * 64, 'new_manifest_sha256': 'd' * 64,
            'old_env_metadata': {'sha256': 'e' * 64}, 'new_env_metadata': {'sha256': 'f' * 64},
            'clone_sha256': '1' * 64, 'protected': {}}
        outcome = {'result': 'PASS', 'isolation': r.isolation(1001), 'checks': r.checks()}
        with tempfile.TemporaryDirectory() as tmp, \
                patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)):
            work = Path(tmp).resolve()
            target, sha = r.mint_receipt(c, work, state, outcome)
            self.assertEqual(target.name, 'rehearsal-parent.receipt.json')
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            self.assertEqual(sha, c.digest(target.read_bytes()))
            c.validate_receipt(state, target, sha)
            with self.assertRaises(c.Blocked):
                r.mint_receipt(c, work, state, outcome)

    def test_receipt_cannot_be_minted_without_every_actual_result(self):
        outcome = {'result': 'PASS', 'isolation': r.isolation(1001), 'checks': r.checks()}
        for section in ('isolation', 'checks'):
            for key in outcome[section]:
                bad = copy.deepcopy(outcome)
                bad[section][key] = False
                with self.subTest(section=section, key=key), patch.object(c, 'write_new') as write, \
                        self.assertRaises(r.RehearsalBlocked):
                    r.mint_receipt(c, Path('/synthetic'), {'service_uid': 1001}, bad)
                write.assert_not_called()

    def test_root_private_bootstrap_rejects_symlink_or_user_owned_source(self):
        directory = SimpleNamespace(st_uid=0, st_mode=stat.S_IFDIR | 0o755)
        for mode, uid, links in ((stat.S_IFLNK | 0o777, 0, 1),
                                 (stat.S_IFREG | 0o600, 1001, 1), (stat.S_IFREG | 0o600, 0, 2)):
            leaf = SimpleNamespace(st_uid=uid, st_mode=mode, st_nlink=links)
            with patch.object(Path, 'lstat', lambda p: leaf if str(p) == '/safe/source.py' else directory), \
                    self.assertRaises(r.RehearsalBlocked):
                r.bootstrap_safe('/safe/source.py')

    def test_timeout_kills_owned_process_group_and_retains_ambiguity(self):
        process = SimpleNamespace(pid=12345, communicate=lambda **kw: (_ for _ in ()).throw(subprocess.TimeoutExpired('synthetic', 1)),
            wait=lambda: None)
        with patch.object(r.subprocess, 'Popen', return_value=process), patch.object(r.os, 'killpg') as kill, \
                self.assertRaises(subprocess.TimeoutExpired):
            r.run(['synthetic'], timeout=1)
        kill.assert_called_once_with(12345, r.signal.SIGKILL)

    def test_no_host_service_activation_or_global_controller_mutation(self):
        text = SOURCE.read_text()
        for forbidden in ('systemctl', 'stop_service(', 'atomic_env(', 'replace_current('):
            self.assertNotIn(forbidden, text)
        for node in ast.walk(ast.parse(text)):
            if isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                self.assertFalse(any(isinstance(target, ast.Attribute) and
                    isinstance(target.value, ast.Name) and target.value.id == 'c' for target in targets))
        self.assertIn("'--mount', '--net', '--pid', '--fork', '--mount-proc'", text)
        self.assertIn("['/usr/bin/mount', '--make-rprivate', '/']", text)
        self.assertLess(text.index("'--bind', str(guest), '/mnt'"), text.index("'--bind', str(guest / 'config')"))
        self.assertIn('c.rollback_users_safe(guest, fixture_state)', text)
        self.assertIn("require(host_binding(c) == before)", text)

    def test_nonroot_entry_fails_without_controller_import(self):
        with patch.object(r.os, 'getuid', return_value=1001), patch.object(r, 'controller') as controller, \
                contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(r.main(['/synthetic', 'a' * 64, 'b' * 64]), 1)
            controller.assert_not_called()

    def test_transport_sidecar_is_pinned_and_only_module_import_is_adapted(self):
        source = SOURCE.parents[2].joinpath('tests/provider-transport.test.js').read_bytes()
        self.assertEqual(c.digest(source), r.TRANSPORT_TEST_SHA256)
        adapted = r.adapt_transport_test(c, source, 'a' * 64)
        replacement = ("'" + str(c.ROOT / 'releases' / ('a' * 64) / 'server/src/provider-transport.js') + "'").encode()
        self.assertEqual(adapted.replace(replacement, r.TRANSPORT_IMPORT), source)
        self.assertIn(b"from 'undici'", adapted)
        with self.assertRaises(r.RehearsalBlocked):
            r.adapt_transport_test(c, source + b'\n', 'a' * 64)

    def test_transport_runs_target_node_exact_unfiltered_twelve_dots_after_namespace_guard(self):
        source = SOURCE.parents[2].joinpath('tests/provider-transport.test.js').read_bytes()
        with tempfile.TemporaryDirectory() as tmp:
            guest = Path(tmp).resolve()
            data = guest / 'data'
            probe = data / 'probe'
            probe.mkdir(parents=True, mode=0o700)
            (guest / 'transport.source.js').write_bytes(source)
            launch = {'uid': os.getuid(), 'gid': os.getgid(), 'new_release': 'a' * 64, 'seed_id': 'synthetic'}
            events = []
            def run(args, **kwargs):
                events.append(('run', args, kwargs))
                return b'......\n......\n' if '--test' in args else b''
            with patch.object(c, 'DATABASE', data / 'emberstage.db'), \
                    patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)), \
                    patch.object(r, 'namespace_guard', side_effect=lambda *args: events.append(('guard',))), \
                    patch.object(r.os.path, 'lexists', side_effect=lambda p: str(p) == '/usr/bin/ip'), \
                    patch.object(r, 'run', side_effect=run):
                r.transport_proof(c, launch, guest)
            self.assertEqual(events[0], ('guard',))
            self.assertEqual(events[1][1], ['/usr/bin/ip', 'link', 'set', 'lo', 'up'])
            self.assertEqual(events[2], ('guard',))
            args = events[-1][1]
            self.assertEqual(args[-4:], [str(c.NODE), '--test', '--test-reporter=dot', str(probe / 'transport.test.mjs')])
            self.assertNotIn('--test-name-pattern', args)
            self.assertEqual(events[-1][2]['env']['AWS_EC2_METADATA_DISABLED'], 'true')
            self.assertTrue(r.checks()['provider_transport_bounds'])

    def test_transport_rejects_missing_extra_skipped_or_failed_dot_results(self):
        source = SOURCE.parents[2].joinpath('tests/provider-transport.test.js').read_bytes()
        for output in (b'.' * 11, b'.' * 13, b'.' * 11 + b'X', b'.' * 12 + b'S'):
            with self.subTest(output=output), tempfile.TemporaryDirectory() as tmp:
                guest = Path(tmp).resolve()
                data = guest / 'data'
                (data / 'probe').mkdir(parents=True, mode=0o700)
                (guest / 'transport.source.js').write_bytes(source)
                launch = {'uid': os.getuid(), 'gid': os.getgid(), 'new_release': 'a' * 64, 'seed_id': 'synthetic'}
                with patch.object(c, 'DATABASE', data / 'emberstage.db'), \
                        patch.object(c, 'safe', side_effect=lambda p, **kw: Path(p)), \
                        patch.object(r, 'namespace_guard'), \
                        patch.object(r.os.path, 'lexists', side_effect=lambda p: str(p) == '/usr/bin/ip'), \
                        patch.object(r, 'run', side_effect=lambda args, **kw: output if '--test' in args else b''), \
                        self.assertRaises(r.RehearsalBlocked):
                    r.transport_proof(c, launch, guest)


if __name__ == '__main__':
    unittest.main()
