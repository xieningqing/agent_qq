import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.config import ContextConfig
from app.context import ContextManager, approx_tokens


def test_window_respects_token_budget():
    cfg = ContextConfig(max_messages=20, max_tokens=200, summary_target_tokens=50)
    cm = ContextManager(cfg)
    for i in range(50):
        cm.append("dm:1", "private", "user", f"消息{i}" + "填充" * 20)
    messages = cm.build_messages("dm:1", "private")
    kept = [m for m in messages if m["role"] != "system"]
    total = sum(approx_tokens(m["content"]) for m in kept)
    assert total <= cfg.max_tokens, f"window exceeded budget: {total} > {cfg.max_tokens}"
    assert len(kept) <= cfg.max_messages
    assert kept[-1]["content"].startswith("消息49"), "most recent message must survive"


def test_first_message_is_pinned():
    cfg = ContextConfig(max_messages=3, max_tokens=120, summary_target_tokens=40)
    cm = ContextManager(cfg)
    cm.append("dm:1", "private", "user", "最初的请求：帮我盯着这个任务", pinned=True)
    for i in range(30):
        cm.append("dm:1", "private", "user", "后续" + "占位" * 30)
    messages = cm.build_messages("dm:1", "private")
    joined = " ".join(m["content"] for m in messages)
    assert "最初的请求" in joined, "pinned first message was evicted"


def test_evicted_content_becomes_summary():
    cfg = ContextConfig(max_messages=2, max_tokens=60, summary_target_tokens=60)
    cm = ContextManager(cfg)
    for i in range(10):
        cm.append("dm:1", "private", "user", f"第{i}条内容" + "x" * 40)
    messages = cm.build_messages("dm:1", "private")
    system = [m for m in messages if m["role"] == "system"]
    assert system, "expected a rolling summary to be injected"
    assert "摘要" in system[0]["content"]


def test_summary_is_idempotent_across_rebuilds():
    """Building the window twice must not grow the summary.

    Summarised messages stay in session.messages, so an append-only summary
    re-added the same turns on every build and drifted out of order.
    """
    cfg = ContextConfig(max_messages=1, max_tokens=20, summary_target_tokens=200)
    cm = ContextManager(cfg)
    for i in range(4):
        cm.append("dm:1", "private", "user", f"m{i} " + "x" * 60)

    cm.build_messages("dm:1", "private")
    first = cm.sessions["dm:1"].summary
    cm.build_messages("dm:1", "private")
    second = cm.sessions["dm:1"].summary
    cm.build_messages("dm:1", "private")
    third = cm.sessions["dm:1"].summary

    assert first == second == third, "summary grew on rebuild"
    assert first.startswith("user: m0"), "summary must stay in chronological order"


def test_sessions_are_isolated():
    cm = ContextManager(ContextConfig())
    cm.append("dm:1", "private", "user", "私聊内容")
    cm.append("group:9", "group", "user", "群聊内容")
    dm = cm.build_messages("dm:1", "private")
    group = cm.build_messages("group:9", "group")
    assert not any("群聊内容" in m["content"] for m in dm)
    assert not any("私聊内容" in m["content"] for m in group)


def test_expiry_differs_by_surface():
    cfg = ContextConfig(private_idle_seconds=100, group_idle_seconds=10)
    cm = ContextManager(cfg)
    private = cm.session("dm:1", "private")
    group = cm.session("group:1", "group")
    now = time.time()
    private.last_active = now - 50
    group.last_active = now - 50
    assert not cm.is_expired(private, now)
    assert cm.is_expired(group, now)


def test_open_task_blocks_expiry():
    cfg = ContextConfig(group_idle_seconds=1)
    cm = ContextManager(cfg)
    s = cm.session("group:1", "group")
    s.has_open_task = True
    s.last_active = time.time() - 9999
    assert not cm.is_expired(s), "an open task must survive idle timeout"


def test_session_window_exposes_current_messages():
    cm = ContextManager(ContextConfig())
    cm.append("dm:1", "private", "user", "问题")
    cm.append("dm:1", "private", "assistant", "回答")
    cm.pin_fact("dm:1", "private", "用户住在杭州")

    session = cm.sessions["dm:1"]
    assert [(m.role, m.content) for m in session.messages] == [
        ("user", "问题"),
        ("assistant", "回答"),
    ]
    assert session.pinned_facts == ["用户住在杭州"]
