from __future__ import annotations

import json
from pathlib import Path
from typing import Any

# Results above this size are stored on disk and replaced by a reference in the
# context. Without this, one verbose tool response can consume the whole window
# and evict the conversation that defines the task.
INLINE_LIMIT_CHARS = 1200
PREVIEW_CHARS = 600


class ToolResultStore:
    """Keeps full tool output on disk while the model sees a bounded preview."""

    def __init__(self, base_dir: Path) -> None:
        self.base_dir = base_dir
        self.base_dir.mkdir(parents=True, exist_ok=True)

    def offload(self, request_id: str, index: int, payload: Any) -> dict[str, Any] | None:
        encoded = json.dumps(payload, ensure_ascii=False)
        if len(encoded) <= INLINE_LIMIT_CHARS:
            return None

        safe_request = "".join(c for c in (request_id or "unknown") if c.isalnum() or c in "-_")
        folder = self.base_dir / (safe_request or "unknown")
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / f"tool_{index}.json"
        path.write_text(encoded, encoding="utf-8")

        return {
            "ok": True,
            "truncated": True,
            "result_ref": str(path.as_posix()),
            "preview": encoded[:PREVIEW_CHARS],
            "full_size_chars": len(encoded),
            "hint": "结果过大已截断，需要完整内容时读取 result_ref 指向的文件。",
        }
