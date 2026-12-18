import asyncio
import sys
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import LLMConfig
from app.llm import LLMClient, LLMError


def _client():
    return LLMClient(LLMConfig(api_key="k", base_url="http://model.test/v1", model="m"))


def test_llm_timeout_becomes_friendly_error(monkeypatch):
    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, *args, **kwargs):
            raise httpx.ReadTimeout("")

    monkeypatch.setattr(httpx, "AsyncClient", lambda *a, **k: FakeClient())
    with pytest.raises(LLMError, match="模型响应超时"):
        asyncio.run(_client().complete([{"role": "user", "content": "hi"}]))


def test_llm_connection_error_becomes_friendly_error(monkeypatch):
    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, *args, **kwargs):
            raise httpx.ConnectError("refused")

    monkeypatch.setattr(httpx, "AsyncClient", lambda *a, **k: FakeClient())
    with pytest.raises(LLMError, match="无法连接模型服务"):
        asyncio.run(_client().complete([{"role": "user", "content": "hi"}]))


def test_llm_invalid_json_becomes_friendly_error(monkeypatch):
    class FakeResponse:
        status_code = 200
        text = "not json"

        def json(self):
            raise ValueError("bad json")

    class FakeClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            return False

        async def post(self, *args, **kwargs):
            return FakeResponse()

    monkeypatch.setattr(httpx, "AsyncClient", lambda *a, **k: FakeClient())
    with pytest.raises(LLMError, match="无效 JSON"):
        asyncio.run(_client().complete([{"role": "user", "content": "hi"}]))
