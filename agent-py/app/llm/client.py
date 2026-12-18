from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

import httpx

from ..config import LLMConfig


@dataclass
class LLMResult:
    content: str = ""
    tool_calls: list[dict[str, Any]] = field(default_factory=list)
    prompt_tokens: int = 0
    completion_tokens: int = 0

    @property
    def total_tokens(self) -> int:
        return self.prompt_tokens + self.completion_tokens


class LLMError(RuntimeError):
    def __init__(self, message: str, *, category: str = "unknown", retryable: bool = False) -> None:
        super().__init__(message)
        self.category = category
        self.retryable = retryable


class LLMClient:
    """OpenAI-compatible chat completions client. Works with any gateway that
    speaks the same wire format, so the provider is a config value."""

    def __init__(self, config: LLMConfig) -> None:
        self.config = config

    async def complete(
        self,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None = None,
        timeout: float = 90.0,
    ) -> LLMResult:
        if not self.config.api_key:
            raise LLMError("LLM api_key 未配置，请设置 config/agent.yaml 或 LLM_API_KEY 环境变量")

        url = self.config.base_url.rstrip("/") + "/chat/completions"
        payload: dict[str, Any] = {
            "model": self.config.model,
            "messages": messages,
            "temperature": self.config.temperature,
            "max_tokens": self.config.max_tokens,
        }
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"

        try:
            async with httpx.AsyncClient(timeout=timeout) as client:
                resp = await client.post(
                    url,
                    json=payload,
                    headers={
                        "authorization": f"Bearer {self.config.api_key}",
                        "content-type": "application/json",
                    },
                )
        except httpx.TimeoutException as exc:
            raise LLMError(
                f"模型响应超时（{int(timeout)} 秒），请稍后重试或换一个更快的模型",
                category="timeout",
                retryable=True,
            ) from exc
        except httpx.HTTPError as exc:
            raise LLMError(
                f"无法连接模型服务：{type(exc).__name__}",
                category="network",
                retryable=True,
            ) from exc
        if resp.status_code >= 400:
            detail = resp.text[:400]
            if resp.status_code in (401, 403):
                raise LLMError(f"LLM 认证失败（HTTP {resp.status_code}）：{detail}", category="auth")
            if resp.status_code == 429:
                raise LLMError(f"LLM 限流（HTTP 429）：{detail}", category="rate_limit", retryable=True)
            if resp.status_code >= 500:
                raise LLMError(f"LLM 服务异常（HTTP {resp.status_code}）：{detail}", category="server", retryable=True)
            category = "context" if "context" in detail.lower() and ("length" in detail.lower() or "token" in detail.lower()) else "bad_request"
            raise LLMError(f"LLM 返回 {resp.status_code}: {detail}", category=category, retryable=False)

        try:
            data = resp.json()
        except ValueError as exc:
            raise LLMError(f"模型返回了无效 JSON（HTTP {resp.status_code}）", category="invalid_json", retryable=True) from exc
        if not isinstance(data, dict):
            raise LLMError("模型返回了无效响应结构", category="invalid_json", retryable=True)
        choices = data.get("choices")
        choice = (choices[0] if isinstance(choices, list) and choices and isinstance(choices[0], dict) else {})
        message = choice.get("message") or {}
        if not isinstance(message, dict):
            message = {}
        usage = data.get("usage") or {}

        calls: list[dict[str, Any]] = []
        for call in message.get("tool_calls") or []:
            fn = call.get("function") or {}
            raw_args = fn.get("arguments") or "{}"
            try:
                parsed = json.loads(raw_args) if isinstance(raw_args, str) else (raw_args or {})
            except json.JSONDecodeError:
                parsed = {}
            calls.append({"id": call.get("id") or "", "name": fn.get("name") or "", "args": parsed})

        return LLMResult(
            content=(message.get("content") or "").strip(),
            tool_calls=calls,
            prompt_tokens=int(usage.get("prompt_tokens") or 0),
            completion_tokens=int(usage.get("completion_tokens") or 0),
        )
