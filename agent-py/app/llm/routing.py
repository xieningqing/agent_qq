from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from ..config import LLMChannelConfig, LLMModelConfig, Settings

REASONING_HINTS = ("推理", "证明", "算法", "代码", "编程", "调试", "数学", "分析", "方案", "设计")


@dataclass
class RouteInfo:
    task_type: str
    candidates: list[LLMModelConfig] = field(default_factory=list)
    reasons: list[str] = field(default_factory=list)


def _channel_for(config, model: LLMModelConfig) -> LLMChannelConfig | None:
    return next((c for c in config.channels if c.id == model.channel_id), None)


def _with_channel(config, model: LLMModelConfig) -> LLMModelConfig:
    copy = model.model_copy()
    channel = _channel_for(config, model)
    if channel is not None:
        copy.base_url = channel.base_url or copy.base_url
        copy.api_key = channel.api_key or copy.api_key
        copy.provider = channel.provider or copy.provider
    elif not copy.api_key:
        copy.api_key = config.api_key
        copy.base_url = copy.base_url or config.base_url
    return copy


def available_models(settings: Settings) -> list[LLMModelConfig]:
    config = settings.llm
    usable: list[LLMModelConfig] = []
    for model in config.models:
        if not model.enabled:
            continue
        channel = _channel_for(config, model)
        if channel is not None and not channel.enabled:
            continue
        usable.append(model)
    if not usable:
        usable = [
            LLMModelConfig(
                id=config.default_model or "legacy",
                name="默认模型",
                model=config.model,
                base_url=config.base_url,
                api_key=config.api_key,
                temperature=config.temperature,
                max_tokens=config.max_tokens,
                enabled=True,
                capabilities=["chat", "tools", "reasoning", "long_context", "vision", "memory_extract"],
            )
        ]
    return usable


def model_has(model: LLMModelConfig, capability: str) -> bool:
    explicit = {str(c).lower() for c in (model.capabilities or [])}
    if explicit:
        return capability in explicit
    name = (model.model or "").lower()
    if capability == "vision":
        return any(key in name for key in ("vision", "-vl", "gpt-4o", "gpt-5", "gemini", "claude"))
    if capability == "reasoning":
        return any(key in name for key in ("reason", "thinking", "o1", "o3", "r1", "deepseek-r"))
    if capability == "long_context":
        return any(key in name for key in ("long", "128k", "200k", "1m", "claude", "gemini"))
    if capability == "memory_extract":
        return True
    return capability in ("chat", "tools")


def infer_task_type(message: Any, text: str) -> str:
    explicit = str(getattr(message, "model_route", "") or "").strip()
    if explicit:
        return explicit
    if getattr(message, "images", None):
        return "vision"
    if len(text or "") > 2400:
        return "long_context"
    if any(hint in (text or "") for hint in REASONING_HINTS):
        return "reasoning"
    return "chat"


def choose_route(
    settings: Settings,
    message: Any,
    *,
    task_type: str | None = None,
    explicit_memory_extract: bool = False,
) -> RouteInfo:
    config = settings.llm
    models = available_models(settings)
    by_id = {m.id: m for m in models}
    default_id = config.default_model or models[0].id
    task = "memory_extract" if explicit_memory_extract else (task_type or infer_task_type(message, getattr(message, "text", "")))

    ordered_ids: list[str] = []
    reasons: list[str] = []
    override = str(getattr(message, "model_id", "") or "").strip()
    if override and override in by_id:
        ordered_ids.append(override)
        reasons.append(f"session override {override}")

    routing = getattr(message, "routing", None) or config.routing or {}
    routing_enabled = bool(routing.get("enabled", False))
    routes = routing.get("routes") if isinstance(routing.get("routes"), dict) else {}
    route = routes.get(task) if isinstance(routes, dict) else None
    if routing_enabled and isinstance(route, dict):
        if route.get("enabled", True) is not False:
            for candidate_id in route.get("candidates") or []:
                if candidate_id in by_id and candidate_id not in ordered_ids:
                    ordered_ids.append(candidate_id)
                    reasons.append(f"route {task} -> {candidate_id}")

    if routing_enabled and not ordered_ids:
        for model in models:
            if model_has(model, task) and model.id not in ordered_ids:
                ordered_ids.append(model.id)
                reasons.append(f"capability {task} -> {model.id}")

    if default_id in by_id and default_id not in ordered_ids:
        ordered_ids.append(default_id)
    for model in models:
        if model.id not in ordered_ids:
            ordered_ids.append(model.id)
    if not ordered_ids:
        ordered_ids = [models[0].id]

    candidates = [_with_channel(config, by_id[mid]) for mid in ordered_ids if mid in by_id]
    return RouteInfo(task_type=task, candidates=candidates, reasons=reasons)


def estimate_cost(model: LLMModelConfig, prompt_tokens: int, completion_tokens: int) -> float | None:
    pricing = getattr(model, "pricing", None)
    if not isinstance(pricing, dict):
        return None
    input_price = pricing.get("input_per_million")
    output_price = pricing.get("output_per_million")
    if input_price is None and output_price is None:
        return None
    return (
        (max(0, prompt_tokens) / 1_000_000) * float(input_price or 0)
        + (max(0, completion_tokens) / 1_000_000) * float(output_price or 0)
    )
