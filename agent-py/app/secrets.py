from __future__ import annotations

import base64
import binascii
import os
import sqlite3
import tempfile
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


class SecretStore:
    """AES-256-GCM encrypted credentials in SQLite.

    The master key comes from SECRET_ENCRYPTION_KEY (base64, 32 bytes) or a
    local key file created with owner-only permissions. It is never stored in
    the database it protects.
    """

    def __init__(self, path: Path, key_file: Path | None = None) -> None:
        self.path = path
        self.key_file = key_file or path.with_name(".secret_key")
        self._key: bytes | None = None
        self._transaction_connection: sqlite3.Connection | None = None

    @contextmanager
    def transaction(self):
        with closing(self._connect()) as connection, connection:
            self._transaction_connection = connection
            try:
                yield
            finally:
                self._transaction_connection = None

    @contextmanager
    def _session(self):
        if self._transaction_connection is not None:
            yield self._transaction_connection
        else:
            with closing(self._connect()) as connection, connection:
                yield connection

    def _master_key(self) -> bytes:
        if self._key is not None:
            return self._key
        configured = os.environ.get("SECRET_ENCRYPTION_KEY", "").strip()
        if configured:
            try:
                key = base64.b64decode(configured, validate=True)
            except ValueError as exc:
                raise RuntimeError("SECRET_ENCRYPTION_KEY 必须是 base64 编码") from exc
            if len(key) != 32:
                raise RuntimeError("SECRET_ENCRYPTION_KEY 解码后必须是 32 字节")
            self._key = key
            return key
        self.key_file.parent.mkdir(parents=True, exist_ok=True)
        if not self.key_file.exists():
            key = AESGCM.generate_key(bit_length=256)
            fd = os.open(self.key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as handle:
                handle.write(base64.b64encode(key))
        else:
            try:
                key = base64.b64decode(self.key_file.read_text(encoding="ascii").strip(), validate=True)
            except (ValueError, binascii.Error) as exc:
                raise RuntimeError("本地主密钥文件格式无效，请检查 .secret_key") from exc
        if len(key) != 32:
            raise RuntimeError("本地主密钥文件无效，请检查 .secret_key")
        self._key = key
        return key

    def _connect(self) -> sqlite3.Connection:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        connection = sqlite3.connect(self.path, timeout=5)
        if os.name == "posix":
            self.path.chmod(0o600)
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA secure_delete=ON")
        connection.execute(
            "CREATE TABLE IF NOT EXISTS secrets ("
            "name TEXT PRIMARY KEY, ciphertext BLOB NOT NULL, "
            "version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)"
        )
        return connection

    def get(self, name: str) -> str:
        with self._session() as connection:
            row = connection.execute(
                "SELECT ciphertext, version FROM secrets WHERE name = ?", (name,)
            ).fetchone()
        if row is None:
            return ""
        ciphertext, version = row
        if version != 1:
            raise RuntimeError(f"不支持的密钥版本: {version}")
        try:
            return AESGCM(self._master_key()).decrypt(bytes(ciphertext[:12]), bytes(ciphertext[12:]), name.encode()).decode()
        except Exception as exc:
            raise RuntimeError(f"无法解密密钥 {name}，请检查主密钥") from exc

    def set(self, name: str, value: str) -> None:
        nonce = os.urandom(12)
        ciphertext = nonce + AESGCM(self._master_key()).encrypt(nonce, value.encode(), name.encode())
        with self._session() as connection:
            connection.execute(
                "INSERT INTO secrets(name, ciphertext, version, updated_at) VALUES(?, ?, 1, CURRENT_TIMESTAMP) "
                "ON CONFLICT(name) DO UPDATE SET ciphertext=excluded.ciphertext, version=1, updated_at=CURRENT_TIMESTAMP",
                (name, ciphertext),
            )

    def delete(self, name: str) -> None:
        with self._session() as connection:
            connection.execute("DELETE FROM secrets WHERE name = ?", (name,))

    def contains(self, name: str) -> bool:
        with self._session() as connection:
            return connection.execute(
                "SELECT 1 FROM secrets WHERE name = ?", (name,)
            ).fetchone() is not None

    def list(self) -> list[dict[str, Any]]:
        with self._session() as connection:
            rows = connection.execute(
                "SELECT name, length(ciphertext), version, updated_at FROM secrets ORDER BY name"
            ).fetchall()
        return [
            {"name": name, "version": version, "updated_at": updated_at, "configured": size > 0}
            for name, size, version, updated_at in rows
        ]


def default_secret_store() -> SecretStore:
    from .config import REPO_ROOT

    database = (
        Path(os.environ["SECRET_DB_PATH"]).expanduser()
        if os.environ.get("SECRET_DB_PATH")
        else REPO_ROOT / "data" / "secrets.db"
    )
    return SecretStore(database)


def default_config_store():
    from .configstore import ConfigStore

    return ConfigStore(default_secret_store().path)


def load_encrypted_channels(raw: dict[str, Any], store: SecretStore) -> None:
    if not store.path.exists():
        return
    llm = raw.get("llm")
    if not isinstance(llm, dict):
        return
    if store.contains("llm.default"):
        llm["api_key"] = store.get("llm.default")
    for channel in llm.get("channels") or []:
        if not isinstance(channel, dict):
            continue
        name = f"llm.channel.{channel.get('id', '')}"
        if store.contains(name):
            channel["api_key"] = store.get(name)
    for model in llm.get("models") or []:
        if isinstance(model, dict):
            name = f"llm.model.{model.get('id', '')}"
            if store.contains(name):
                model["api_key"] = store.get(name)


def load_stored_config(raw: dict[str, Any], store: Any) -> None:
    """Overlays the management page's saved configuration from SQLite.

    The YAML override remains the fallback for older installs, but once the
    page has saved anything the database is the authoritative copy for those
    sections. Otherwise a later save of one field could drop lists written by
    an earlier one.
    """
    if store is None:
        return
    try:
        stored = store.get("agent")
    except Exception:
        return
    if not isinstance(stored, dict):
        return
    for section in ("llm", "memory", "context", "persona"):
        value = stored.get(section)
        if isinstance(value, dict):
            raw[section] = value


def migrate_legacy_secrets(settings: Any, store: SecretStore) -> int:
    from .config import LOCAL_OVERRIDE, REPO_ROOT, _read_yaml
    import yaml

    migrated = 0
    documents: list[tuple[Path, dict[str, Any], bool]] = []
    for path in (REPO_ROOT / "config" / "agent.yaml", LOCAL_OVERRIDE):
        if not path.exists():
            continue
        data = _read_yaml(path)
        changed = False
        llm = data.get("llm")
        if isinstance(llm, dict):
            legacy_key = llm.get("api_key")
            if (
                isinstance(legacy_key, str)
                and legacy_key
                and (path == LOCAL_OVERRIDE or not store.contains("llm.default"))
            ):
                if not store.contains("llm.default") or store.get("llm.default") != legacy_key:
                    store.set("llm.default", legacy_key)
                    migrated += 1
            if llm.pop("api_key", None):
                changed = True
            for channel in llm.get("channels") or []:
                if not isinstance(channel, dict):
                    continue
                key = channel.get("api_key")
                name = f"llm.channel.{channel.get('id', '')}"
                if (
                    isinstance(key, str)
                    and key
                    and channel.get("id")
                    and (path == LOCAL_OVERRIDE or not store.contains(name))
                ):
                    if not store.contains(name) or store.get(name) != key:
                        store.set(name, key)
                        migrated += 1
                if channel.pop("api_key", None):
                    changed = True
            for model in llm.get("models") or []:
                if not isinstance(model, dict) or not model.get("id"):
                    continue
                key = model.get("api_key")
                name = f"llm.model.{model['id']}"
                if isinstance(key, str) and key and (path == LOCAL_OVERRIDE or not store.contains(name)):
                    if not store.contains(name) or store.get(name) != key:
                        store.set(name, key)
                        migrated += 1
                if model.pop("api_key", None):
                    changed = True
        documents.append((path, data, changed))

    for path, data, changed in documents:
        if changed:
            write_yaml_atomic(path, yaml.safe_dump(data, allow_unicode=True, sort_keys=False))
    return migrated


def write_yaml_atomic(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(prefix=path.name + ".", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
        if os.name == "posix":
            path.chmod(0o600)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
