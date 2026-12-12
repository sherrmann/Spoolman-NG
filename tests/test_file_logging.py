"""Console logging must stay redacted even without a writable log directory."""

import os
import subprocess
import sys
from pathlib import Path

import pytest

from spoolman import env


@pytest.mark.parametrize("value", [None, "TRUE", "1", "unknown"])
def test_application_logs_default_on(value: str | None, monkeypatch: pytest.MonkeyPatch) -> None:
    if value is None:
        monkeypatch.delenv("SPOOLMAN_FILE_LOGGING", raising=False)
    else:
        monkeypatch.setenv("SPOOLMAN_FILE_LOGGING", value)
    assert env.is_file_logging_enabled()


def test_console_only_startup(tmp_path: Path) -> None:
    # Importing the app changes global logging handlers. Keep that state out of other tests.
    logs = tmp_path / "unavailable"
    logs.write_text("a file cannot serve as a log directory")
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            """
import logging
from spoolman import env, main
console = logging.StreamHandler()
access = logging.getLogger('uvicorn.access')
access.handlers = [console]
access.propagate = False
main.add_file_logging()
env.get_logs_dir()
access.warning('/api/v1/spool?token=private-test-value')
""",
        ],
        env={
            **os.environ,
            "SPOOLMAN_FILE_LOGGING": "false",
            "SPOOLMAN_DIR_LOGS": str(logs),
            "SPOOLMAN_DIR_DATA": str(tmp_path / "app"),
        },
        check=True,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert "/api/v1/spool" in result.stderr
    assert "private-test-value" not in result.stderr
