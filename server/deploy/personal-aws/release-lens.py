#!/usr/bin/env python3
"""One bounded Lens overlay transaction; not a reusable deployment framework."""
import argparse
from contextlib import closing, contextmanager
from dataclasses import dataclass
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sqlite3
import stat
import subprocess
import time
import urllib.error
import urllib.request

OLD_RELEASE = "f90192aadce02f7fd6387bb7e3cee62f8f0c46e90316811cd00cc39e928995d1"
OLD_MANIFEST_SHA256 = "bae34dd4e6bcb2c69d2f2c712cbcbdf76e1468b9142589b6b00b72197a862091"
OLD_CAMERA_SHA256 = "af38a03caff59684fdcc5ed7652b75f0cb715b31abb57ac7f4c34cb454005907"
NEW_CAMERA_SHA256 = "c786de60ace65553da8b0cb66de9a04c4705e82bfc86e59d22ec1af558233053"
OVERLAY = "server/src/camera-rooms.js"
MANIFEST_ENTRIES = 63
INSTANCE, ACCOUNT, REGION = "i-0c84a5d8668e47d8b", "962379336291", "us-east-1"
NODE = "/opt/node-v24.22.3-linux-x64/bin/node"
ENTRYPOINT = "src/index.js"
SMOKE = "/usr/local/lib/emberstage/smoke-lens.mjs"
SMOKE_SHA256 = "6732273d13a6147a106f3a7d0969562f98f5fb92196b0ed735d3b5bee9fc7d98"
BACKUP = "/usr/local/sbin/emberstage-backup"
NODE_SHA256 = "a7ec1b37e6ff9d187e4198c5b6df9a4eb1c74dd31804fb3bac55cc4ceca1ac01"
BACKUP_SHA256 = "241c3c29c58f29855c8f14ca107db1136329137a7f4ad7bed5a1ec1fdb36e8dd"
LOCK = "/run/emberstage-static-release.lock"
DB = "/var/lib/emberstage/emberstage.db"
BACKUP_DIR = "/var/backups/emberstage"
PROTECTED = (
    "/etc/emberstage/runtime.env", "/etc/nginx/nginx.conf",
    "/etc/nginx/emberstage-tls.conf", "/etc/systemd/system/emberstage.service",
    "/etc/nginx/emberstage-live-tls.conf",
    "/etc/systemd/system/emberstage.service.d/ses.conf",
    "/etc/systemd/system/emberstage-backup.service",
    "/etc/systemd/system/emberstage-backup.timer",
)


def digest(value):
    return hashlib.sha256(value).hexdigest()


def new_manifest_digest(old):
    result = dict(old)
    result[OVERLAY] = NEW_CAMERA_SHA256
    data = "".join(f"{h}  {n}\n" for n, h in sorted(result.items())).encode()
    return digest(data)


def safe(path):
    path = Path(path).absolute()
    if any(part.is_symlink() for part in (path, *path.parents)):
        raise RuntimeError("LENS_UNSAFE_PATH")
    return path


def regular(path, owner=0, mode=0o022, links=1):
    path = safe(path)
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != owner or info.st_nlink != links:
        raise RuntimeError("LENS_UNSAFE_FILE")
    if info.st_mode & mode:
        raise RuntimeError("LENS_UNSAFE_MODE")
    return info


def directory(path, owner=0):
    path = safe(path)
    info = path.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != owner or info.st_mode & 0o077:
        raise RuntimeError("LENS_UNSAFE_DIRECTORY")
    return info


def manifest(data):
    result = {}
    for line in data.decode().splitlines():
        fields = line.split("  ", 1)
        if len(fields) != 2 or not re.fullmatch(r"[a-f0-9]{64}", fields[0]):
            raise RuntimeError("LENS_MANIFEST_INVALID")
        name = fields[1]
        if Path(name).is_absolute() or ".." in Path(name).parts or name in result:
            raise RuntimeError("LENS_MANIFEST_INVALID")
        result[name] = fields[0]
    if len(result) != MANIFEST_ENTRIES:
        raise RuntimeError("LENS_MANIFEST_COUNT")
    return result


def pinned_manifest(data):
    if digest(data) != OLD_MANIFEST_SHA256:
        raise RuntimeError("LENS_OLD_MANIFEST_DRIFT")
    return manifest(data)


def inventory(root, owner=0):
    root = safe(root)
    regular(root, owner, mode=0o022, links=None) if root.is_file() else None
    result = []
    for path in sorted(root.rglob("*")):
        info = path.lstat()
        if info.st_uid != owner or info.st_mode & 0o022 or stat.S_ISLNK(info.st_mode):
            raise RuntimeError("LENS_INVENTORY_UNSAFE")
        if stat.S_ISDIR(info.st_mode):
            result.append([str(path.relative_to(root)), "dir", stat.S_IMODE(info.st_mode), None])
        elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            result.append([str(path.relative_to(root)), "file", stat.S_IMODE(info.st_mode),
                           digest(path.read_bytes())])
        else:
            raise RuntimeError("LENS_INVENTORY_ENTRY")
    return result


def dependency_inventory(release, owner=0):
    return inventory(safe(release) / "server/node_modules", owner)


def dependency_digest(entries):
    return digest(json.dumps(entries, sort_keys=True, separators=(",", ":")).encode())


def release_files(root, owner=0):
    root = safe(root)
    result = set()
    for path in root.rglob("*"):
        info = path.lstat()
        if info.st_uid != owner or info.st_mode & 0o022 or stat.S_ISLNK(info.st_mode):
            raise RuntimeError("LENS_RELEASE_TREE_UNSAFE")
        if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
            result.add(str(path.relative_to(root)))
        elif not stat.S_ISDIR(info.st_mode):
            raise RuntimeError("LENS_RELEASE_ENTRY")
    return result


def db_state(path=DB):
    info = regular(path, 999, mode=0o077, links=1)
    with closing(sqlite3.connect(f"file:{path}?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA integrity_check").fetchone() != ("ok",):
            raise RuntimeError("LENS_DATABASE_INTEGRITY")
    return [info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode]


def protected_state(paths=PROTECTED):
    result = {}
    for raw in paths:
        info = regular(raw, 0, mode=0o077 if raw == "/etc/emberstage/runtime.env" else 0o022, links=1)
        result[raw] = [info.st_dev, info.st_ino, info.st_uid, info.st_gid,
                       info.st_mode, digest(Path(raw).read_bytes())]
    return result


def acquire_lock(path=LOCK, owner=0):
    path = Path(path)
    safe(path.parent)
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    info = os.fstat(fd)
    if info.st_uid != owner or info.st_nlink != 1 or not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
        os.close(fd)
        raise RuntimeError("LENS_LOCK_UNSAFE")
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BaseException:
        os.close(fd)
        raise RuntimeError("LENS_LOCK_BUSY")
    os.fchmod(fd, 0o600)
    return fd


def record(path, state):
    path = safe(path)
    if not path.parent.is_dir() or path.parent.stat().st_uid != 0 or path.parent.stat().st_mode & 0o077:
        raise RuntimeError("LENS_JOURNAL_DIR")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    os.close(fd)
    temp = safe(path.with_name(path.name + ".tmp"))
    if temp.exists() or temp.is_symlink():
        raise RuntimeError("LENS_JOURNAL_TEMP_EXISTS")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        data = (json.dumps(state, sort_keys=True) + "\n").encode()
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(temp, path)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def update_record(path, state):
    with blocked_stop_signals():
        temp = safe(path.with_name(path.name + ".tmp"))
        if temp.exists() or temp.is_symlink():
            raise RuntimeError("LENS_JOURNAL_TEMP_EXISTS")
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write((json.dumps(state, sort_keys=True) + "\n").encode())
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temp, path)
            directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            # Only this exclusive creation is owned; an existing temp is never removed.
            if temp.exists():
                temp.unlink()


@contextmanager
def blocked_stop_signals():
    previous = signal.pthread_sigmask(signal.SIG_BLOCK,
        {signal.SIGTERM, signal.SIGINT, signal.SIGHUP})
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, previous)


def create_record(path, state):
    path = safe(path)
    if not path.parent.is_dir():
        raise RuntimeError("LENS_JOURNAL_DIR")
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        os.write(fd, (json.dumps(state, sort_keys=True) + "\n").encode())
        os.fsync(fd)
    finally:
        os.close(fd)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def command(argv, timeout=60, expected=None):
    result = subprocess.run(argv, capture_output=True, timeout=timeout)
    if result.returncode or expected is not None and result.stdout != expected:
        raise RuntimeError("LENS_COMMAND_FAILED")
    return result


def verify_overlay(path):
    regular(path, os.geteuid(), mode=0o022, links=1)
    if digest(Path(path).read_bytes()) != NEW_CAMERA_SHA256:
        raise RuntimeError("LENS_OVERLAY_HASH")
    return Path(path)


def copy_overlay(source, target):
    destination = safe(Path(target) / OVERLAY)
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, destination)
    destination.chmod(0o644)
    if digest(destination.read_bytes()) != NEW_CAMERA_SHA256:
        raise RuntimeError("LENS_OVERLAY_HASH")


def instance_identity():
    request = urllib.request.Request("http://169.254.169.254/latest/api/token", method="PUT",
        headers={"X-aws-ec2-metadata-token-ttl-seconds": "60"})
    with urllib.request.urlopen(request, timeout=10) as response:
        token = response.read().decode()
    request = urllib.request.Request("http://169.254.169.254/latest/dynamic/instance-identity/document",
        headers={"X-aws-ec2-metadata-token": token})
    with urllib.request.urlopen(request, timeout=10) as response:
        identity = json.load(response)
    if (identity.get("instanceId"), identity.get("accountId"), identity.get("region")) != (
            INSTANCE, ACCOUNT, REGION):
        raise RuntimeError("LENS_INSTANCE_BINDING")


def readiness_contract():
    result = {}
    for path in ("/api/auth/config", "/api/billing/plan"):
        for _ in range(40):
            try:
                with urllib.request.urlopen("http://127.0.0.1:3000" + path, timeout=2) as response:
                    if response.status == 200:
                        result[path] = digest(json.dumps(json.load(response),
                            sort_keys=True, separators=(",", ":")).encode())
                        break
            except (OSError, urllib.error.URLError, ValueError):
                time.sleep(.25)
        if path not in result:
            raise RuntimeError("LENS_READINESS")
    return result


def verify_runtime_files(backup_hash):
    for path, expected in ((NODE, NODE_SHA256), (SMOKE, SMOKE_SHA256), (BACKUP, BACKUP_SHA256)):
        info = regular(path, 0, mode=0o022, links=1)
        if expected and digest(Path(path).read_bytes()) != expected:
            raise RuntimeError("LENS_RUNTIME_HASH")
    if backup_hash != BACKUP_SHA256:
        raise RuntimeError("LENS_BACKUP_HASH_BINDING")


def backup_snapshot(before, backup_dir=BACKUP_DIR, backup_path=BACKUP, owner=0, run=command):
    directory(backup_dir, owner)
    result = run([backup_path], expected=b"EMBERSTAGE_BACKUP_VERIFIED\n")
    after = {}
    for path in Path(backup_dir).iterdir():
        if path.name not in before:
            if path.suffix != ".db":
                raise RuntimeError("LENS_BACKUP_ARTIFACT")
            info = regular(path, owner, mode=0o077, links=1)
            with closing(sqlite3.connect(f"file:{path}?mode=ro", uri=True)) as db:
                if db.execute("PRAGMA integrity_check").fetchone() != ("ok",):
                    raise RuntimeError("LENS_BACKUP_INTEGRITY")
            after[path.name] = [info.st_size, digest(path.read_bytes())]
    if len(after) != 1:
        raise RuntimeError("LENS_BACKUP_ARTIFACT")
    return after


def cutover(state, journal, switch, restart, health, rollback, rollback_health,
            switched=lambda: True):
    state["phase"] = "rollback_armed"
    update_record(journal, state)
    try:
        switch()
        state["phase"] = "new_code_current"
        update_record(journal, state)
        restart()
        health()
        state["phase"] = "committed_protected_state_preserved"
        try:
            update_record(journal, state)
        except BaseException:
            state["phase"] = "healthy_commit_record_failed_reconcile_required"
            print("EMBERSTAGE_LENS_RECONCILE_REQUIRED")
            raise
    except BaseException:
        with blocked_stop_signals():
            if state.get("phase") == "healthy_commit_record_failed_reconcile_required":
                raise
            try:
                did_switch = switched()
            except BaseException:
                state["phase"] = "rollback_block_reconcile_required"
                update_record(journal, state)
                print("EMBERSTAGE_LENS_ROLLBACK_BLOCK_RECONCILE_REQUIRED")
                raise
            if not did_switch:
                state["phase"] = "switch_failed_before_replace"
                try:
                    update_record(journal, state)
                finally:
                    raise
            try:
                rollback()
                restart()
                rollback_health()
                state["phase"] = "rolled_back_old_code_live_db_retained"
                update_record(journal, state)
                print("EMBERSTAGE_LENS_ROLLED_BACK_CODE_ONLY")
            except BaseException:
                state["phase"] = "rollback_block_reconcile_required"
                try:
                    update_record(journal, state)
                finally:
                    print("EMBERSTAGE_LENS_ROLLBACK_BLOCK_RECONCILE_REQUIRED")
        raise


def execute(args, context=None):
    context = context or {}
    root = safe(context.get("root", "/opt/emberstage"))
    owner = context.get("owner", 0)
    run = context.get("command", command)
    identity = context.get("identity", instance_identity)
    health_contract = context.get("readiness", readiness_contract)
    read_protected = context.get("protected_reader", lambda: {} if context.get("synthetic")
        else protected_state(context.get("protected", PROTECTED)))
    read_database = context.get("database_reader", lambda: {} if context.get("synthetic")
        else db_state(context.get("db", DB)))
    runtime_check = context.get("runtime_check", lambda release: None if context.get("synthetic")
        else service_runtime(release, run))
    lock_path = context.get("lock", LOCK)
    if os.geteuid() != 0 and not context.get("synthetic"):
        raise RuntimeError("LENS_ROOT_REQUIRED")
    lock_fd = acquire_lock(lock_path, owner)
    old = target = journal = None
    state = {}
    previous = {signal.SIGTERM: signal.getsignal(signal.SIGTERM),
                signal.SIGINT: signal.getsignal(signal.SIGINT),
                signal.SIGHUP: signal.getsignal(signal.SIGHUP)}
    def stop(_signum, _frame):
        raise RuntimeError("LENS_SIGNAL_CONTAINMENT")
    for sig in previous:
        signal.signal(sig, stop)
    try:
        identity()
        verify_runtime_files(getattr(args, "backup_sha256", "")) if not context.get("synthetic") else None
        current = root / "current"
        if not current.is_symlink() or os.readlink(current) != f"releases/{OLD_RELEASE}":
            raise RuntimeError("LENS_CURRENT_DRIFT")
        old = safe(root / "releases" / OLD_RELEASE)
        old_manifest = pinned_manifest((old / "SHA256SUMS").read_bytes())
        if old_manifest[OVERLAY] != OLD_CAMERA_SHA256 or digest((old / OVERLAY).read_bytes()) != OLD_CAMERA_SHA256:
            raise RuntimeError("LENS_OLD_SOURCE_DRIFT")
        old_deps = dependency_inventory(old, owner)
        expected = set(old_manifest) | {"SHA256SUMS"} | {
            "server/node_modules/" + x[0] for x in old_deps if x[1] == "file"}
        if release_files(old, owner) != expected:
            raise RuntimeError("LENS_UNEXPECTED_RELEASE_FILE")
        protected = read_protected()
        database = read_database()
        runtime_check(old)
        readiness = health_contract()
        new = new_manifest_digest(old_manifest)
        if getattr(args, "new_release", None) not in (None, new):
            raise RuntimeError("LENS_RELEASE_BINDING")
        journal_dir = safe(context.get("journal_dir", "/var/backups/emberstage"))
        directory(journal_dir, owner)
        journal = journal_dir / ("lens-release-" + new + ".json")
        if journal.exists() or journal.is_symlink() or (journal.with_name(journal.name + ".tmp")).exists():
            raise RuntimeError("LENS_REPLAY_REQUIRED_RECONCILE")
        backup_dir = context.get("backup_dir", BACKUP_DIR)
        backup_path = context.get("backup_path", BACKUP)
        state = {"old_release": OLD_RELEASE, "new_release": new, "phase": "validated",
                 "database_identity": database, "protected": protected,
                 "readiness_contract": readiness,
                 "dependency_digest": dependency_digest(old_deps)}
        # Exclusive create writes the initial state; no empty journal exists.
        create_record(journal, state)
        before_backups = {p.name for p in Path(backup_dir).iterdir()}
        state["backup_artifact"] = backup_snapshot(before_backups, backup_dir, backup_path, owner, run)
        state["phase"] = "backup_verified"
        update_record(journal, state)
        target = safe(root / "releases" / new)
        if target.exists():
            raise RuntimeError("LENS_TARGET_EXISTS")
        target.mkdir(mode=0o755)
        shutil.copytree(old, target, symlinks=False, copy_function=shutil.copy2, dirs_exist_ok=True)
        copy_overlay(verify_overlay(Path(args.overlay)), target)
        if dependency_inventory(target, owner) != old_deps or release_files(target, owner) != expected:
            raise RuntimeError("LENS_STAGED_INVENTORY")
        final = dict(old_manifest)
        final[OVERLAY] = NEW_CAMERA_SHA256
        if any(digest((target / n).read_bytes()) != h for n, h in final.items()):
            raise RuntimeError("LENS_STAGED_MANIFEST")
        (target / "SHA256SUMS").write_text("".join(f"{h}  {n}\n" for n, h in sorted(final.items())))
        for path in target.rglob("*"):
            if path.is_file():
                with path.open("rb") as stream:
                    os.fsync(stream.fileno())
        state["new_manifest_sha256"] = new
        smoke = context.get("smoke", lambda: run_smoke(new, target, old))
        smoke()
        if dependency_inventory(target, owner) != old_deps or release_files(target, owner) != expected:
            raise RuntimeError("LENS_PRE_SWITCH_INVENTORY")
        if read_protected() != protected or read_database() != database:
            raise RuntimeError("LENS_PRE_SWITCH_PRESERVATION")
        def restart():
            run(["systemctl", "restart", "emberstage"])
            run(["systemctl", "is-active", "emberstage"])
        def healthy(release=target, hashes=final):
            if health_contract() != readiness:
                raise RuntimeError("LENS_POSTRESTART_READINESS")
            if run(["systemctl", "is-active", "emberstage"]).stdout != b"active\n":
                raise RuntimeError("LENS_SERVICE_HEALTH")
            runtime_check(release)
            if read_protected() != protected or read_database() != database:
                raise RuntimeError("LENS_POSTRESTART_PRESERVATION")
            if dependency_inventory(release, owner) != old_deps or release_files(release, owner) != expected:
                raise RuntimeError("LENS_POSTRESTART_INVENTORY")
            if any(digest((release / n).read_bytes()) != h for n, h in hashes.items()):
                raise RuntimeError("LENS_POSTRESTART_SOURCE")
            expected_manifest = OLD_MANIFEST_SHA256 if release == old else new
            if digest((release / "SHA256SUMS").read_bytes()) != expected_manifest:
                raise RuntimeError("LENS_POSTRESTART_MANIFEST")
        def old_healthy():
            healthy(old, old_manifest)
        cutover(state, journal, lambda: atomic_current(root, new, ".lens-current-" + new),
                restart, healthy, lambda: atomic_current(root, OLD_RELEASE, ".lens-rollback-" + new),
                old_healthy,
                lambda: (root / "current").is_symlink() and
                os.readlink(root / "current") == "releases/" + new)
        print("EMBERSTAGE_LENS_SOURCE_EXACT")
        print("EMBERSTAGE_LENS_ISOLATED_SMOKE_VERIFIED")
        print("EMBERSTAGE_LENS_DB_SECRET_CONFIG_PRESERVED")
        print("EMBERSTAGE_LENS_COMMITTED")
    except BaseException:
        if state.get("phase") in {None, "validated", "backup_verified", "switch_failed_before_replace"}:
            print("EMBERSTAGE_LENS_FAILED_BEFORE_SWITCH")
        raise
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
        os.close(lock_fd)


def service_runtime(release, run=command):
    fields = dict(line.split("=", 1) for line in run([
        "systemctl", "show", "emberstage.service", "-p", "ActiveState", "-p", "SubState",
        "-p", "MainPID", "-p", "NRestarts"]).stdout.decode().splitlines())
    if fields.get("ActiveState") != "active" or fields.get("SubState") != "running" or fields.get("NRestarts") != "0":
        raise RuntimeError("LENS_SERVICE_RUNTIME")
    pid = int(fields.get("MainPID", "0"))
    if pid <= 1 or os.readlink(f"/proc/{pid}/cwd") != str(release / "server"):
        raise RuntimeError("LENS_LOADED_RELEASE")
    if os.readlink(f"/proc/{pid}/exe") != NODE or ENTRYPOINT.encode() not in Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0"):
        raise RuntimeError("LENS_LOADED_ENTRYPOINT")


def atomic_current(root, release, label):
    with blocked_stop_signals():
        link = safe(Path(root) / label)
        if link.exists() or link.is_symlink():
            raise RuntimeError("LENS_SWITCH_TEMP_EXISTS")
        os.symlink("releases/" + release, link)
        os.replace(link, Path(root) / "current")
        fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def smoke_unit_state(unit):
    result = subprocess.run(["systemctl", "show", unit, "-p", "LoadState", "-p", "ActiveState",
                             "-p", "MainPID", "-p", "ControlPID"], capture_output=True, timeout=10)
    fields = dict(line.split("=", 1) for line in result.stdout.decode().splitlines())
    if set(fields) != {"LoadState", "ActiveState", "MainPID", "ControlPID"}:
        raise RuntimeError("LENS_SMOKE_STATE_UNKNOWN")
    if result.returncode and fields["LoadState"] != "not-found":
        raise RuntimeError("LENS_SMOKE_STATE_UNKNOWN")
    return fields


def run_smoke(new, target, old):
    unit = "emberstage-lens-" + new
    # A pre-existing unit is never stopped or adopted.
    state = smoke_unit_state(unit)
    if state != {"LoadState": "not-found", "ActiveState": "inactive", "MainPID": "0", "ControlPID": "0"}:
        raise RuntimeError("LENS_SMOKE_UNIT_EXISTS")
    run = [
        "systemd-run", "--quiet", "--wait", "--pipe", "--collect",
        "--unit=" + unit, "--property=DynamicUser=yes",
        "--property=RuntimeDirectory=emberstage-lens-" + new,
        "--property=RuntimeDirectoryMode=0700", "--property=RuntimeMaxSec=90s",
        "--property=TimeoutStopSec=10s", "--property=KillMode=control-group",
        "--property=CapabilityBoundingSet=", "--property=RestrictSUIDSGID=yes",
        "--property=NoNewPrivileges=yes", "--property=PrivateNetwork=yes",
        "--property=PrivateTmp=yes", "--property=PrivateDevices=yes",
        "--property=ProtectSystem=strict", "--property=ProtectHome=yes",
        "--property=ProtectProc=invisible", "--property=ProcSubset=pid",
        "--property=InaccessiblePaths=/etc/emberstage",
        "--property=InaccessiblePaths=/var/lib/emberstage",
        "--property=InaccessiblePaths=/var/backups/emberstage",
        "--property=InaccessiblePaths=/opt/emberstage/current",
        "--property=InaccessiblePaths=" + str(old),
        NODE, SMOKE, "--runtime-root", str(target), "--smoke-root",
        "/run/emberstage-lens-" + new, "--entrypoint", ENTRYPOINT,
        "--production-uid", "999",
    ]
    try:
        result = command(run, timeout=120)
        if result.stdout != b"EMBERSTAGE_LENS_ISOLATED_SMOKE_VERIFIED\n":
            raise RuntimeError("LENS_SMOKE_MARKER")
    finally:
        with blocked_stop_signals():
            state = smoke_unit_state(unit)
            if state["ActiveState"] not in {"inactive", "failed"} or state["MainPID"] != "0" or state["ControlPID"] != "0":
                command(["systemctl", "stop", unit], timeout=20)
            state = smoke_unit_state(unit)
            if state["ActiveState"] not in {"inactive", "failed"} or state["MainPID"] != "0" or state["ControlPID"] != "0":
                raise RuntimeError("LENS_SMOKE_ORPHAN")


def reconcile(path, context=None):
    """Read-only reconciliation; validates durable phase and current identity."""
    path = safe(path)
    regular(path, (context or {}).get("owner", 0), mode=0o077, links=1)
    state = json.loads(path.read_text())
    if state.get("phase") not in {"validated", "backup_verified", "rollback_armed",
        "new_code_current", "committed_protected_state_preserved",
        "rolled_back_old_code_live_db_retained", "rollback_block_reconcile_required",
        "switch_failed_before_replace", "healthy_commit_record_failed_reconcile_required"}:
        raise RuntimeError("LENS_JOURNAL_AMBIGUOUS")
    return state


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--reconcile", type=Path)
    parser.add_argument("--overlay", type=Path)
    parser.add_argument("--new-release")
    parser.add_argument("--backup-sha256", required=False)
    args = parser.parse_args()
    try:
        if args.reconcile:
            print("EMBERSTAGE_LENS_RECONCILIATION_REQUIRED")
            reconcile(args.reconcile)
            return 0
        if not args.execute or not args.overlay:
            print("EMBERSTAGE_LENS_DRY_RUN_ONLY")
            return 0
        if not args.backup_sha256 or not re.fullmatch(r"[a-f0-9]{64}", args.backup_sha256):
            raise RuntimeError("LENS_BACKUP_HASH_BINDING_REQUIRED")
        execute(args)
        return 0
    except BaseException:
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
