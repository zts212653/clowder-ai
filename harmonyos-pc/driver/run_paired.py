# SPDX-License-Identifier: MIT
"""Only the shared pairing guards and signal lifetime used by the member driver."""
from contextlib import contextmanager, ExitStack
import hashlib
import os
from pathlib import Path
import re
import signal
import stat

import start_linux_lab as sl


def require(ok):
    if not ok:
        raise sl.LabError("paired workbench check failed")


def check_gateway(pinned=None):
    """An adjacent digest guards against bundle mix-ups, not publisher identity."""
    binary = Path(__file__).absolute().parent / "bin" / "pcpair"
    checksum = binary.with_suffix(".sha256")
    sl._reject_symlink_components(binary.parent)
    identity = sl._identity(sl._bundle_file(binary))
    require(os.access(binary, os.X_OK))
    stamp = sl._identity(sl._bundle_file(checksum))
    with open(checksum, "rb", opener=sl._open_bundle_file) as stream:
        require(sl._identity(os.fstat(stream.fileno())) == stamp)
        line = stream.read(1025)
    require(len(line) <= 1024 and re.fullmatch(rb"[a-fA-F0-9]{64}(?:[ \t]+[^\r\n]*)?\r?\n?", line))
    digest = line[:64].lower()
    bundle = sl.BundledCLI(binary, digest, identity)
    require(pinned is None or bundle == pinned)
    actual = hashlib.sha256()
    with open(binary, "rb", opener=sl._open_bundle_file) as stream:
        require(sl._identity(os.fstat(stream.fileno())) == identity)
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            actual.update(chunk)
    sl._reject_symlink_components(binary.parent)
    require(sl._identity(sl._bundle_file(binary)) == identity)
    require(actual.hexdigest().encode("ascii") == digest)
    return bundle


def private(path, mode, kind):
    st = path.lstat()
    require(kind(st.st_mode) and stat.S_IMODE(st.st_mode) == mode and st.st_uid == os.geteuid())
    require(path.is_absolute() and path.resolve() == path)
    return st


@contextmanager
def protect_cleanup():
    """Keep handlers active until cleanup has finished."""
    pending = []

    def remember(signum, _frame):
        if not pending:
            pending.append(signum)

    def check():
        if pending:
            raise sl.LabInterrupted(pending[0])

    with ExitStack() as saved:
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            previous = signal.signal(sig, remember)
            saved.callback(signal.signal, sig, previous)
        yield check
        check()
