import asyncio
import sys
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent.executor import ToolExecutor
from app.config import GatewayRef, load_settings


def test_tool_executor_sends_gateway_token(monkeypatch):
    captured = {}

    def handler(request: httpx.Request):
        captured["authorization"] = request.headers.get("authorization")
        captured["body"] = request.read()
        return httpx.Response(200, json={"ok": True, "result": "done"})

    transport = httpx.MockTransport(handler)
    real_client = httpx.AsyncClient
    monkeypatch.setattr(
        httpx,
        "AsyncClient",
        lambda **kwargs: real_client(transport=transport, **kwargs),
    )
    executor = ToolExecutor(
        GatewayRef(base_url="http://gateway:8002", auth_token="test-secret")
    )
    result = asyncio.run(executor.execute("get_time", {}, {"requester_qq": "10001"}))
    assert result["ok"] is True
    assert captured["authorization"] == "Bearer test-secret"


def test_gateway_token_is_loaded_from_environment(tmp_path, monkeypatch):
    config = tmp_path / "agent.yaml"
    config.write_text("gateway:\n  base_url: http://gateway:8002\n", encoding="utf-8")
    monkeypatch.setenv("GATEWAY_AUTH_TOKEN", "env-secret")
    settings = load_settings(config)
    assert settings.gateway.auth_token == "env-secret"
