import sqlite3
import base64
import sys
from pathlib import Path

import pytest
import yaml

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import LLMModelConfig, Settings, load_settings
from app.configadmin import ConfigManager
from app.secrets import SecretStore, load_encrypted_channels
from app.secrets import migrate_legacy_secrets

TEST_MASTER_KEY = base64.b64encode(bytes(range(32))).decode()
CHANNEL_SECRET = "llm.channel.main"


def test_secret_store_encrypts_and_round_trips(tmp_path):
    store = SecretStore(tmp_path / "secrets.db")
    store.set(CHANNEL_SECRET, "sk-super-secret")
    assert store.path.read_bytes().find(b"sk-super-secret") == -1
    assert store.get(CHANNEL_SECRET) == "sk-super-secret"
    store.set(CHANNEL_SECRET, "sk-new-secret")
    assert store.get(CHANNEL_SECRET) == "sk-new-secret"
    store.delete(CHANNEL_SECRET)
    assert store.get(CHANNEL_SECRET) == ""


def test_environment_key_wins_over_database(tmp_path, monkeypatch):
    config_dir = tmp_path / "config"
    config_dir.mkdir()
    config = config_dir / "agent.yaml"
    config.write_text(
        "llm:\n  model: model-a\n  channels:\n    - id: main\n      base_url: https://example.com/v1\n",
        encoding="utf-8",
    )
    store = SecretStore(tmp_path / "secrets.db")
    monkeypatch.setenv("SECRET_DB_PATH", str(store.path))
    monkeypatch.setenv("SECRET_ENCRYPTION_KEY", TEST_MASTER_KEY)
    monkeypatch.setenv("LLM_API_KEY", "environment-key")
    store.set(CHANNEL_SECRET, "database-key")
    monkeypatch.setattr("app.config.REPO_ROOT", tmp_path)
    monkeypatch.setattr("app.config.LOCAL_OVERRIDE", config_dir / "agent.local.yaml")
    settings = load_settings()
    assert settings.llm.channels[0].api_key == "environment-key"


def test_environment_key_does_not_overwrite_other_channels(tmp_path, monkeypatch):
    raw = {
        "llm": {
            "api_key": "default-key",
            "default_model": "main",
            "channels": [
                {"id": "main", "base_url": "https://main.example/v1", "api_key": "main-key"},
                {"id": "backup", "base_url": "https://backup.example/v1", "api_key": "backup-key"},
            ],
            "models": [
                {"id": "main", "channel_id": "main", "model": "model-a"},
                {"id": "backup", "channel_id": "backup", "model": "model-b"},
            ],
        }
    }
    monkeypatch.setenv("LLM_API_KEY", "environment-key")
    config_dir = tmp_path / "config"
    config_dir.mkdir()
    (config_dir / "agent.yaml").write_text(yaml.safe_dump(raw), encoding="utf-8")
    monkeypatch.setattr("app.config.REPO_ROOT", tmp_path)
    monkeypatch.setattr("app.config.LOCAL_OVERRIDE", config_dir / "agent.local.yaml")
    monkeypatch.setenv("SECRET_DB_PATH", str(tmp_path / "missing.db"))
    settings = load_settings()
    assert settings.llm.channels[1].api_key == "backup-key"


def test_database_key_fills_missing_channel_key(tmp_path, monkeypatch):
    raw = {"llm": {"channels": [{"id": "main", "base_url": "https://example.com/v1"}]}}
    store = SecretStore(tmp_path / "secrets.db")
    store.set(CHANNEL_SECRET, "database-key")
    monkeypatch.setenv("SECRET_ENCRYPTION_KEY", TEST_MASTER_KEY)
    load_encrypted_channels(raw, store)
    assert raw["llm"]["channels"][0]["api_key"] == "database-key"


def test_clear_key_is_explicit(tmp_path, monkeypatch):
    from app.config import LLMChannelConfig

    store = SecretStore(tmp_path / "secrets.db")
    store.set(CHANNEL_SECRET, "old-key")
    settings = Settings()
    settings.llm.channels = [LLMChannelConfig(id="main", base_url="https://example.com/v1", api_key="old-key")]
    settings.llm.models = [LLMModelConfig(id="main", channel_id="main", model="model-a")]
    monkeypatch.setattr("app.configadmin.LOCAL_OVERRIDE", tmp_path / "agent.local.yaml")
    manager = ConfigManager(settings, store)
    manager.update({"llm": {
        "channels": [{"id": "main", "base_url": "https://example.com/v1", "clear_key": True}],
        "models": [{"id": "main", "channel_id": "main", "model": "model-a"}],
        "default_model": "main",
    }})
    assert store.get(CHANNEL_SECRET) == ""


def test_saving_unrelated_settings_migrates_existing_keys_first(tmp_path, monkeypatch):
    import yaml

    override = tmp_path / "agent.local.yaml"
    override.write_text(yaml.safe_dump({"llm": {
        "api_key": "legacy-default-key",
        "channels": [{"id": "main", "base_url": "https://example.com/v1", "api_key": "legacy-channel-key"}],
        "models": [{"id": "old", "api_key": "legacy-model-key"}],
    }}), encoding="utf-8")
    store = SecretStore(tmp_path / "secrets.db")
    monkeypatch.setenv("SECRET_ENCRYPTION_KEY", TEST_MASTER_KEY)
    monkeypatch.setattr("app.config.REPO_ROOT", tmp_path)
    monkeypatch.setattr("app.config.LOCAL_OVERRIDE", override)
    monkeypatch.setattr("app.configadmin.LOCAL_OVERRIDE", override)
    settings = load_settings()
    ConfigManager(settings, store).update({"context": {"max_messages": 24}})

    assert store.get("llm.default") == "legacy-default-key"
    assert store.get("llm.channel.main") == "legacy-channel-key"
    assert "legacy-default-key" not in override.read_text(encoding="utf-8")
    assert "legacy-channel-key" not in override.read_text(encoding="utf-8")


def test_failed_persist_rolls_back_live_settings(tmp_path, monkeypatch):
    settings = Settings()
    manager = ConfigManager(settings, SecretStore(tmp_path / "secrets.db"))
    monkeypatch.setattr("app.configadmin.LOCAL_OVERRIDE", tmp_path / "agent.local.yaml")
    monkeypatch.setattr(manager, "_persist", lambda applied: (_ for _ in ()).throw(OSError("disk full")))
    with pytest.raises(OSError):
        manager.update({"context": {"max_messages": 42}})
    assert manager.settings.context.max_messages == 20


def test_invalid_master_key_is_rejected(tmp_path, monkeypatch):
    monkeypatch.setenv("SECRET_ENCRYPTION_KEY", "short")
    store = SecretStore(tmp_path / "secrets.db")
    with pytest.raises(RuntimeError):
        store.set("name", "value")


def test_migration_prefers_newer_yaml_and_removes_plaintext(tmp_path, monkeypatch):
    import yaml

    config_dir = tmp_path / "config"
    config_dir.mkdir()
    override = config_dir / "agent.local.yaml"
    override.write_text(
        yaml.safe_dump({"llm": {"api_key": "new-default", "channels": [
            {"id": "main", "api_key": "new-channel"}
        ]}}),
        encoding="utf-8",
    )
    store = SecretStore(tmp_path / "secrets.db")
    monkeypatch.setenv("SECRET_ENCRYPTION_KEY", TEST_MASTER_KEY)
    store.set("llm.default", "old-default")
    store.set(CHANNEL_SECRET, "old-channel")
    monkeypatch.setattr("app.config.LOCAL_OVERRIDE", override)
    monkeypatch.setattr("app.config.REPO_ROOT", tmp_path)
    migrated = migrate_legacy_secrets(Settings(), store)
    assert migrated == 2
    assert store.get("llm.default") == "new-default"
    assert store.get(CHANNEL_SECRET) == "new-channel"
    text = override.read_text(encoding="utf-8")
    assert "new-default" not in text
    assert "new-channel" not in text
