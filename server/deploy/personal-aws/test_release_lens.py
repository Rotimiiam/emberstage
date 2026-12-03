import hashlib
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import signal
import stat
import tempfile
import types
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).with_name("release-lens.py")
SPEC = importlib.util.spec_from_file_location("release_lens_under_test", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class LensExecuteTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=Path.cwd())
        self.root = Path(self.tmp.name)
        self.releases = self.root / "releases"
        self.old = self.releases / "old"
        self.releases.mkdir()
        (self.old / "server/src").mkdir(parents=True)
        (self.old / "server/node_modules/pkg").mkdir(parents=True)
        (self.old / "server/node_modules/pkg/index.js").write_text("dependency")
        self.overlay = self.root / "camera-rooms.js"
        self.overlay.write_text("new camera module")
        old_names = [f"file-{i}" for i in range(62)] + [MODULE.OVERLAY]
        old_payload = {}
        for name in old_names:
            path = self.old / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text("old camera" if name == MODULE.OVERLAY else name)
            old_payload[name] = hashlib.sha256(path.read_bytes()).hexdigest()
        manifest = "".join(f"{h}  {n}\n" for n, h in sorted(old_payload.items())).encode()
        (self.old / "SHA256SUMS").write_bytes(manifest)
        (self.old / "server/node_modules/pkg/index.js").chmod(0o644)
        os.symlink("releases/old", self.root / "current")
        self.old_manifest_hash = hashlib.sha256(manifest).hexdigest()
        self.old_camera_hash = old_payload[MODULE.OVERLAY]
        self.new_camera_hash = hashlib.sha256(self.overlay.read_bytes()).hexdigest()
        MODULE.OLD_RELEASE = "old"
        MODULE.OLD_MANIFEST_SHA256 = self.old_manifest_hash
        MODULE.OLD_CAMERA_SHA256 = self.old_camera_hash
        MODULE.NEW_CAMERA_SHA256 = self.new_camera_hash
        MODULE.MANIFEST_ENTRIES = 63
        self.backups = self.root / "backups"
        self.backups.mkdir(mode=0o700)
        self.lock = self.root / "release.lock"
        self.journal = self.root / "journal"
        self.journal.mkdir(mode=0o700)
        self.new_backup = self.backups / "verified.db"

    def tearDown(self):
        self.tmp.cleanup()

    def fake_run(self, argv, timeout=60, expected=None):
        if argv[0] == "backup":
            with contextlib.closing(sqlite3.connect(self.new_backup)) as db:
                db.execute("create table proof (id integer)")
                db.commit()
            self.new_backup.chmod(0o600)
            output = b"EMBERSTAGE_BACKUP_VERIFIED\n"
        elif argv[:2] == ["systemctl", "is-active"]:
            output = b"active\n"
        else:
            output = b""
        if expected is not None:
            self.assertEqual(output, expected)
        return types.SimpleNamespace(returncode=0, stdout=output, stderr=b"")

    def context(self, smoke=lambda: None):
        return {
            "root": self.root, "owner": os.geteuid(), "lock": self.lock,
            "journal_dir": self.journal, "backup_dir": self.backups,
            "backup_path": "backup", "command": self.fake_run,
            "identity": lambda: None, "readiness": lambda: {"auth": "a", "billing": "b"},
            "smoke": smoke, "synthetic": True,
        }

    def args(self):
        return types.SimpleNamespace(overlay=self.overlay, new_release=None,
                                     backup_sha256="0" * 64)

    def test_real_execute_reaches_commit_and_preserves_owned_tree(self):
        MODULE.execute(self.args(), self.context())
        current = self.root / "current"
        self.assertEqual(os.readlink(current), "releases/" + MODULE.new_manifest_digest(
            MODULE.pinned_manifest((self.old / "SHA256SUMS").read_bytes())))
        journal = next(self.journal.glob("*.json"))
        self.assertEqual(json.loads(journal.read_text())["phase"],
                         "committed_protected_state_preserved")

    def test_backup_failure_stops_before_stage_or_switch(self):
        def fail(*_args, **_kwargs):
            raise RuntimeError("backup")
        with self.assertRaisesRegex(RuntimeError, "backup"):
            MODULE.execute(self.args(), {**self.context(), "command": fail})
        self.assertEqual(os.readlink(self.root / "current"), "releases/old")
        self.assertEqual(list(self.releases.iterdir()), [self.old])

    def test_production_shared_backup_journal_directory_commits(self):
        MODULE.execute(self.args(), {**self.context(), "journal_dir": self.backups})
        journal = next(self.backups.glob("*.json"))
        state = json.loads(journal.read_text())
        self.assertEqual(state["phase"], "committed_protected_state_preserved")
        self.assertEqual(set(state["backup_artifact"]), {"verified.db"})

    def test_post_restart_preservation_failure_cannot_commit(self):
        for boundary in ("protected_reader", "database_reader"):
            with self.subTest(boundary=boundary):
                calls = 0
                def read_state():
                    nonlocal calls
                    calls += 1
                    return {"identity": "old" if calls <= 2 else "changed"}
                # A separate fixture is needed because a failed transaction consumes its journal.
                if boundary == "database_reader":
                    self.tearDown()
                    self.setUp()
                with self.assertRaisesRegex(RuntimeError, "POSTRESTART_PRESERVATION"):
                    MODULE.execute(self.args(), {**self.context(), boundary: read_state})
                state = json.loads(next(self.journal.glob("*.json")).read_text())
                self.assertEqual(state["phase"], "rollback_block_reconcile_required")
                self.assertEqual(os.readlink(self.root / "current"), "releases/old")

    def test_wrong_loaded_release_rolls_back_and_rechecks_old_runtime(self):
        checked = []
        def check(release):
            checked.append(release)
            if release != self.old:
                raise RuntimeError("LENS_LOADED_RELEASE")
        with self.assertRaisesRegex(RuntimeError, "LOADED_RELEASE"):
            MODULE.execute(self.args(), {**self.context(), "runtime_check": check})
        self.assertEqual(checked[0], self.old)
        self.assertEqual(checked[-1], self.old)
        self.assertEqual(len(checked), 3)
        self.assertEqual(json.loads(next(self.journal.glob("*.json")).read_text())["phase"],
                         "rolled_back_old_code_live_db_retained")

    def test_real_service_runtime_binds_pid_cwd_executable_and_entrypoint(self):
        fields = b"ActiveState=active\nSubState=running\nNRestarts=0\nMainPID=123\n"
        run = lambda *_args: types.SimpleNamespace(stdout=fields)
        for cwd, exe, cmd, error in (
                (str(self.old / "server"), MODULE.NODE, b"node\0src/index.js\0", None),
                ("/wrong/server", MODULE.NODE, b"node\0src/index.js\0", "LOADED_RELEASE"),
                (str(self.old / "server"), "/wrong/node", b"node\0src/index.js\0", "LOADED_ENTRYPOINT"),
                (str(self.old / "server"), MODULE.NODE, b"node\0wrong.js\0", "LOADED_ENTRYPOINT")):
            with self.subTest(error=error), patch.object(MODULE.os, "readlink", side_effect=[cwd, exe]), patch.object(Path, "read_bytes", return_value=cmd):
                if error:
                    with self.assertRaisesRegex(RuntimeError, error):
                        MODULE.service_runtime(self.old, run)
                else:
                    MODULE.service_runtime(self.old, run)

    def test_journal_write_failure_cleans_owned_temp_for_reconciliation(self):
        journal = self.journal / "write-failure.json"
        MODULE.create_record(journal, {"phase": "new_code_current"})
        with patch.object(MODULE.os, "fsync", side_effect=OSError("disk")):
            with self.assertRaises(OSError):
                MODULE.update_record(journal, {"phase": "committed_protected_state_preserved"})
        self.assertFalse(journal.with_name(journal.name + ".tmp").exists())
        MODULE.update_record(journal, {"phase": "rollback_block_reconcile_required"})
        self.assertEqual(json.loads(journal.read_text())["phase"], "rollback_block_reconcile_required")

    def test_signal_during_rollback_is_delivered_only_after_durable_result(self):
        journal = self.journal / "signal-rollback.json"
        MODULE.create_record(journal, {})
        observed = []
        previous = signal.signal(signal.SIGHUP, lambda *_: observed.append(json.loads(journal.read_text())["phase"]))
        try:
            with self.assertRaisesRegex(RuntimeError, "restart"):
                MODULE.cutover({}, journal, lambda: None,
                    lambda: (_ for _ in ()).throw(RuntimeError("restart")), lambda: None,
                    lambda: os.kill(os.getpid(), signal.SIGHUP), lambda: None)
        finally:
            signal.signal(signal.SIGHUP, previous)
        self.assertEqual(observed, ["rollback_block_reconcile_required"])

    def test_execute_healthy_journal_failure_never_reports_pre_switch(self):
        original = MODULE.update_record
        def fail_final(path, state):
            if state["phase"] == "committed_protected_state_preserved":
                raise RuntimeError("journal")
            return original(path, state)
        output = io.StringIO()
        with patch.object(MODULE, "update_record", side_effect=fail_final), contextlib.redirect_stdout(output):
            with self.assertRaisesRegex(RuntimeError, "journal"):
                MODULE.execute(self.args(), self.context())
        self.assertIn("EMBERSTAGE_LENS_RECONCILE_REQUIRED", output.getvalue())
        self.assertNotIn("FAILED_BEFORE_SWITCH", output.getvalue())
        self.assertNotEqual(os.readlink(self.root / "current"), "releases/old")

    def test_signal_at_rollback_entry_waits_for_durable_rollback(self):
        journal = self.journal / "rollback-entry.json"
        MODULE.create_record(journal, {})
        observed, events = [], []
        def switched():
            os.kill(os.getpid(), signal.SIGHUP)
            return True
        previous = signal.signal(signal.SIGHUP, lambda *_: observed.append(json.loads(journal.read_text())["phase"]))
        try:
            restart_count = 0
            def restart():
                nonlocal restart_count
                restart_count += 1
                if restart_count == 1:
                    raise RuntimeError("restart")
            with self.assertRaisesRegex(RuntimeError, "restart"):
                MODULE.cutover({}, journal, lambda: None, restart, lambda: None,
                    lambda: events.append("rollback"), lambda: None, switched)
        finally:
            signal.signal(signal.SIGHUP, previous)
        self.assertEqual(events, ["rollback"])
        self.assertEqual(observed, ["rolled_back_old_code_live_db_retained"])

    def test_unknown_switch_state_requires_reconciliation(self):
        journal = self.journal / "unknown-switch.json"
        MODULE.create_record(journal, {})
        events = []
        with self.assertRaisesRegex(RuntimeError, "unknown"):
            MODULE.cutover({}, journal, lambda: None,
                lambda: (_ for _ in ()).throw(RuntimeError("restart")), lambda: None,
                lambda: events.append("rollback"), lambda: None,
                lambda: (_ for _ in ()).throw(RuntimeError("unknown")))
        self.assertEqual(events, [])
        self.assertEqual(json.loads(journal.read_text())["phase"], "rollback_block_reconcile_required")

    def test_atomic_switch_defers_signal_until_replace_and_fsync(self):
        observed, syncs = [], []
        original_replace, original_fsync = MODULE.os.replace, MODULE.os.fsync
        def replace(source, destination):
            os.kill(os.getpid(), signal.SIGHUP)
            return original_replace(source, destination)
        def fsync(fd):
            syncs.append(True)
            return original_fsync(fd)
        previous = signal.signal(signal.SIGHUP, lambda *_: observed.append((os.readlink(self.root / "current"), bool(syncs))))
        try:
            with patch.object(MODULE.os, "replace", side_effect=replace), patch.object(MODULE.os, "fsync", side_effect=fsync):
                MODULE.atomic_current(self.root, "new", ".switch")
        finally:
            signal.signal(signal.SIGHUP, previous)
        self.assertEqual(observed, [("releases/new", True)])

    def test_post_switch_inspection_failure_never_reports_pre_switch(self):
        original_readlink = MODULE.os.readlink
        switched = False
        def readlink(path, *args, **kwargs):
            if switched and Path(path) == self.root / "current":
                raise OSError("unknown")
            return original_readlink(path, *args, **kwargs)
        def runtime(release):
            nonlocal switched
            if release != self.old:
                switched = True
                raise RuntimeError("runtime")
        output = io.StringIO()
        with patch.object(MODULE.os, "readlink", side_effect=readlink), contextlib.redirect_stdout(output):
            with self.assertRaisesRegex(OSError, "unknown"):
                MODULE.execute(self.args(), {**self.context(), "runtime_check": runtime})
        self.assertNotIn("FAILED_BEFORE_SWITCH", output.getvalue())
        self.assertIn("ROLLBACK_BLOCK_RECONCILE_REQUIRED", output.getvalue())

    def test_smoke_rejects_preexisting_transitional_or_failed_unit(self):
        for state in ("activating", "deactivating", "failed", "inactive"):
            fields = {"LoadState": "loaded", "ActiveState": state, "MainPID": "0", "ControlPID": "0"}
            with self.subTest(state=state), patch.object(MODULE, "smoke_unit_state", return_value=fields), patch.object(MODULE, "command") as run:
                with self.assertRaisesRegex(RuntimeError, "SMOKE_UNIT_EXISTS"):
                    MODULE.run_smoke("new", self.root, self.old)
                run.assert_not_called()

    def test_smoke_transition_cleanup_is_shielded_and_fully_stopped(self):
        gone = {"LoadState": "not-found", "ActiveState": "inactive", "MainPID": "0", "ControlPID": "0"}
        for active in ("activating", "deactivating"):
            observed, events = [], []
            state = {**gone, "LoadState": "loaded", "ActiveState": active, "ControlPID": "123"}
            def run(argv, timeout=60):
                if argv[0] == "systemd-run":
                    raise RuntimeError("smoke")
                self.assertEqual(argv[:2], ["systemctl", "stop"])
                self.assertGreater(timeout, 10)
                os.kill(os.getpid(), signal.SIGHUP)
                events.append("stopped")
            def read_state(_unit):
                if not events:
                    events.append("started")
                    return gone
                if events[-1] == "started":
                    return state
                events.append("verified")
                return gone
            previous = signal.signal(signal.SIGHUP, lambda *_: observed.append(events[-1]))
            try:
                with self.subTest(active=active), patch.object(MODULE, "smoke_unit_state", side_effect=read_state), patch.object(MODULE, "command", side_effect=run):
                    with self.assertRaisesRegex(RuntimeError, "smoke"):
                        MODULE.run_smoke("new", self.root, self.old)
            finally:
                signal.signal(signal.SIGHUP, previous)
            self.assertEqual(observed, ["verified"])

    def test_protected_set_includes_live_camera_tls_and_private_env(self):
        self.assertIn("/etc/nginx/emberstage-live-tls.conf", MODULE.PROTECTED)
        info = types.SimpleNamespace(st_dev=1, st_ino=2, st_uid=0, st_gid=0, st_mode=0o100600)
        with patch.object(MODULE, "regular", return_value=info) as regular, patch.object(Path, "read_bytes", return_value=b"synthetic"):
            MODULE.protected_state()
        env = next(call for call in regular.call_args_list if call.args[0] == "/etc/emberstage/runtime.env")
        self.assertEqual(env.kwargs["mode"], 0o077)

    def test_smoke_failure_stops_before_switch(self):
        with self.assertRaisesRegex(RuntimeError, "smoke"):
            MODULE.execute(self.args(), self.context(smoke=lambda: (_ for _ in ()).throw(
                RuntimeError("smoke"))))
        self.assertEqual(os.readlink(self.root / "current"), "releases/old")

    def test_duplicate_and_different_release_replay_are_rejected(self):
        args = self.args()
        args.new_release = "f" * 64
        with self.assertRaisesRegex(RuntimeError, "RELEASE_BINDING"):
            MODULE.execute(args, self.context())
        MODULE.execute(self.args(), self.context())
        with self.assertRaisesRegex(RuntimeError, "CURRENT_DRIFT|REPLAY"):
            MODULE.execute(self.args(), self.context())

    def test_lock_is_real_nonblocking_and_full_import_is_used(self):
        fd = MODULE.acquire_lock(self.lock, os.geteuid())
        try:
            with self.assertRaisesRegex(RuntimeError, "LOCK_BUSY"):
                MODULE.acquire_lock(self.lock, os.geteuid())
        finally:
            os.close(fd)

    def test_cutover_failure_and_ambiguous_rollback_are_durable(self):
        journal = self.journal / "cutover.json"
        journal.touch(mode=0o600)
        state = {}
        with self.assertRaises(RuntimeError):
            MODULE.cutover(state, journal, lambda: None,
                           lambda: (_ for _ in ()).throw(RuntimeError("restart")),
                           lambda: None, lambda: (_ for _ in ()).throw(RuntimeError("rollback")),
                           lambda: None)
        self.assertEqual(json.loads(journal.read_text())["phase"],
                         "rollback_block_reconcile_required")
        self.assertEqual(MODULE.reconcile(journal, {"owner": os.geteuid()})["phase"],
                         "rollback_block_reconcile_required")

    def test_switch_failure_before_replace_never_restarts(self):
        journal = self.journal / "no-switch.json"
        journal.touch(mode=0o600)
        events = []
        with self.assertRaises(RuntimeError):
            MODULE.cutover({}, journal, lambda: (_ for _ in ()).throw(RuntimeError("switch")),
                           lambda: events.append("restart"), lambda: None,
                           lambda: events.append("rollback"), lambda: None, lambda: False)
        self.assertEqual(events, [])
        self.assertEqual(json.loads(journal.read_text())["phase"], "switch_failed_before_replace")

    def test_healthy_commit_journal_failure_requires_reconcile_not_rollback(self):
        journal = self.journal / "commit-failure.json"
        journal.touch(mode=0o600)
        original = MODULE.update_record
        calls = []
        def fail_final(path, state):
            calls.append(state["phase"])
            if state["phase"] == "committed_protected_state_preserved":
                raise RuntimeError("journal")
            return original(path, state)
        MODULE.update_record = fail_final
        events = []
        try:
            with self.assertRaisesRegex(RuntimeError, "journal"):
                MODULE.cutover({}, journal, lambda: events.append("switch"),
                               lambda: events.append("restart"), lambda: events.append("health"),
                               lambda: events.append("rollback"), lambda: None)
        finally:
            MODULE.update_record = original
        self.assertEqual(events, ["switch", "restart", "health"])
        self.assertEqual(calls[-1], "committed_protected_state_preserved")


if __name__ == "__main__":
    unittest.main()
