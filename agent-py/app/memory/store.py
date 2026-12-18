from __future__ import annotations

import json
import re
import time
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Literal

Target = Literal["memory", "user"]
Action = Literal["add", "replace", "remove"]

# Prompts that carry no signal. Skipping recall here saves a round-trip and
# keeps stale context from derailing a one-word reply.
TRIVIAL_PROMPTS = {
    "", "hi", "hello", "hey", "ok", "okay", "yes", "no", "y", "n",
    "thanks", "thank you", "ty", "在吗", "你好", "在么", "嗯", "好的", "谢谢",
}


def is_trivial(text: str) -> bool:
    stripped = text.strip().lower()
    if not stripped or stripped.startswith("/"):
        return True
    return stripped in TRIVIAL_PROMPTS


MEMORY_TYPES = {"basic", "preference", "event", "temporary", "project", "todo"}


@dataclass
class MemoryEntry:
    id: str
    user_id: str
    target: Target
    content: str
    write_origin: str = "chat"
    session_id: str = ""
    tool_name: str = "memory"
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    memory_type: str = "basic"
    expires_at: float | None = None
    archived: bool = False
    pinned: bool = False


def infer_memory_type(content: str) -> str:
    text = (content or "").lower()
    if any(word in text for word in ("待办", "提醒", "todo", "记得做", "要完成")):
        return "todo"
    if any(word in text for word in ("明天", "今天", "临时", "一会", "马上", "本周")):
        return "temporary"
    if any(word in text for word in ("喜欢", "偏好", "习惯", "不喜欢", "不喜欢", "希望")):
        return "preference"
    if any(word in text for word in ("项目", "正在做", "开发", "工作")):
        return "project"
    return "basic"


class MemoryStore:
    """
    One JSON file per user. Deliberately not a vector store: at this scale the
    whole note fits in the prompt, and a retrieval layer would add a dependency
    without changing behaviour.
    """

    def __init__(self, base_dir: Path, max_entries: int = 200) -> None:
        self.base_dir = base_dir
        self.max_entries = max_entries
        self.base_dir.mkdir(parents=True, exist_ok=True)

    def _path(self, user_id: str) -> Path:
        safe = "".join(ch for ch in user_id if ch.isalnum() or ch in "-_")
        return self.base_dir / f"{safe or 'unknown'}.json"

    def load(self, user_id: str) -> list[MemoryEntry]:
        path = self._path(user_id)
        if not path.exists():
            return []
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            return []
        if not isinstance(raw, list):
            return []
        # Skip individual bad entries rather than letting one of them raise.
        # This runs on the turn path (render_for_prompt), so an unexpected field
        # or a non-dict item would otherwise break every reply for that user -
        # and a hand-edited file is the expected way these get fixed.
        entries: list[MemoryEntry] = []
        known = set(MemoryEntry.__dataclass_fields__)
        for item in raw:
            if not isinstance(item, dict):
                continue
            # Ignore fields this version does not know about instead of dropping
            # the whole record: the note is still the user's data, and a newer
            # writer adding a column must not silently erase their history.
            payload = {k: v for k, v in item.items() if k in known}
            try:
                entries.append(MemoryEntry(**payload))
            except (TypeError, ValueError):
                continue
        return entries

    def list_entries(
        self,
        *,
        user_id: str | None = None,
        page: int = 1,
        page_size: int = 20,
    ) -> tuple[list[MemoryEntry], int]:
        """Returns one page of memories, newest first.

        With no user_id this spans every JSON file in the store, which powers
        the admin page's default query.
        """
        current_page = max(1, int(page))
        limit = max(1, min(int(page_size), 200))
        if user_id and user_id.strip():
            entries = self.load(user_id.strip())
        else:
            entries = []
            for path in sorted(self.base_dir.glob("*.json")):
                try:
                    raw = json.loads(path.read_text(encoding="utf-8"))
                except (json.JSONDecodeError, OSError):
                    continue
                if not isinstance(raw, list):
                    continue
                for item in raw:
                    if not isinstance(item, dict):
                        continue
                    payload = {**item}
                    payload.setdefault("user_id", path.stem)
                    try:
                        entries.append(MemoryEntry(**payload))
                    except (TypeError, ValueError):
                        continue
        entries.sort(key=lambda e: (e.updated_at, e.user_id, e.id), reverse=True)
        total = len(entries)
        start = (current_page - 1) * limit
        return entries[start : start + limit], total

    def save(self, user_id: str, entries: list[MemoryEntry]) -> None:
        path = self._path(user_id)
        from ..secrets import write_yaml_atomic

        write_yaml_atomic(path,
            json.dumps([asdict(e) for e in entries], ensure_ascii=False, indent=2),
        )

    def add(self, user_id: str, target: Target, content: str, **meta) -> MemoryEntry:
        entries = self.load(user_id)
        content = content.strip()
        memory_type = str(meta.get("memory_type") or infer_memory_type(content))
        if memory_type not in MEMORY_TYPES:
            memory_type = "basic"
        # Deduplicate near-identical entries (case/punctuation insensitive).
        normalized = "".join(ch.lower() for ch in content if ch.isalnum() or "\u4e00" <= ch <= "\u9fff")
        for existing in entries:
            existing_norm = "".join(ch.lower() for ch in existing.content if ch.isalnum() or "\u4e00" <= ch <= "\u9fff")
            if normalized and existing_norm and (normalized == existing_norm or normalized in existing_norm):
                existing.content = content
                existing.updated_at = time.time()
                existing.memory_type = memory_type
                self.save(user_id, entries)
                return existing
        # Update structured profile fields if explicitly extracted.
        entry = MemoryEntry(
            id=uuid.uuid4().hex[:12],
            user_id=user_id,
            target=target,
            content=content,
            write_origin=str(meta.get("write_origin", "chat")),
            session_id=str(meta.get("session_id", "")),
            tool_name=str(meta.get("tool_name", "memory")),
            memory_type=memory_type,
            expires_at=float(meta["expires_at"]) if meta.get("expires_at") else None,
            pinned=bool(meta.get("pinned", False)),
        )
        entries.append(entry)
        self.save(user_id, entries)
        return entry

    def profile(self, user_id: str) -> dict:
        entries = [e for e in self.load(user_id) if not e.archived]
        profile: dict[str, str] = {}
        text = "\n".join(e.content for e in entries)
        patterns = {
            "称呼": r"(?:叫我|称呼我|我是)\s*([\w\u4e00-\u9fff]{1,12})",
            "常驻城市": r"(?:住在|住在|所在城市|我在)([\u4e00-\u9fff]{2,12}?)(?:市|区|，|,|。|$)",
            "职业": r"(?:我是|职业是|从事)([\u4e00-\u9fff]{2,12}?)(?:，|,|。|$)",
            "回复偏好": r"(?:喜欢|偏好|希望)(.{2,24})",
        }
        for key, pattern in patterns.items():
            m = re.search(pattern, text)
            if m:
                profile[key] = m.group(1).strip()
        return profile

    def replace(self, user_id: str, entry_id: str, content: str, **meta) -> MemoryEntry | None:
        entries = self.load(user_id)
        for entry in entries:
            if entry.id == entry_id:
                entry.content = content.strip()
                entry.updated_at = time.time()
                entry.memory_type = infer_memory_type(entry.content)
                if "pinned" in meta:
                    entry.pinned = bool(meta["pinned"])
                if meta.get("expires_at"):
                    entry.expires_at = float(meta["expires_at"])
                self.save(user_id, entries)
                return entry
        return None

    def forget_user(self, user_id: str) -> int:
        entries = self.load(user_id)
        count = len(entries)
        if count:
            self.save(user_id, [])
        return count

    def update_meta(self, user_id: str, entry_id: str, **meta) -> MemoryEntry | None:
        entries = self.load(user_id)
        for entry in entries:
            if entry.id == entry_id:
                if "content" in meta and meta["content"]:
                    entry.content = str(meta["content"]).strip()
                if "memory_type" in meta and meta["memory_type"] in MEMORY_TYPES:
                    entry.memory_type = meta["memory_type"]
                if "pinned" in meta:
                    entry.pinned = bool(meta["pinned"])
                if "archived" in meta:
                    entry.archived = bool(meta["archived"])
                if "expires_at" in meta:
                    entry.expires_at = float(meta["expires_at"]) if meta["expires_at"] else None
                entry.updated_at = time.time()
                self.save(user_id, entries)
                return entry
        return None

    def cleanup_expired(self) -> int:
        count = 0
        for user_id in [p.stem for p in self.base_dir.glob("*.json")]:
            entries = self.load(user_id)
            changed = False
            for entry in entries:
                if entry.expires_at and entry.expires_at < time.time() and not entry.archived:
                    entry.archived = True
                    changed = True
                    count += 1
            if changed:
                self.save(user_id, entries)
        return count

    def remove(self, user_id: str, entry_id: str) -> bool:
        entries = self.load(user_id)
        kept = [e for e in entries if e.id != entry_id]
        if len(kept) == len(entries):
            return False
        self.save(user_id, kept)
        return True

    def find(self, user_id: str, needle: str) -> list[MemoryEntry]:
        needle = needle.strip().lower()
        if not needle:
            return []
        return [e for e in self.load(user_id) if needle in e.content.lower()]

    def render_for_prompt(self, user_id: str, max_tokens: int = 4000) -> str:
        """Renders notes for injection, newest first, trimmed to a budget."""
        entries = self.load(user_id)
        now = time.time()
        if not entries:
            return ""
        entries = [e for e in entries if not e.archived and not (e.expires_at and e.expires_at < now)]
        if not entries:
            return ""
        entries.sort(key=lambda e: (not e.pinned, -e.updated_at), reverse=True)
        lines: list[str] = []
        budget = max_tokens
        for entry in entries[: self.max_entries]:
            line = f"[{entry.id}] ({entry.target}) {entry.content}"
            cost = len(line) // 2 + 1
            if cost > budget:
                break
            budget -= cost
            lines.append(line)
        if not lines:
            return ""
        return "关于该用户的记忆（可用 memory 工具增删改）：\n" + "\n".join(lines)
