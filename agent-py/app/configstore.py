from __future__ import annotations

import json
import sqlite3
import time
from contextlib import closing
from pathlib import Path
from typing import Any


class ConfigStore:
    """Stores editable agent configuration in the same SQLite file as secrets.

    YAML stays readable for deployment and manual recovery, while this table
    keeps the exact shape written by the management page: lists (channels and
    models) survive a restart and are not rewritten by other settings saves.
    Secrets are never placed here; they continue to live encrypted in the
    secrets table.
    """

    def __init__(self, path: Path) -> None:
        self.path = Path(path)

    def _connect(self) -> sqlite3.Connection:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(self.path, timeout=5)
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute(
            "CREATE TABLE IF NOT EXISTS config ("
            "key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at REAL NOT NULL)"
        )
        return connection

    def get_with_time(self, key: str) -> tuple[dict[str, Any] | None, float]:
        if not self.path.exists():
            return None, 0.0
        with closing(self._connect()) as connection:
            row = connection.execute(
                "SELECT value, updated_at FROM config WHERE key = ?", (key,)
            ).fetchone()
        if row is None:
            return None, 0.0
        try:
            value = json.loads(row[0])
        except json.JSONDecodeError:
            return None, 0.0
        return (value if isinstance(value, dict) else None), float(row[1] or 0)

    def get(self, key: str) -> dict[str, Any] | None:
        value, _ = self.get_with_time(key)
        return value

    def set(self, key: str, value: dict[str, Any]) -> float:
        now = time.time()
        with closing(self._connect()) as connection, connection:
            connection.execute(
                "INSERT INTO config(key, value, updated_at) VALUES(?, ?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                (key, json.dumps(value, ensure_ascii=False), now),
            )
        return now

    def delete(self, key: str) -> None:
        if not self.path.exists():
            return
        with closing(self._connect()) as connection, connection:
            connection.execute("DELETE FROM config WHERE key = ?", (key,))
