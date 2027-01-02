"""Pytest workspace setup for managed Windows runs."""

from __future__ import annotations

import os
import tempfile
import uuid
from contextlib import suppress
from pathlib import Path


def _configure_workspace_temp() -> Path:
    repo_root = Path(__file__).resolve().parents[1]
    temp_root = repo_root / ".codex_tmp_pytest" / "pytest"
    temp_root.mkdir(parents=True, exist_ok=True)

    # xdist workers import this module concurrently. Opening a shared path for
    # writing can truncate another worker's probe just before its readback.
    probe_file = temp_root / f".write_probe_{uuid.uuid4().hex}"
    try:
        probe_file.write_text("ok", encoding="utf-8")
        if probe_file.read_text(encoding="utf-8") != "ok":
            raise RuntimeError("workspace temp probe readback failed")
    except OSError as exc:
        raise RuntimeError(f"workspace pytest temp root is not writable: {temp_root}") from exc
    finally:
        # Some managed Windows workspaces allow writing but deny deletion.
        with suppress(OSError):
            probe_file.unlink()

    return temp_root


class _WorkspaceTemporaryDirectory:
    def __init__(
        self,
        suffix: str | None = None,
        prefix: str | None = None,
        dir: str | os.PathLike[str] | None = None,
        ignore_cleanup_errors: bool = False,
        delete: bool = True,
    ) -> None:
        self._ignore_cleanup_errors = ignore_cleanup_errors
        self._delete = delete
        base_dir = Path(dir) if dir is not None else PYTEST_WORKSPACE_TEMP
        prefix_value = prefix or "tmp"
        suffix_value = suffix or ""
        self.name = str(base_dir / f"{prefix_value}{uuid.uuid4().hex}{suffix_value}")
        Path(self.name).mkdir(parents=True, exist_ok=False)

    def __enter__(self) -> str:
        return self.name

    def __exit__(self, exc_type, exc, traceback) -> bool:
        self.cleanup()
        return False

    def cleanup(self) -> None:
        # The managed workspace may deny deletion of files created during tests.
        # The temp root is ignored, so cleanup is intentionally best-effort.
        return None


# Only managed Windows needs the workspace override. A checkout path on
# Linux can exceed Chrome's Unix-domain socket limit even before the profile
# name is added. Keep native short-lived temp directories there.
if os.name == "nt":
    PYTEST_WORKSPACE_TEMP = _configure_workspace_temp()
    for key in ("TEMP", "TMP", "TMPDIR"):
        os.environ[key] = str(PYTEST_WORKSPACE_TEMP)
    tempfile.tempdir = str(PYTEST_WORKSPACE_TEMP)
    tempfile.TemporaryDirectory = _WorkspaceTemporaryDirectory
