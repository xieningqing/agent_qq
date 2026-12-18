from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Any

from .config import ContextConfig


def approx_tokens(text: str) -> int:
    """Cheap token estimate. CJK runs about one token per character, latin about
    one per four characters; erring high keeps the window conservative."""
    if not text:
        return 0
    cjk = sum(1 for ch in text if "\u4e00" <= ch <= "\u9fff")
    other = len(text) - cjk
    return cjk + max(1, other // 4)


@dataclass
class Message:
    role: str
    content: str
    pinned: bool = False
    ts: float = field(default_factory=time.time)

    @property
    def tokens(self) -> int:
        return approx_tokens(self.content)


@dataclass
class Session:
    key: str
    surface: str
    messages: list[Message] = field(default_factory=list)
    summary: str = ""
    pinned_facts: list[str] = field(default_factory=list)
    memory_turns: int = 0
    last_active: float = field(default_factory=time.time)
    has_open_task: bool = False


class ContextManager:
    """
    Sliding window over a token budget rather than a message count, with a
    rolling summary for what falls out. Pinned entries never get evicted, which
    is what keeps the original request from disappearing mid-task.
    """

    def __init__(self, config: ContextConfig) -> None:
        self.config = config
        self.sessions: dict[str, Session] = {}

    def session(self, key: str, surface: str) -> Session:
        s = self.sessions.get(key)
        if s is None:
            s = Session(key=key, surface=surface)
            self.sessions[key] = s
        return s

    def is_expired(self, session: Session, now: float | None = None) -> bool:
        now = now or time.time()
        idle_limit = (
            self.config.private_idle_seconds
            if session.surface == "private"
            else self.config.group_idle_seconds
        )
        if session.has_open_task:
            return False
        return (now - session.last_active) > idle_limit

    def reap(self) -> list[str]:
        expired = [k for k, s in self.sessions.items() if self.is_expired(s)]
        for key in expired:
            self.sessions.pop(key, None)
        return expired

    def build_messages(self, key: str, surface: str) -> list[dict[str, str]]:
        session = self.session(key, surface)
        kept: list[Message] = []
        dropped: list[Message] = []
        budget = self.config.max_tokens

        for msg in reversed(session.messages):
            cost = msg.tokens
            if not msg.pinned and (len(kept) >= self.config.max_messages or budget - cost < 0):
                dropped.append(msg)
                continue
            kept.append(msg)
            budget -= cost

        kept.reverse()
        dropped.reverse()
        # Rebuilt from scratch rather than appended to: summarised messages stay
        # in session.messages, so an append-only summary re-added the same turns
        # on every build and drifted out of order.
        self._rebuild_summary(session, dropped)
        out: list[dict[str, str]] = []
        if session.summary:
            out.append({"role": "system", "content": f"早前对话摘要：{session.summary}"})
        if session.pinned_facts:
            facts = "；".join(session.pinned_facts)
            out.append({"role": "system", "content": f"已确认事实：{facts}"})
        out.extend({"role": m.role, "content": m.content} for m in kept)
        return out

    def _rebuild_summary(self, session: Session, dropped: list[Message]) -> None:
        """Keeps a bounded rolling summary of everything outside the window.

        Deterministic and idempotent: calling build_messages twice with the same
        session produces the same summary instead of growing it.
        """
        if not dropped:
            session.summary = ""
            return
        merged = " ".join(f"{m.role}: {m.content[:200]}" for m in dropped).strip()
        limit = self.config.summary_target_tokens
        # Trim from the front: the most recently evicted turns matter most.
        while approx_tokens(merged) > limit and len(merged) > 40:
            merged = merged[len(merged) // 4 :]
        session.summary = merged

    def append(self, key: str, surface: str, role: str, content: str, pinned: bool = False) -> None:
        session = self.session(key, surface)
        session.messages.append(Message(role=role, content=content, pinned=pinned))
        session.last_active = time.time()

    def pin_fact(self, key: str, surface: str, fact: str) -> None:
        session = self.session(key, surface)
        if fact and fact not in session.pinned_facts:
            session.pinned_facts.append(fact)

    def clear(self, key: str) -> None:
        self.sessions.pop(key, None)
