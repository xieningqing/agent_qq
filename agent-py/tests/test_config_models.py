import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import httpx
from fastapi.testclient import TestClient
import pytest

from app.config import (
    LLMChannelConfig,
    LLMModelConfig,
    Settings,
    load_settings,
    sync_active_llm,
)
from app.configadmin import ConfigManager
from app.main import build_app


@pytest.fixture(autouse=True)
def isolate_local_override(tmp_path, monkeypatch):
    """Every test in this file must use a throwaway override file."""
    monkeypatch.setattr("app.configadmin.LOCAL_OVERRIDE", tmp_path / "agent.local.yaml")
    import base64

    monkeypatch.setenv("SECRET_DB_PATH", str(tmp_path / "secrets.db"))
    monkeypatch.setenv("SECRET_ENCRYPTION_KEY", base64.b64encode(bytes(range(32))).decode())


def test_default_model_drives_runtime_fields():
    settings = Settings()
    settings.llm.channels = [
        LLMChannelConfig(
            id="fast-channel",
            name="快速渠道",
            base_url="https://fast.example/v1",
            api_key="sk-fast",
        ),
        LLMChannelConfig(
            id="smart-channel",
            name="高质量渠道",
            base_url="https://smart.example/v1",
            api_key="sk-smart",
        ),
    ]
    settings.llm.models = [
        LLMModelConfig(
            id="fast",
            name="快速",
            channel_id="fast-channel",
            model="fast-model",
        ),
        LLMModelConfig(
            id="smart",
            name="高质量",
            channel_id="smart-channel",
            model="smart-model",
        ),
    ]
    settings.llm.default_model = "smart"

    sync_active_llm(settings.llm)

    assert settings.llm.base_url == "https://smart.example/v1"
    assert settings.llm.api_key == "sk-smart"
    assert settings.llm.model == "smart-model"


def test_legacy_config_is_migrated_in_memory():
    settings = Settings()
    settings.llm.base_url = "https://legacy.example/v1"
    settings.llm.api_key = "sk-legacy"
    settings.llm.model = "legacy-model"
    manager = ConfigManager(settings)

    snapshot = manager.snapshot()

    assert snapshot["llm"]["default_model"] == "default"
    assert snapshot["llm"]["models"][0]["id"] == "default"
    assert snapshot["llm"]["channels"][0]["api_key_set"] is True


def test_config_snapshot_masks_model_keys():
    settings = Settings()
    settings.llm.channels = [
        LLMChannelConfig(
            id="main",
            name="主渠道",
            base_url="https://api.example/v1",
            api_key="sk-secret-value",
        )
    ]
    settings.llm.models = [
        LLMModelConfig(
            id="main",
            name="主模型",
            channel_id="main",
            model="model-a",
        )
    ]
    settings.llm.default_model = "main"
    sync_active_llm(settings.llm)

    snapshot = ConfigManager(settings).snapshot()
    channel = snapshot["llm"]["channels"][0]

    assert channel["api_key_set"] is True
    assert channel["api_key_masked"].endswith("alue")
    assert "api_key" not in channel


def test_update_models_persists_without_echoing_keys(tmp_path, monkeypatch):
    settings = Settings()
    from app.secrets import SecretStore

    store = SecretStore(tmp_path / "secrets.db")
    manager = ConfigManager(settings, store)
    target = tmp_path / "agent.local.yaml"
    monkeypatch.setattr("app.configadmin.LOCAL_OVERRIDE", target)

    applied = manager.update(
        {
            "llm": {
                "channels": [
                    {
                        "id": "primary",
                        "name": "主渠道",
                        "base_url": "https://api.example/v1",
                        "api_key": "sk-test-secret",
                        "enabled": True,
                    },
                    {
                        "id": "backup",
                        "name": "备用渠道",
                        "base_url": "https://backup.example/v1",
                        "api_key": "sk-backup-secret",
                        "enabled": True,
                    },
                ],
                "models": [
                    {
                        "id": "primary",
                        "name": "主通道",
                        "channel_id": "primary",
                        "model": "model-a",
                        "enabled": True,
                    },
                    {
                        "id": "backup",
                        "name": "备用通道",
                        "channel_id": "backup",
                        "model": "model-b",
                        "enabled": True,
                    },
                ],
                "default_model": "backup",
            }
        }
    )

    assert applied["llm.default_model"] == "backup"
    assert applied["llm.channels"][0]["api_key_masked"].endswith("cret")
    assert settings.llm.model == "model-b"
    text = target.read_text(encoding="utf-8")
    assert "sk-test-secret" not in text
    assert "sk-backup-secret" not in text
    assert "model-b" in text
    raw = store.path.read_bytes()
    assert b"sk-test-secret" not in raw
    assert b"sk-backup-secret" not in raw
    assert store.get("llm.channel.primary") == "sk-test-secret"
    assert store.get("llm.channel.backup") == "sk-backup-secret"


def test_update_models_requires_one_enabled_model():
    manager = ConfigManager(Settings())

    try:
        manager.update(
            {
                "llm": {
                    "channels": [
                        {
                            "id": "off",
                            "base_url": "https://api.example/v1",
                            "enabled": False,
                        }
                    ],
                    "models": [
                        {
                            "id": "off",
                            "channel_id": "off",
                            "model": "model-a",
                            "enabled": False,
                        }
                    ],
                }
            }
        )
    except ValueError as exc:
        assert "至少需要启用一个模型" in str(exc)
    else:
        raise AssertionError("all-disabled model list must be rejected")


def test_unsaved_model_can_be_tested_without_persisting():
    manager = ConfigManager(Settings())

    model = manager.model_from_test_payload(
        {
            "id": "draft",
            "channel": {
                "id": "draft-channel",
                "base_url": "https://draft.example/v1",
                "api_key": "sk-draft",
            },
            "model": "draft-model",
        }
    )

    assert model.model == "draft-model"
    assert model.api_key == "sk-draft"
    assert all(saved.id != "draft" for saved in manager.settings.llm.models)


def test_model_for_test_resolves_key_from_channel():
    """Keys live on channels; testing a configured model must not report
    "未配置 API 密钥" just because the model entry itself has no key."""
    settings = Settings()
    settings.llm.channels = [
        LLMChannelConfig(
            id="main",
            name="主渠道",
            base_url="https://api.example/v1",
            api_key="sk-channel-key",
        )
    ]
    settings.llm.models = [
        LLMModelConfig(
            id="main",
            name="主模型",
            channel_id="main",
            model="model-a",
        )
    ]
    settings.llm.default_model = "main"
    sync_active_llm(settings.llm)
    manager = ConfigManager(settings)

    tested = manager.model_for_test(None)

    assert tested.api_key == "sk-channel-key"
    assert tested.base_url == "https://api.example/v1"
    # The live settings object must not be mutated by a test.
    assert settings.llm.models[0].api_key == ""


def test_test_payload_without_key_reuses_saved_channel_key():
    """The page never echoes the stored key back, so a draft channel with an
    empty key means "keep the saved one", not "clear it"."""
    settings = Settings()
    settings.llm.channels = [
        LLMChannelConfig(
            id="main",
            name="主渠道",
            base_url="https://api.example/v1",
            api_key="sk-saved",
        )
    ]
    settings.llm.models = [
        LLMModelConfig(id="main", channel_id="main", model="model-a")
    ]
    settings.llm.default_model = "main"
    sync_active_llm(settings.llm)
    manager = ConfigManager(settings)

    model = manager.model_from_test_payload(
        {
            "id": "main",
            "channel_id": "main",
            "model": "model-a",
            "channel": {"id": "main", "base_url": "https://api.example/v1"},
        }
    )

    assert model.api_key == "sk-saved"

    # An explicitly provided key still wins.
    replaced = manager.model_from_test_payload(
        {
            "id": "main",
            "channel_id": "main",
            "model": "model-a",
            "channel": {
                "id": "main",
                "base_url": "https://api.example/v1",
                "api_key": "sk-new",
            },
        }
    )

    assert replaced.api_key == "sk-new"


def test_agent_api_saves_and_selects_multiple_models(tmp_path):
    config_path = tmp_path / "agent.yaml"
    config_path.write_text(
        "llm:\n"
        "  base_url: https://old.example/v1\n"
        "  api_key: sk-old-secret\n"
        "  model: old-model\n",
        encoding="utf-8",
    )
    settings = load_settings(config_path)
    client = TestClient(build_app(settings))

    response = client.put(
        "/v1/config",
        json={
            "llm": {
                "channels": [
                    {
                        "id": "fast-channel",
                        "name": "快速渠道",
                        "base_url": "https://fast.example/v1",
                        "api_key": "sk-fast-secret",
                    },
                    {
                        "id": "smart-channel",
                        "name": "高质量渠道",
                        "base_url": "https://smart.example/v1",
                        "api_key": "sk-smart-secret",
                    },
                ],
                "models": [
                    {
                        "id": "fast",
                        "name": "快速",
                        "channel_id": "fast-channel",
                        "model": "fast-model",
                    },
                    {
                        "id": "smart",
                        "name": "高质量",
                        "channel_id": "smart-channel",
                        "model": "smart-model",
                    },
                ],
                "default_model": "smart",
            }
        },
    )

    assert response.status_code == 200
    config = response.json()["config"]["llm"]
    assert config["default_model"] == "smart"
    assert config["model"] == "smart-model"
    assert config["api_key_set"] is True
    assert len(config["models"]) == 2
    assert len(config["channels"]) == 2
    assert all("api_key" not in channel for channel in config["channels"])


def test_fetch_channel_models_uses_saved_key_and_dedupes(monkeypatch):
    seen = {}

    def handler(request: httpx.Request):
        seen["url"] = str(request.url)
        seen["authorization"] = request.headers.get("authorization")
        return httpx.Response(200, json={"data": [
            {"id": "glm-5.3-flash"},
            {"id": "deepseek-v4"},
            {"id": "glm-5.3-flash"},
        ]})

    transport = httpx.MockTransport(handler)
    real_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: real_client(transport=transport, **kwargs))
    settings = Settings()
    settings.llm.channels = [
        LLMChannelConfig(id="local", name="本地", base_url="http://127.0.0.1:7864/v1", api_key="sk-saved-key")
    ]
    manager = ConfigManager(settings)

    result = asyncio.run(manager.fetch_channel_models({
        "channel": {"id": "local", "base_url": "http://172.23.128.1:7864/v1", "api_key": ""}
    }))

    assert result["ok"] is True
    assert result["models"] == ["glm-5.3-flash", "deepseek-v4"]
    assert seen["url"] == "http://172.23.128.1:7864/v1/models"
    assert seen["authorization"] == "Bearer sk-saved-key"


def test_fetch_channel_models_reports_auth_failure(monkeypatch):
    transport = httpx.MockTransport(lambda request: httpx.Response(401, json={"error": "bad key"}))
    real_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: real_client(transport=transport, **kwargs))
    manager = ConfigManager(Settings())

    result = asyncio.run(manager.fetch_channel_models({
        "channel": {"id": "draft", "base_url": "https://api.example/v1", "api_key": "wrong"}
    }))

    assert result["ok"] is False
    assert "401" in result["error"]


def test_fetch_channel_models_api_returns_list(monkeypatch):
    def handler(request: httpx.Request):
        return httpx.Response(200, json={"data": [{"id": "model-a"}]})

    transport = httpx.MockTransport(handler)
    real_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: real_client(transport=transport, **kwargs))
    settings = Settings()
    settings.llm.channels = [
        LLMChannelConfig(id="local", name="本地", base_url="http://127.0.0.1:7864/v1", api_key="k")
    ]
    client = TestClient(build_app(settings))

    response = client.post("/v1/config/models", json={"channel": {"id": "local"}})

    assert response.status_code == 200
    assert response.json()["models"] == ["model-a"]
