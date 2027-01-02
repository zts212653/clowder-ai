# SPDX-License-Identifier: MIT
"""Filesystem checks and process cleanup shared with the offline lab."""
from __future__ import annotations
from dataclasses import dataclass
import os
from pathlib import Path
import signal
import stat
import subprocess as sp
from typing import Any


class LabError(RuntimeError):
    """A safe, expected launcher failure suitable for showing to the user."""


class LabInterrupted(LabError):
    """A startup interrupt while this launcher still owned its child processes."""

    def __init__(self, signum: int):
        self.signum = signum
        self.signal_name = _signal_name(signum)
        super().__init__(
            f"启动过程收到 {self.signal_name}；已停止本脚本启动的子进程，未触碰其他进程。"
        )


def _signal_name(signum: int) -> str:
    try:
        return signal.Signals(signum).name
    except (ValueError, AttributeError):
        return str(signum)


def _reject_symlink_components(path: Path, label: str = "隔离目录") -> None:
    """Reject if the path or any existing ancestor is a symbolic link."""
    parts = path.parts
    if not parts:
        return
    current = Path(parts[0])
    for part in parts[1:]:
        current = current / part
        try:
            st = os.lstat(current)
        except FileNotFoundError:
            return
        except OSError as exc:
            raise LabError(f"无法检查路径组件 {current}: {exc}") from exc
        if stat.S_ISLNK(st.st_mode):
            raise LabError(f"{label}路径包含符号链接，已拒绝且未做任何修改: {current}")


def _identity(st: os.stat_result) -> tuple[int, int]:
    return (int(st.st_dev), int(st.st_ino))


@dataclass(frozen=True)
class BundledCLI:
    path: Path
    digest: bytes
    identity: tuple[int, int]


def _bundle_file(path: Path) -> os.stat_result:
    st = path.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
        raise LabError(f"随包文件必须是独立普通文件，不能是链接或特殊文件: {path}")
    return st


def _open_bundle_file(path: str, flags: int) -> int:
    return os.open(path, flags | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))


class Lab:
    @staticmethod
    def _stop_owned_process(proc: sp.Popen[Any] | None, timeout: float) -> bool:
        """Stop and reap one process this launcher created; never touch others."""
        if proc is None:
            return False
        forced = False
        try:
            if proc.poll() is None:
                try:
                    if os.name == "posix":
                        os.kill(proc.pid, signal.SIGTERM)
                    else:
                        proc.terminate()
                except ProcessLookupError:
                    pass
                except OSError:
                    try:
                        proc.terminate()
                    except OSError:
                        pass
                try:
                    proc.wait(timeout=timeout)
                except sp.TimeoutExpired:
                    forced = True
                    try:
                        proc.kill()
                    except OSError:
                        pass
                    try:
                        proc.wait(timeout=5)
                    except sp.TimeoutExpired:
                        pass
        except Exception:
            pass
        return forced
