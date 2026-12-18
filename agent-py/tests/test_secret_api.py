import os
import base64
import sys
from pathlib import Path

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import LLMChannelConfig, LLMModelConfig, Settings
from app.main import build_app


def test_secret_api_never_returns_plaintext(tmp_path, monkeypatch):
    monkeypatch.setenv("SECRET_DB_PATH", str(tmp_path / "secrets.db"))
    monkeypatch.setenv("SECRET_ENCRYPTION_KEY", base64.b64encode(bytes(range(32))).decode())
    settings = Settings()
    settings.service.auth_token = "api-secret"
    settings.llm.channels = [
        LLMChannelConfig(id="main", base_url="https://example.com/v1", api_key="sk-plaintext-value")
    ]
    settings.llm.models = [LLMModelConfig(id="main", channel_id="main", model="model-a")]
    settings.llm.default_model = "main"
    client = TestClient(build_app(settings))
    headers = {"authorization": "Bearer api-secret"}

    response = client.get("/v1/secrets", headers=headers)
    assert response.status_code == 200
    body = response.text
    assert "sk-plaintext-value" not in body
    assert response.json()["channels"][0]["api_key_set"] is True
    assert "api_key" not in response.json()["channels"][0]

    assert client.get("/v1/secrets").status_code == 401
