"""Pure/mocked release boundaries; host/media acceptance is recorded separately."""
import importlib.util
from contextlib import ExitStack
import io
import json
from pathlib import Path
import tarfile
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('preview_release', Path(__file__).with_name('release-preview.py'))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)


def fixture():
    old = {f'server/src/item{i}.js': f'old{i}'.encode() for i in range(63)}
    entries = []
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w') as archive:
        for i in range(15):
            name = f'src/item{i}.js' if i < 12 else f'src/new{i}.js'
            data = f'new{i}'.encode()
            info = tarfile.TarInfo(name); info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
            entries.append({'path': name, 'size': len(data), 'sha256': r.e.digest(data),
                            'before_sha256': r.e.digest(old['server/' + name]) if i < 12 else None})
    metadata = json.dumps({'live_base_expected': r.OLD, 'unchanged_production_dependencies': True,
                           'files': entries}).encode()
    return old, buf.getvalue(), metadata


class PreviewReleaseTests(unittest.TestCase):
    def test_exact_nginx_transformation_preserves_unrelated_live_directives(self):
        before = b'worker_processes auto;\nhttp { include /etc/nginx/emberstage-live-tls.conf; }\n'
        with patch.object(r, 'NGINX_SHA', r.e.digest(before)):
            result = r.config_bytes(before)
        expected = (f'load_module {r.MODULE};\n'.encode() + before.replace(b'auto;', b'1;') +
                    f'\ninclude {r.RTMPS};\n'.encode())
        self.assertEqual(result[str(r.NGINX)], expected)
        self.assertEqual(result[str(r.PREVIEW_ENV)], r.ENV_BYTES)
        self.assertEqual(set(result), set(map(str, r.CONFIG_PATHS)))
        self.assertIn(b'EnvironmentFile=/etc/emberstage/preview.env\n', result[str(r.DROPIN)])
        self.assertNotIn(b'MemoryMax=', result[str(r.DROPIN)])

    def test_nginx_drift_refused(self):
        with self.assertRaisesRegex(ValueError, 'NGINX_BASE_MISMATCH'):
            r.config_bytes(b'worker_processes auto;')

    def test_env_changes_only_two_approved_values(self):
        self.assertEqual(r.ENV_BYTES.splitlines(), [b'STREAM_PREVIEW_ENABLED=true',
            b'RTMP_INGEST_BASE_URL=rtmps://live.emberstage.live:8443/live'])
        self.assertNotIn(r.e.ENV, r.CONFIG_PATHS)

    def test_overlay_preserves_every_unlisted_file(self):
        old, raw, meta = fixture()
        with patch.object(r, 'ARCHIVE_SHA', r.e.digest(raw)), patch.object(r, 'META_SHA', r.e.digest(meta)):
            result = r.overlay(old, raw, meta)
        self.assertEqual(len(result), 66)
        for name, data in old.items():
            if int(name.split('item')[1].split('.')[0]) >= 12:
                self.assertEqual(result[name], data)

    def test_archive_or_metadata_corruption_refused(self):
        old, raw, meta = fixture()
        with patch.object(r, 'ARCHIVE_SHA', r.e.digest(raw)), patch.object(r, 'META_SHA', r.e.digest(meta)):
            for archive, metadata in ((raw + b'bad', meta), (raw, meta + b'bad')):
                with self.assertRaises(ValueError):
                    r.overlay(old, archive, metadata)

    def test_before_hash_drift_refused(self):
        old, raw, meta = fixture(); old['server/src/item0.js'] = b'foreign edit'
        with patch.object(r, 'ARCHIVE_SHA', r.e.digest(raw)), patch.object(r, 'META_SHA', r.e.digest(meta)):
            with self.assertRaises(ValueError):
                r.overlay(old, raw, meta)

    def test_unknown_or_duplicate_member_refused(self):
        old, raw, meta = fixture()
        modified = io.BytesIO()
        with tarfile.open(fileobj=io.BytesIO(raw)) as original, tarfile.open(fileobj=modified, mode='w') as out:
            for item in original.getmembers():
                if item.name == 'src/item0.js':
                    item.name = '../runtime.env'
                out.addfile(item, original.extractfile(item) if item.name != '../runtime.env' else io.BytesIO(b'new0'))
        raw = modified.getvalue()
        with patch.object(r, 'ARCHIVE_SHA', r.e.digest(raw)), patch.object(r, 'META_SHA', r.e.digest(meta)):
            with self.assertRaises(ValueError):
                r.overlay(old, raw, meta)

    def test_active_broadcast_refuses_without_stopping(self):
        with patch.object(r, 'database', return_value={'activity': {'stream_sessions': 1}}), patch.object(r, 'stop') as stop:
            with self.assertRaisesRegex(ValueError, 'ACTIVE_BROADCAST_REFUSED_NO_STOP'):
                r.idle()
            stop.assert_not_called()

    def test_replayed_activation_refused(self):
        with patch.object(r, 'load', return_value={'phase': 'finalized'}), patch.object(r, 'stop') as stop:
            with self.assertRaises(ValueError):
                r.activate('unused')
            stop.assert_not_called()

    def test_stopped_unit_requires_empty_cgroup(self):
        status = {'ActiveState': 'inactive', 'MainPID': '0', 'ControlPID': '0'}
        with patch.object(r.e, 'run'), patch.object(r, 'state', return_value=status), patch.object(r.e, 'cgroup_empty', return_value=False):
            with self.assertRaises(ValueError):
                r.stop('nginx.service')

    def test_containment_attempts_both_units_before_journaling(self):
        events = []
        def stop(unit):
            events.append(unit)
            if unit == 'emberstage.service':
                raise ValueError('stop failed')
        with patch.object(r, 'stop', side_effect=stop), patch.object(r, 'write_phase', side_effect=lambda *_: events.append('journal')):
            journal = {}; r.contain(journal)
        self.assertEqual(events, ['emberstage.service', 'nginx.service', 'journal'])
        self.assertEqual(journal['containment_unproven'], ['emberstage.service'])

    def test_rollback_config_drift_refuses_before_stop(self):
        journal = {'phase': 'awaiting_finalize', 'release': 'new', 'protected': {}, 'database': {'schema': 'same'},
                   'dependencies': 'frozen',
                   'config_before': {str(p): None for p in r.CONFIG_PATHS},
                   'config_after': {str(p): {'sha256': 'expected'} for p in r.CONFIG_PATHS}}
        journal['config_before'][str(r.NGINX)] = {'sha256': r.e.digest(b'old')}
        with tempfile.TemporaryDirectory() as temp, patch.object(r, 'TX', Path(temp)), \
                patch.object(r, 'load', return_value=journal), patch.object(r.e, 'current', return_value=r.OLD), \
                patch.object(r, 'protected', return_value={}), patch.object(r, 'database', return_value={'schema': 'same'}), \
                patch.object(r.e, 'release_tree'), patch.object(r.e, 'deps', return_value='frozen'), \
                patch.object(r.e, 'trusted', side_effect=lambda p, *args: Path(p)), \
                patch.object(r.os.path, 'lexists', return_value=True), patch.object(r.e, 'metadata', return_value={'sha256': 'foreign'}), \
                patch.object(r, 'stop') as stop:
            (Path(temp) / 'nginx.original').write_bytes(b'old')
            with self.assertRaisesRegex(ValueError, 'ROLLBACK_CONFIG_DRIFT'):
                r.rollback('unused')
            stop.assert_not_called()

    def test_receipt_binds_every_immutable_journal_field(self):
        frozen = {'phase': 'staged', 'release': 'new', 'tools': {}, 'binding': {}, 'database': {'schema': 'original'},
                  'config_before': {'nginx': 'old'}, 'config_after': {'nginx': 'new'}, 'dependencies': 'frozen'}
        raw = r.e.encoded(frozen); receipt = r.e.digest(raw)
        with tempfile.TemporaryDirectory() as temp, patch.object(r, 'TX', Path(temp)), \
                patch.object(r.e, 'trusted', side_effect=lambda p, *args: Path(p)), \
                patch.object(r, 'artifact_bindings', return_value={}), patch.object(r.e, 'instance_binding', return_value={}), \
                patch.object(r, 'foreign_journals'):
            (Path(temp) / 'receipt.json').write_bytes(raw)
            for key in ('database', 'config_before', 'config_after', 'dependencies', 'tools', 'binding'):
                journal = {**frozen, 'receipt': receipt, 'phase': 'activation_armed', key: 'tampered'}
                (Path(temp) / 'journal.json').write_bytes(r.e.encoded(journal))
                with self.subTest(key=key), self.assertRaisesRegex(ValueError, 'RECEIPT_JOURNAL_MISMATCH'):
                    r.load(receipt)
            journal = {**frozen, 'receipt': receipt, 'phase': 'awaiting_finalize', 'health': {'pid': 42}}
            (Path(temp) / 'journal.json').write_bytes(r.e.encoded(journal))
            self.assertEqual(r.load(receipt), journal)

    def test_staged_artifact_drift_prevents_any_stop(self):
        journal = {'phase': 'staged', 'created_at': r.time.time(), 'protected': {}, 'contracts': {}}
        with patch.object(r, 'load', return_value=journal), patch.object(r.e, 'current', return_value=r.OLD), \
                patch.object(r, 'protected', return_value={}), patch.object(r, 'contracts', return_value={}), \
                patch.object(r, 'verify_configs'), patch.object(r, 'verify_staging', side_effect=ValueError('DRIFT')), \
                patch.object(r, 'stop') as stop:
            with self.assertRaisesRegex(ValueError, 'DRIFT'):
                r.activate('unused')
            stop.assert_not_called()

    def test_config_install_uses_atomic_moves_without_etc_temporaries(self):
        events = []
        journal = {'config_after': {str(p): {'ok': True} for p in r.CONFIG_PATHS}}
        device = type('Stat', (), {'st_dev': 1})()
        with patch.object(r, 'verify_configs'), patch.object(r.e, 'metadata', return_value={'ok': True}), \
                patch.object(Path, 'stat', return_value=device), patch.object(r.os, 'replace', side_effect=lambda a, b: events.append((a, b))), \
                patch.object(r.e, 'syncdir'):
            r.install_configs(journal)
        self.assertEqual(events, [(r.TX / f'config-{i}', path) for i, path in enumerate(r.CONFIG_PATHS)])

    def test_ingress_rejects_plain_rtmp_exposure_before_tls(self):
        rows = b'LISTEN 0 511 0.0.0.0:1935 0.0.0.0:* users:(("nginx",pid=20,fd=1))\n'
        with patch.object(r.e, 'run', return_value=rows), patch.object(r.socket, 'create_connection') as tls:
            with self.assertRaises(ValueError):
                r.ingress_health(10, 20)
            tls.assert_not_called()

    def test_partial_install_and_interrupted_rollback_keep_main_config_present(self):
        # Real local files exercise every interrupted installation prefix, plus
        # resumption after nginx has already been restored. No host calls run.
        for installed in (0, 1, 2, 4):
            for resumed in (False, True):
                with self.subTest(installed=installed, resumed=resumed), tempfile.TemporaryDirectory() as temp:
                    root = Path(temp).resolve(); tx = root / 'tx'; tx.mkdir()
                    configs = tuple(root / name for name in ('nginx.conf', 'rtmps.conf', 'preview.conf', 'preview.env'))
                    main = configs[0]; main.write_bytes(b'old main')
                    before = {str(p): r.e.metadata(p) if p == main else None for p in configs}
                    (tx / 'nginx.original').write_bytes(b'old main')
                    r.shutil.copy2(main, tx / 'nginx.rollback')
                    after = {}
                    for i, p in enumerate(configs):
                        candidate = tx / f'candidate-{i}'; candidate.write_bytes(f'new-{i}'.encode())
                        after[str(p)] = r.e.metadata(candidate)
                        if i < installed:
                            r.shutil.copy2(candidate, p)
                    if resumed and installed:
                        r.os.replace(tx / 'nginx.rollback', main)
                    journal = {'phase': 'rollback_armed' if resumed else 'reconcile_required', 'release': 'new',
                               'protected': {}, 'database': {'schema': 'same'}, 'dependencies': 'frozen',
                               'config_before': before, 'config_after': after}
                    current = ['new']; commands = []
                    def replace(source, target):
                        self.assertTrue(main.exists())
                        original_replace(source, target)
                        self.assertTrue(main.exists())
                    original_replace = r.os.replace
                    mocks = [patch.object(r, 'TX', tx), patch.object(r, 'NGINX', main), patch.object(r, 'CONFIG_PATHS', configs),
                             patch.object(r, 'load', return_value=journal), patch.object(r, 'protected', return_value={}),
                             patch.object(r, 'database', return_value={'schema': 'same'}), patch.object(r, 'idle', return_value={}),
                             patch.object(r.e, 'trusted', side_effect=lambda p, *args: Path(p)),
                             patch.object(r.e, 'release_tree'), patch.object(r.e, 'deps', return_value='frozen'),
                             patch.object(r.e, 'current', side_effect=lambda: current[0]),
                             patch.object(r.e, 'switch', side_effect=lambda old, new, label: current.__setitem__(0, new)),
                             patch.object(r, 'stop', side_effect=lambda unit: commands.append(('stop', unit))),
                             patch.object(r.e, 'run', side_effect=lambda cmd: commands.append(tuple(cmd))),
                             patch.object(r, 'write_phase', side_effect=lambda j, phase: j.__setitem__('phase', phase)),
                             patch.object(r, 'health', return_value={}), patch.object(r.os, 'replace', side_effect=replace),
                             patch('builtins.print')]
                    with ExitStack() as stack:
                        for mock in mocks:
                            stack.enter_context(mock)
                        r.rollback('unused')
                    self.assertEqual(journal['phase'], 'rolled_back')
                    self.assertEqual(main.read_bytes(), b'old main')
                    self.assertEqual(r.e.metadata(main), before[str(main)])
                    self.assertTrue(all(not p.exists() for p in configs[1:]))
                    self.assertEqual(current[0], r.OLD)
                    self.assertEqual(commands[:2], [('stop', 'emberstage.service'), ('stop', 'nginx.service')])

    def test_finalize_does_not_require_online_row_equality(self):
        journal = {'phase': 'awaiting_finalize'}
        with patch.object(r, 'load', return_value=journal), patch.object(r, 'health', return_value={'release': 'new'}), \
                patch.object(r, 'write_phase') as phase, patch('builtins.print'):
            r.finalize('unused')
        phase.assert_called_once_with(journal, 'finalized')

    def test_database_inspection_runs_only_as_service_identity(self):
        with patch.object(r.e, 'identity'), patch.object(r.e, 'run', return_value=b'{"schema":"same","activity":{}}') as run:
            r.database()
        argv = run.call_args.args[0]
        self.assertEqual(argv[:5], ['/usr/bin/setpriv', '--reuid=999', '--regid=988', '--clear-groups', '--no-new-privs'])
        self.assertIn('mode=ro', r.DB_SCRIPT)
        self.assertIn('PRAGMA query_only=ON', r.DB_SCRIPT)


if __name__ == '__main__':
    unittest.main()
