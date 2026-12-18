from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from pathlib import Path
from collections import deque
from dataclasses import dataclass, field
from typing import Any

from ..config import Settings
from ..context import ContextManager
from ..llm import LLMClient, LLMError
from ..llm.routing import choose_route, infer_task_type
from ..mcp import McpClient
from ..memory import MemoryStore, is_trivial
from ..schemas import InboundMessage, OutboundFile, ToolCall, ToolSchema
from ..skills import SkillStore
from .authorize import MEMORY_TOOL_NAME, build_offered
from .executor import ToolExecutor
from .prompts import build_system_prompt
from .toolresults import ToolResultStore

logger = logging.getLogger(__name__)

MAX_TOOL_ROUNDS = 4


def _group_speaker(message: InboundMessage) -> str:
    name = (message.sender_name or "").strip() or "群成员"
    if message.requester_qq:
        return f"{name}（QQ {message.requester_qq}）"
    return name


def _user_text_for_model(message: InboundMessage) -> str:
    """Labels group messages with their speaker so history cannot be misattributed."""
    if message.surface != "group":
        return message.text
    body = message.text.strip()
    if not body and message.images:
        body = "[图片]"
    return f"[{_group_speaker(message)}] {body}".strip()


def _normalize_memory_text(text: str) -> str:
    return re.sub(r"[\s，。,.!?！？:：;；\"'“”‘’（）()\[\]【】-]+", "", text or "").lower()


def _parse_memory_json(text: str) -> list[dict[str, str]]:
    clean = (text or "").strip()
    if clean.startswith("```"):
        clean = re.sub(r"^```[a-zA-Z]*\s*", "", clean)
        clean = re.sub(r"\s*```$", "", clean)
    start = clean.find("[")
    end = clean.rfind("]")
    if start >= 0 and end > start:
        clean = clean[start : end + 1]
    try:
        data = json.loads(clean)
    except (json.JSONDecodeError, TypeError):
        return []
    if not isinstance(data, list):
        return []
    out: list[dict[str, str]] = []
    for item in data:
        if not isinstance(item, dict):
            continue
        target = str(item.get("target") or "user").strip()
        if target not in ("user", "memory"):
            target = "user"
        content = str(item.get("content") or "").strip()
        if content:
            out.append({"target": target, "content": content})
    return out

MEMORY_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": MEMORY_TOOL_NAME,
        "description": (
            "维护关于用户的长期记忆。action=add 新增，replace 用 id 改写，"
            "remove 用 id 删除，list 查看全部。"
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["add", "replace", "remove", "list"]},
                "target": {"type": "string", "enum": ["user", "memory"]},
                "content": {"type": "string", "description": "记忆内容，action=add/replace 时必填"},
                "id": {"type": "string", "description": "条目 id，action=replace/remove 时必填"},
            },
            "required": ["action"],
        },
    },
}



FILE_READ_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "read_attachment",
        "description": "读取用户本轮发送的附件内容（PDF、Word、Excel、PPT、文本、CSV）。不传 name 时读取第一个附件。",
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "附件文件名，可选"},
            },
        },
    },
}

FILE_CHART_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "make_chart",
        "description": "根据表格行数据生成柱状图图片并发送给用户。",
        "parameters": {
            "type": "object",
            "properties": {
                "rows": {"type": "array", "items": {"type": "object"}, "description": "每行是一条记录，如 [{month:'1月', sales:120}]"},
                "series_column": {"type": "string", "description": "标签列名"},
                "value_column": {"type": "string", "description": "数值列名"},
                "title": {"type": "string"},
            },
            "required": ["rows"],
        },
    },
}

FILE_EXPORT_TOOL_SCHEMA: dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "export_office",
        "description": "把整理后的内容导出为 Word 或 Excel 文件并发送给用户。",
        "parameters": {
            "type": "object",
            "properties": {
                "format": {"type": "string", "enum": ["docx", "xlsx"]},
                "title": {"type": "string"},
                "paragraphs": {"type": "array", "items": {"type": "string"}},
                "sheets": {"type": "object"},
            },
            "required": ["format"],
        },
    },
}

@dataclass
class TurnOutcome:
    text: str
    tokens_used: int = 0
    tool_calls: list[ToolCall] = field(default_factory=list)
    images: list[str] = field(default_factory=list)
    files: list[OutboundFile] = field(default_factory=list)
    input_tokens: int = 0
    output_tokens: int = 0
    model: str = ""
    model_id: str = ""
    channel_id: str = ""
    route_type: str = ""
    attempts: int = 0
    error: str = ""
    error_category: str = ""
    cancelled: bool = False


IMAGE_MARKDOWN_RE = re.compile(r"!\[[^\]]*\]\((https?://[^\s)]+)\)")


def extract_image_urls(text: str) -> list[str]:
    return IMAGE_MARKDOWN_RE.findall(text or "")


def strip_image_markdown(text: str) -> str:
    return IMAGE_MARKDOWN_RE.sub("", text or "").strip()


def extract_outbound_files(value: Any) -> list[OutboundFile]:
    """Finds explicit file attachments in tool results.

    Only an explicit ``files`` array is accepted - never a bare path string -
    so a tool cannot accidentally turn its output into a file upload. The
    array may sit at the top level (MCP) or under ``result`` (gateway tools).
    """
    raw_files = _find_files_array(value)
    if not isinstance(raw_files, list):
        return []
    files: list[OutboundFile] = []
    for item in raw_files:
        if not isinstance(item, dict):
            continue
        path = str(item.get("path") or "").strip()
        if not path:
            continue
        files.append(
            OutboundFile(
                path=path,
                name=str(item.get("name") or "").strip() or None,
                folder=str(item.get("folder") or "").strip() or None,
            )
        )
    return files


def _find_files_array(value: Any, depth: int = 0) -> Any:
    """Locates the ``files`` array in a tool result.

    Gateway-hosted tools answer as ``{ok, result}``: the handler's payload sits
    one level down, so a top-level-only lookup would silently drop every file
    those tools return. MCP results stay top-level. The walk is bounded and
    only follows ``result`` so an echoed model argument cannot masquerade as an
    attachment.
    """
    if not isinstance(value, dict) or depth > 3:
        return None
    if isinstance(value.get("files"), list):
        return value["files"]
    return _find_files_array(value.get("result"), depth + 1)


class AgentLoop:
    def __init__(
        self,
        settings: Settings,
        llm: LLMClient,
        context: ContextManager,
        memory: MemoryStore,
        executor: ToolExecutor,
        tool_results: ToolResultStore | None = None,
        mcp: McpClient | None = None,
        skills: SkillStore | None = None,
    ) -> None:
        self.settings = settings
        self.llm = llm
        self.context = context
        self.memory = memory
        self.executor = executor
        self.tool_results = tool_results or ToolResultStore(
            settings.memory_dir.parent / "tool_results"
        )
        self.mcp = mcp or McpClient()
        self.skills = skills
        self._recent_turns: deque[dict[str, Any]] = deque(maxlen=80)
        self._usage: dict[str, int] = {}
        memory_dir = self.settings.memory_dir
        # Production uses data/memory; custom/test stores are their own root.
        data_root = memory_dir.parent if memory_dir.name == "memory" else memory_dir
        self._usage_path = data_root / ".usage.json"
        self._turns_path = data_root / ".recent_turns.json"
        self._memory_tasks: set[asyncio.Task] = set()
        self._memory_extracting: set[str] = set()
        self._model_unhealthy_until: dict[str, float] = {}
        self._model_failures: dict[str, int] = {}
        self._load_usage()
        self._load_recent_turns()

    def _load_usage(self) -> None:
        try:
            if self._usage_path.exists():
                loaded = json.loads(self._usage_path.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    self._usage = {
                        str(key): int(value)
                        for key, value in loaded.items()
                        if str(key).count("-") == 2
                    }
        except (OSError, ValueError, TypeError):
            self._usage = {}

    def _save_usage(self) -> None:
        try:
            from ..secrets import write_yaml_atomic

            self._usage_path.parent.mkdir(parents=True, exist_ok=True)
            write_yaml_atomic(
                self._usage_path,
                json.dumps(self._usage, ensure_ascii=False, indent=2),
            )
        except OSError:
            logger.warning("failed to persist token usage")

    def _load_recent_turns(self) -> None:
        try:
            if self._turns_path.exists():
                loaded = json.loads(self._turns_path.read_text(encoding="utf-8"))
                if isinstance(loaded, list):
                    for item in loaded[-80:]:
                        if isinstance(item, dict):
                            self._recent_turns.append(item)
        except (OSError, ValueError):
            pass

    def _save_recent_turns(self) -> None:
        try:
            from ..secrets import write_yaml_atomic

            self._turns_path.parent.mkdir(parents=True, exist_ok=True)
            write_yaml_atomic(
                self._turns_path,
                json.dumps(list(self._recent_turns), ensure_ascii=False, indent=2),
            )
        except OSError:
            logger.warning("failed to persist recent turns")

    def _add_usage(self, tokens: int) -> None:
        if tokens <= 0:
            return
        day = time.strftime("%Y-%m-%d")
        self._usage[day] = self._usage.get(day, 0) + tokens
        self._save_usage()

    def _record_turn(
        self,
        message: InboundMessage,
        outcome: TurnOutcome | None,
        started: float,
        error: str = "",
    ) -> None:
        tokens = int(outcome.tokens_used) if outcome is not None else 0
        tools = [call.tool for call in outcome.tool_calls] if outcome is not None else []
        self._recent_turns.append({
            "at": time.time(),
            "session_key": message.session_key,
            "surface": message.surface,
            "requester_qq": message.requester_qq,
            "sender_name": message.sender_name,
            "tier": message.tier,
            "text": (message.text or "")[:300],
            "reply": ((outcome.text if outcome is not None else "") or "")[:300],
            "model": (outcome.model if outcome is not None and outcome.model else self.settings.llm.model),
            "input_tokens": (outcome.input_tokens if outcome is not None else 0),
            "output_tokens": (outcome.output_tokens if outcome is not None else 0),
            "tokens_used": tokens,
            "duration_ms": int((time.time() - started) * 1000),
            "tools": tools,
            "error": ((error or (outcome.error_category if outcome is not None else "")) or "")[:300],
        })
        self._save_recent_turns()
        self._add_usage(tokens)

    def model_health(self) -> dict[str, dict[str, Any]]:
        now = time.time()
        return {
            model_id: {
                "unhealthy": self._model_unhealthy_until.get(model_id, 0) > now,
                "failures": self._model_failures.get(model_id, 0),
                "retry_in_s": max(0, int(self._model_unhealthy_until.get(model_id, 0) - now)),
            }
            for model_id in set(self._model_failures) | set(self._model_unhealthy_until)
        }

    def recent_view(self, limit: int = 50) -> dict[str, Any]:
        count = max(1, min(int(limit or 50), 80))
        turns = list(self._recent_turns)[-count:]
        turns.reverse()
        today = time.strftime("%Y-%m-%d")
        return {
            "turns": turns,
            "today_tokens": self._usage.get(today, 0),
            "usage_by_day": dict(sorted(self._usage.items())[-14:]),
        }

    async def handle(self, message: InboundMessage, tools: list[ToolSchema]) -> TurnOutcome:
        started = time.time()
        try:
            outcome = await self._handle_turn(message, tools)
        except Exception as exc:
            if not message.debug:
                self._record_turn(message, None, started, f"{type(exc).__name__}: {exc}")
            raise
        if not message.debug:
            self._record_turn(message, outcome, started)
        return outcome

    async def _handle_turn(self, message: InboundMessage, tools: list[ToolSchema]) -> TurnOutcome:
        session = self.context.session(message.session_key, message.surface)

        # One gate computes what this caller may run, covering gateway tools and
        # MCP tools with the same predicate. Dispatch below consults only this set,
        # so a tool name the model invents can never be executed.
        offered = build_offered(
            message,
            gateway_tools=list(tools),
            mcp_tools=self.mcp.schemas(),
            memory_enabled=self.settings.memory.enabled,
        )
        allow_memory = offered.memory_allowed

        messages: list[dict[str, Any]] = [
            {
                "role": "system",
                "content": build_system_prompt(
                    surface=message.surface,
                    tier=message.tier,
                    allow_memory=allow_memory,
                    tool_names=offered.names,
                    persona=self.settings.persona,
                ),
            }
        ]

        if message.surface == "group":
            messages.append({
                "role": "system",
                "content": (
                    f"当前发言人是 {_group_speaker(message)}。"
                    "只接他/她这句；别人的话只是背景，别接着别人聊，"
                    "也别把别人说的话安到他/她头上。"
                ),
            })
            if message.role_prompt.strip() or message.role_name:
                messages.append({
                    "role": "system",
                    "content": f"当前群角色：{message.role_name or '自定义角色'}\n{message.role_prompt.strip()}",
                })
            if message.group_prompt.strip():
                messages.append({
                    "role": "system",
                    "content": f"本群附加要求：{message.group_prompt.strip()}",
                })


        if self.skills is not None:
            skill_selector = getattr(self.skills, "render_for_prompt", None)
            try:
                skill_prompt = skill_selector(
                    message.text if hasattr(skill_selector, "__code__") and "message" in skill_selector.__code__.co_varnames else None,
                    skill_ids=message.role_skill_ids or None,
                ) if skill_selector is not None else ""
            except TypeError:
                skill_prompt = self.skills.render_for_prompt()
            if skill_prompt:
                messages.append({"role": "system", "content": skill_prompt})

        # Memory is rendered fresh each turn rather than pinned into the session,
        # so edits and deletions take effect immediately instead of accumulating.
        # Acknowledgements ("ok", "谢谢") skip recall: it saves a lookup and keeps
        # stale notes from steering a one-word reply.
        if allow_memory and not is_trivial(message.text):
            rendered = self.memory.render_for_prompt(
                message.requester_qq, self.settings.memory.max_inject_tokens
            )
            if rendered:
                messages.append({"role": "system", "content": rendered})

        messages.extend(self.context.build_messages(message.session_key, message.surface))

        attachment_hints: list[str] = []
        for att in (message.attachments or []):
            safe_path = self._safe_attachment_path(att.path)
            if safe_path is None:
                attachment_hints.append(f"[附件:{att.name} 路径不受信任，已忽略]")
                continue
            suffix = Path(att.name).suffix.lower()
            if suffix in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"):
                attachment_hints.append(f"[附件图片:{att.name} 路径:{safe_path}]")
            else:
                from ..files.reader import read_attachment
                doc = read_attachment(safe_path, max_chars=3500)
                if doc.get("ok"):
                    preview = str(doc.get("text", ""))[:3500]
                    attachment_hints.append(f"[附件:{att.name} 类型:{doc.get('type')} 内容预览:]\n{preview}")
                else:
                    attachment_hints.append(f"[附件:{att.name} 读取失败:{doc.get('error', '未知错误')}]")
        user_text = _user_text_for_model(message)
        if attachment_hints:
            user_text = user_text + "\n\n" + "\n".join(attachment_hints)
        # OpenAI-compatible multimodal format: text plus image_url parts. The
        # string form is used when there are no images so every provider keeps
        # working unchanged.
        if message.images:
            content: Any = [{"type": "text", "text": user_text or "(图片)"}]
            for url in message.images:
                if url:
                    content.append({"type": "image_url", "image_url": {"url": url}})
            messages.append({"role": "user", "content": content})
        else:
            messages.append({"role": "user", "content": user_text})

        # De-duplicate by name one final time before the request goes out:
        # upstream rejects the whole call with "the tool name is invalid or
        # duplicated" rather than ignoring the extra entry.
        tool_payload: list[dict[str, Any]] = []
        seen_names: set[str] = set()
        for schema in offered.schemas:
            if schema.name in seen_names:
                logger.warning("skipping duplicate tool schema %r", schema.name)
                continue
            seen_names.add(schema.name)
            tool_payload.append(self._to_openai_tool(schema))
        if allow_memory and MEMORY_TOOL_NAME not in seen_names:
            tool_payload.append(MEMORY_TOOL_SCHEMA)
        if message.attachments:
            for schema in (FILE_READ_TOOL_SCHEMA, FILE_CHART_TOOL_SCHEMA, FILE_EXPORT_TOOL_SCHEMA):
                fn_name = schema["function"]["name"]
                if fn_name not in seen_names:
                    tool_payload.append(schema)
                    seen_names.add(fn_name)

        # In private chats the first message defines the task and stays pinned.
        # In groups the session is shared by many speakers, so pinning one
        # member's early message would keep pulling every later turn back to it.
        is_first_turn = (
            message.surface == "private"
            and not any(m.role == "user" for m in session.messages)
        )
        if not message.debug:
            self.context.append(
                message.session_key, message.surface, "user", user_text, pinned=is_first_turn
            )

        collected: list[ToolCall] = []
        tokens_used = 0
        input_tokens = 0
        output_tokens = 0
        final_text = ""
        tool_failed = False
        tool_index = 0
        outbound_files: list[OutboundFile] = []
        used_model = None
        used_channel_id = ""
        route_type = infer_task_type(message, message.text)
        attempts = 0
        error_text = ""
        error_category = ""
        cancelled = False
        started = time.time()
        budget_ms = max(1000, int(message.timeout_ms or self.settings.gateway.timeout_ms or 90000))
        deadline = started + budget_ms / 1000.0

        route = choose_route(self.settings, message, task_type=route_type)
        route_type = route.task_type
        if self.settings.llm.models:
            candidates = list(route.candidates)
        else:
            # Legacy/test setup with an injected LLM client and no model list.
            candidates = []

        def healthy_candidates():
            if not candidates:
                return [None]
            now = time.time()
            fresh = [c for c in candidates if self._model_unhealthy_until.get(c.id, 0) <= now]
            stale = [c for c in candidates if self._model_unhealthy_until.get(c.id, 0) > now]
            return fresh + stale

        def note_model_success(model_id: str) -> None:
            self._model_failures[model_id] = 0
            self._model_unhealthy_until.pop(model_id, None)

        def note_model_failure(model_id: str) -> None:
            failures = self._model_failures.get(model_id, 0) + 1
            self._model_failures[model_id] = failures
            if failures >= 3:
                # Controlled cooldown; a later request can still try the model again as a last resort.
                self._model_unhealthy_until[model_id] = time.time() + min(60, 5 * 2 ** (failures - 3))

        for round_index in range(MAX_TOOL_ROUNDS):
            remaining = deadline - time.time()
            if remaining <= 0.05:
                error_category = "timeout"
                error_text = "本轮处理超过了时间预算，请稍后重试"
                session.has_open_task = True
                break

            result = None
            last_exc: LLMError | None = None
            for model in healthy_candidates():
                remaining = deadline - time.time()
                if remaining <= 0.05:
                    error_category = "timeout"
                    error_text = "本轮处理超过了时间预算，请稍后重试"
                    break
                attempts += 1
                candidate_llm = self.llm if model is None else LLMClient(model)
                try:
                    result = await candidate_llm.complete(
                        messages,
                        tool_payload or None,
                        timeout=min(45.0, max(1.0, remaining)),
                    )
                except LLMError as exc:
                    last_exc = exc
                    error_text = str(exc)
                    error_category = exc.category
                    note_model_failure(model.id if model is not None else "default")
                    continue
                except Exception as exc:  # transport/protocol bug should not kill the service
                    last_exc = LLMError(str(exc), category="internal", retryable=False)
                    error_text = str(exc)
                    error_category = "internal"
                    note_model_failure(model.id if model is not None else "default")
                    continue

                if not result.tool_calls and not (result.content or "").strip():
                    last_exc = LLMError("模型返回了空内容", category="empty_response", retryable=True)
                    error_text = str(last_exc)
                    error_category = "empty_response"
                    note_model_failure(model.id if model is not None else "default")
                    result = None
                    continue

                note_model_success(model.id if model is not None else "default")
                used_model = model
                used_channel_id = model.channel_id if model is not None else ""
                last_exc = None
                error_text = ""
                error_category = ""
                break

            if result is None:
                session.has_open_task = True
                if last_exc is not None and last_exc.category in {"auth", "bad_request", "context"}:
                    # Authentication/configuration errors should not be retried forever.
                    pass
                if not final_text:
                    final_text = f"模型调用失败：{error_text or '服务暂不可用'}"
                error_category = error_category or "failed"
                break

            input_tokens += int(getattr(result, "prompt_tokens", 0) or 0)
            output_tokens += int(getattr(result, "completion_tokens", 0) or 0)
            tokens_used += int(result.total_tokens or 0)

            if not result.tool_calls:
                final_text = result.content
                break

            messages.append(
                {
                    "role": "assistant",
                    "content": result.content or None,
                    "tool_calls": [
                        {
                            "id": c["id"] or f"call_{round_index}_{i}",
                            "type": "function",
                            "function": {
                                "name": c["name"],
                                "arguments": json.dumps(c["args"], ensure_ascii=False),
                            },
                        }
                        for i, c in enumerate(result.tool_calls)
                    ],
                }
            )

            for idx, call in enumerate(result.tool_calls):
                name, args = call["name"], call["args"]
                output = await self._dispatch(message, offered, name, args)
                if not (isinstance(output, dict) and output.get("ok") is False):
                    outbound_files.extend(extract_outbound_files(output))
                collected.append(
                    ToolCall(
                        tool=name,
                        args=args,
                        group_visibility=offered.visibility_of(name),
                    )
                )
                if isinstance(output, dict) and output.get("ok") is False:
                    tool_failed = True

                tool_index += 1
                # Oversized results go to disk; the model sees a bounded preview
                # plus a reference, so one verbose response cannot eat the window.
                offloaded = self.tool_results.offload(message.request_id, tool_index, output)
                content = json.dumps(offloaded or output, ensure_ascii=False)
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": call.get("id") or f"call_{round_index}_{idx}",
                        "content": content,
                    }
                )
        else:
            final_text = "这个问题需要太多步骤，我先停下了。可以拆成小一点的问题再问我。"
            tool_failed = True

        if final_text and not message.debug:
            self.context.append(message.session_key, message.surface, "assistant", final_text)

        # A turn that ended on a failed or unfinished tool has unfinished business,
        # so the session survives the idle timeout instead of being reaped mid-task.
        session.has_open_task = tool_failed or bool(error_category)

        # Some models answer with markdown images; keep them as URLs so QQ can
        # send them as image segments instead of raw markdown text.
        reply_images = extract_image_urls(final_text)
        clean_text = strip_image_markdown(final_text) if reply_images else final_text

        if (
            message.surface == "private"
            and allow_memory
            and self.settings.memory.enabled
            and self.settings.memory.auto_extract
            and final_text.strip()
            and not is_trivial(message.text)
            and not message.debug
        ):
            self._schedule_auto_extract_memory(message)

        return TurnOutcome(
            text=clean_text,
            tokens_used=tokens_used,
            tool_calls=collected,
            images=reply_images,
            files=outbound_files,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            model=used_model.model if used_model else "",
            model_id=used_model.id if used_model else "",
            channel_id=used_channel_id,
            route_type=route_type,
            attempts=attempts,
            error=error_text,
            error_category=error_category,
            cancelled=cancelled,
        )

    def _schedule_auto_extract_memory(self, message: InboundMessage) -> None:
        every = max(1, int(self.settings.memory.auto_extract_every or 6))
        session = self.context.session(message.session_key, message.surface)
        session.memory_turns += 1
        if session.memory_turns < every:
            return
        session.memory_turns = 0
        if message.session_key in self._memory_extracting:
            return
        self._memory_extracting.add(message.session_key)
        snapshot = message.model_copy()
        task = asyncio.create_task(self._run_auto_extract(snapshot))
        self._memory_tasks.add(task)
        task.add_done_callback(self._memory_tasks.discard)

    async def _run_auto_extract(self, message: InboundMessage) -> None:
        try:
            await self._extract_memories(message)
        except Exception as exc:  # noqa: BLE001 - extraction must never break the reply
            logger.warning("auto memory extraction failed: %s", exc)
        finally:
            self._memory_extracting.discard(message.session_key)

    async def _extract_memories(self, message: InboundMessage) -> None:
        session = self.context.session(message.session_key, message.surface)
        recent = session.messages[-12:]
        transcript = "\n".join(
            f"{'用户' if item.role == 'user' else '助手'}: {item.content[:400]}"
            for item in recent
        )
        if not transcript.strip():
            return
        existing = self.memory.load(message.requester_qq)
        existing_text = "\n".join(f"- ({entry.target}) {entry.content}" for entry in existing[-40:])
        prompt = (
            "你是记忆整理助手。只输出 JSON 数组，不要解释。\n"
            "从下面的私聊对话中提炼关于用户的长期稳定信息（称呼、所在城市、职业、偏好、习惯、重要关系等）。\n"
            "不要记录一次性内容、临时任务、闲聊和助手的自我描述；没有值得记录的输出 []。\n"
            '每项格式：{"target":"user","content":"..."}；target 可以是 user（关于用户）或 memory（助手备忘）。最多 3 条。'
        )
        user = f"已有记忆：\n{existing_text or '（无）'}\n\n最近对话：\n{transcript}"
        result = None
        if not self.settings.llm.models:
            result = await self.llm.complete(
                [{"role": "system", "content": prompt}, {"role": "user", "content": user}],
                None,
            )
        else:
            extract_route = choose_route(self.settings, message, explicit_memory_extract=True)
            for candidate in extract_route.candidates:
                try:
                    result = await LLMClient(candidate).complete(
                        [{"role": "system", "content": prompt}, {"role": "user", "content": user}],
                        None,
                    )
                    if (result.content or "").strip():
                        break
                except LLMError as exc:
                    logger.warning("memory extraction model failed: %s", exc)
                    result = None
        if result is None:
            return
        self._add_usage(result.total_tokens)
        candidates = _parse_memory_json(result.content or "")
        if not candidates:
            return
        seen = {_normalize_memory_text(entry.content) for entry in existing}
        added = 0
        for item in candidates:
            target = item["target"]
            content = item["content"].strip()
            key = _normalize_memory_text(content)
            if not key or key in seen or any(key in old or old in key for old in seen if old):
                continue
            self.memory.add(
                message.requester_qq,
                target,
                content[:300],
                write_origin="auto",
                session_id=message.session_key,
            )
            seen.add(key)
            added += 1
            if added >= 3:
                break

    async def _dispatch(
        self,
        message: InboundMessage,
        offered: Any,
        name: str,
        args: dict[str, Any],
    ) -> dict[str, Any]:
        """
        Runs one tool call, refusing anything outside the offered set.

        This is the only place a tool executes. Refusals are reported rather than
        raised so the model sees the denial and can answer instead of hanging.
        """
        if not offered.allows(name):
            logger.warning(
                "tool refused: not offered",
                extra={"tool": name, "tier": message.tier, "requester": message.requester_qq},
            )
            return {"ok": False, "error": f"工具不可用或未授权：{name}"}

        if name == MEMORY_TOOL_NAME:
            if not offered.memory_allowed:
                return {"ok": False, "error": "当前会话不能使用记忆工具"}
            if message.debug:
                return {"ok": True, "simulated": True, "action": args.get("action") or "unknown", "note": "调试模式未写入记忆"}
            output = self._handle_memory(message, args)
            self._pin_confirmed_fact(message, args, output)
            return output

        if message.debug:
            return {"ok": True, "simulated": True, "tool": name, "args": args, "note": "调试模式未执行外部工具"}

        if name == "read_attachment":
            from ..files.reader import read_document
            wanted = str(args.get("name") or "").strip()
            attachments = message.attachments or []
            target = next((a for a in attachments if not wanted or a.name == wanted), attachments[0] if attachments else None)
            if target is None:
                return {"ok": False, "error": "本轮没有可读取的附件"}
            safe = self._safe_attachment_path(target.path)
            if safe is None:
                return {"ok": False, "error": "附件路径不在允许的输出目录中"}
            return read_document(safe)
        if name == "make_chart":
            from ..files.reader import make_chart
            output_dir = self.settings.memory_dir.parent.parent / "output" / "generated" / (message.request_id or "manual")
            rows = args.get("rows")
            if not isinstance(rows, list):
                return {"ok": False, "error": "rows 必须是对象数组"}
            result = make_chart(rows, output_dir, str(args.get("series_column") or ""), str(args.get("value_column") or ""), str(args.get("title") or ""))
            if result.get("ok"):
                return {**result, "files": [{"path": result["path"], "name": result.get("name", "chart.png")}]}
            return result
        if name == "export_office":
            from ..files.reader import export_docx, export_xlsx
            output_dir = self.settings.memory_dir.parent.parent / "output" / "generated" / (message.request_id or "manual")
            fmt = str(args.get("format") or "docx")
            if fmt == "xlsx":
                sheets = args.get("sheets") if isinstance(args.get("sheets"), dict) else {"Sheet1": []}
                result = export_xlsx(sheets, output_dir)
            else:
                paragraphs = args.get("paragraphs") if isinstance(args.get("paragraphs"), list) else []
                result = export_docx(str(args.get("title") or "文档"), [str(p) for p in paragraphs], output_dir)
            if result.get("ok"):
                return {**result, "files": [{"path": result["path"], "name": result.get("name", "result")}]}
            return result
        if self._is_mcp_tool(name):
            # Pass the caller's tier through: the MCP client re-checks rather
            # than trusting that this name reached dispatch legitimately.
            return await self.mcp.call(
                name, args, tier=message.tier, allowed_tools=message.allowed_tools
            )

        return await self.executor.execute(name, args, self._tool_context(message))

    def _safe_attachment_path(self, raw_path: str) -> Path | None:
        root = (self.settings.memory_dir.parent.parent / "output").resolve()
        try:
            path = Path(raw_path).resolve()
            path.relative_to(root)
            return path if path.exists() else None
        except (ValueError, OSError):
            return None

    def _is_mcp_tool(self, name: str) -> bool:
        return any(t.name == name for t in self.mcp.schemas())

    def _pin_confirmed_fact(
        self, message: InboundMessage, args: dict[str, Any], output: dict[str, Any]
    ) -> None:
        """A successful memory write is a confirmed fact, so it is pinned."""
        if not isinstance(output, dict) or not output.get("ok"):
            return
        action = str(args.get("action") or "")
        content = str(args.get("content") or "").strip()
        if action in ("add", "replace") and content:
            self.context.pin_fact(message.session_key, message.surface, content)

    def _tool_context(self, message: InboundMessage) -> dict[str, Any]:
        return {
            "session_key": message.session_key,
            "surface": message.surface,
            "requester_qq": message.requester_qq,
            "tier": message.tier,
            "allowed_tools": message.allowed_tools,
            "group_id": message.group_id,
            "message_id": message.message_id,
            "request_id": message.request_id,
        }

    def _handle_memory(self, message: InboundMessage, args: dict[str, Any]) -> dict[str, Any]:
        action = str(args.get("action") or "")
        user_id = message.requester_qq
        if action == "add":
            content = str(args.get("content") or "").strip()
            target = args.get("target") or "user"
            if not content:
                return {"ok": False, "error": "content 不能为空"}
            if target not in ("user", "memory"):
                return {"ok": False, "error": "target 必须是 user 或 memory"}
            entry = self.memory.add(
                user_id,
                target,
                content,
                write_origin="chat",
                session_id=message.session_key,
            )
            return {"ok": True, "id": entry.id}
        if action == "replace":
            entry_id = str(args.get("id") or "")
            content = str(args.get("content") or "").strip()
            if not entry_id or not content:
                return {"ok": False, "error": "replace 需要 id 和 content"}
            updated = self.memory.replace(user_id, entry_id, content)
            return {"ok": bool(updated), "id": entry_id}
        if action == "remove":
            entry_id = str(args.get("id") or "")
            if not entry_id:
                return {"ok": False, "error": "remove 需要 id"}
            return {"ok": self.memory.remove(user_id, entry_id)}
        if action == "list":
            entries = self.memory.load(user_id)
            return {
                "ok": True,
                "entries": [
                    {"id": e.id, "target": e.target, "content": e.content,
                     "write_origin": e.write_origin, "updated_at": e.updated_at}
                    for e in entries
                ],
            }
        return {"ok": False, "error": f"未知 action: {action}"}

    @staticmethod
    def _to_openai_tool(schema: ToolSchema) -> dict[str, Any]:
        return {
            "type": "function",
            "function": {
                "name": schema.name,
                "description": schema.description,
                "parameters": schema.parameters or {"type": "object", "properties": {}},
            },
        }
