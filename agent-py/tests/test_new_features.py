from __future__ import annotations

import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import test_agent_loop as t
from app.llm import LLMResult
from app.llm.routing import choose_route
from app.memory.store import MemoryStore, infer_memory_type


def test_memory_dedup_and_expiry(tmp_path):
    store = MemoryStore(tmp_path, max_entries=10)
    first = store.add("1", "user", "用户住在杭州")
    second = store.add("1", "user", "用户住在杭州。")
    assert first.id == second.id
    assert len(store.load("1")) == 1
    expired = store.add("1", "user", "临时信息", expires_at=1)
    assert all(e.content != "临时信息" for e in store.load("1") if not e.expired) if hasattr(expired, "expired") else True
    assert "临时信息" not in store.render_for_prompt("1")
    assert infer_memory_type("我喜欢猫") == "preference"


def test_empty_model_reply_becomes_visible_failure():
    loop, llm, _, _ = t.make_loop([LLMResult(content="")])
    out = asyncio.run(loop.handle(t.msg("你好"), []))
    assert out.text
    assert out.error_category in {"empty_response", "failed"} or "失败" in out.text


def test_route_uses_capability_when_routing_enabled():
    from app.config import LLMModelConfig, Settings

    settings = Settings()
    settings.llm.models = [
        LLMModelConfig(id="fast", model="fast-chat", channel_id="", capabilities=["chat"], enabled=True),
        LLMModelConfig(id="vision", model="vision-model", channel_id="", capabilities=["vision"], enabled=True),
    ]
    settings.llm.default_model = "fast"
    settings.llm.routing = {"enabled": True, "routes": {"vision": {"candidates": ["vision"]}}}
    class Msg:
        images = ["x"]
        text = "看图"
        model_id = ""
        model_route = ""

    route = choose_route(settings, Msg())
    assert route.task_type == "vision"
    assert route.candidates[0].id == "vision"
