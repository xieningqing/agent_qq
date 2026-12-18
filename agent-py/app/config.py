from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Literal

import yaml
from pydantic import BaseModel, Field

REPO_ROOT = Path(__file__).resolve().parents[2]


class LLMChannelConfig(BaseModel):
    id: str
    name: str = ""
    provider: str = "openai"
    base_url: str = "https://api.openai.com/v1"
    api_key: str = ""
    enabled: bool = True


class LLMModelConfig(BaseModel):
    id: str
    name: str = ""
    channel_id: str = ""
    model: str = "gpt-4o-mini"
    temperature: float = 0.3
    max_tokens: int = 1024
    enabled: bool = True
    capabilities: list[str] = Field(default_factory=list)
    # Legacy fields from the first multi-model shape. They are retained so an
    # existing config can be migrated without losing its connection details.
    provider: str = ""
    base_url: str = ""
    api_key: str = ""


class LLMConfig(BaseModel):
    provider: str = "openai"
    base_url: str = "https://api.openai.com/v1"
    api_key: str = ""
    model: str = "gpt-4o-mini"
    temperature: float = 0.3
    max_tokens: int = 1024
    # Multiple saved channels/models. The legacy fields above mirror the
    # selected default so the rest of the agent can keep using one live object.
    channels: list[LLMChannelConfig] = Field(default_factory=list)
    models: list[LLMModelConfig] = Field(default_factory=list)
    default_model: str = ""
    routing: dict[str, Any] = Field(default_factory=dict)


class ChatBehaviorConfig(BaseModel):
    merge_window_ms: int = 0
    group_follow_up_seconds: int = 0
    progress_after_ms: int = 8000
    progress_interval_ms: int = 12000
    queue_max_pending: int = 12
    cancel_keywords: list[str] = Field(default_factory=lambda: ["停止", "取消", "算了", "别查了", "stop", "cancel"])


def _channel_for_model(
    config: LLMConfig, model: LLMModelConfig
) -> LLMChannelConfig | None:
    if model.channel_id:
        found = next((c for c in config.channels if c.id == model.channel_id), None)
        if found is not None:
            return found
    if model.base_url or model.api_key:
        return LLMChannelConfig(
            id=f"legacy:{model.id}",
            name=model.name or model.id,
            provider=model.provider or config.provider,
            base_url=model.base_url or config.base_url,
            api_key=model.api_key or config.api_key,
        )
    return None


def _selected_model(config: LLMConfig) -> LLMModelConfig | None:
    if not config.models:
        return None
    selected = next((m for m in config.models if m.id == config.default_model), None)
    if selected and selected.enabled and _model_is_active(config, selected):
        return selected
    return next((m for m in config.models if _model_is_active(config, m)), None)


def _model_is_active(config: LLMConfig, model: LLMModelConfig) -> bool:
    if not model.enabled:
        return False
    channel = _channel_for_model(config, model)
    return channel is None or channel.enabled


def sync_active_llm(config: LLMConfig) -> LLMModelConfig | None:
    """Copies the selected model into the legacy fields used at runtime."""
    selected = _selected_model(config)
    if selected is None:
        return None
    config.default_model = selected.id
    channel = _channel_for_model(config, selected)
    if channel is not None:
        config.provider = channel.provider
        config.base_url = channel.base_url
        config.api_key = channel.api_key
    config.model = selected.model
    config.temperature = selected.temperature
    config.max_tokens = selected.max_tokens
    return selected


def migrate_legacy_llm(config: LLMConfig) -> bool:
    """Upgrades both legacy shapes into channels + models without data loss."""
    changed = False
    existing_channels = {channel.id: channel for channel in config.channels}

    def channel_id_for(model: LLMModelConfig, index: int) -> str:
        nonlocal changed
        if model.channel_id and model.channel_id in existing_channels:
            return model.channel_id
        candidate = LLMChannelConfig(
            id="",
            name=model.name or config.model,
            provider=model.provider or config.provider,
            base_url=model.base_url or config.base_url,
            api_key=model.api_key or config.api_key,
        )
        for channel in config.channels:
            if (
                channel.provider == candidate.provider
                and channel.base_url == candidate.base_url
                and channel.api_key == candidate.api_key
            ):
                model.channel_id = channel.id
                changed = True
                return channel.id
        base = "default" if not config.channels else f"channel-{index + 1}"
        channel_id = base
        suffix = 2
        while channel_id in existing_channels:
            channel_id = f"{base}-{suffix}"
            suffix += 1
        candidate.id = channel_id
        config.channels.append(candidate)
        existing_channels[channel_id] = candidate
        model.channel_id = channel_id
        changed = True
        return channel_id

    if not config.models:
        if not (config.base_url or config.api_key or config.model):
            return changed
        single_channel = config.channels[0].id if len(config.channels) == 1 else ""
        config.models = [
            LLMModelConfig(
                id="default",
                name="默认模型",
                channel_id=single_channel,
                model=config.model,
                temperature=config.temperature,
                max_tokens=config.max_tokens,
                enabled=True,
            )
        ]
        changed = True

    for index, model in enumerate(config.models):
        channel_id_for(model, index)

    if not config.default_model:
        active = _selected_model(config)
        if active is not None:
            config.default_model = active.id
            changed = True
    return changed


class AgentServiceConfig(BaseModel):
    host: str = "127.0.0.1"
    port: int = 8000
    log_level: str = "info"
    # Shared secret the gateway must present. Empty means "no auth", which is
    # only acceptable while bound to loopback.
    auth_token: str = ""


class GatewayRef(BaseModel):
    base_url: str = "http://127.0.0.1:8002"
    timeout_ms: int = 30000
    auth_token: str = ""


class MemoryConfig(BaseModel):
    enabled: bool = True
    max_entries: int = 200
    max_inject_tokens: int = 4000
    auto_extract: bool = True
    auto_extract_every: int = 6
    store_path: str = "data/memory"


class ContextConfig(BaseModel):
    max_messages: int = 20
    max_tokens: int = 6000
    summary_target_tokens: int = 300
    private_idle_seconds: int = 1800
    group_idle_seconds: int = 600


class PersonaConfig(BaseModel):
    """Admin-editable identity and tone applied to the system prompt."""

    name: str = "小助手"
    identity: str = ""
    style: str = ""
    reply_length: Literal["short", "normal", "detailed"] = "normal"


class McpServerConfig(BaseModel):
    name: str
    transport: str = "stdio"
    endpoint: str | None = None
    command: str | None = None
    args: list[str] = Field(default_factory=list)
    cwd: str | None = None
    allowed_tiers: list[str] = Field(default_factory=lambda: ["owner", "authorized"])
    group_visibility: str = "private_reply"
    enabled: bool = True


class Settings(BaseModel):
    service: AgentServiceConfig = Field(default_factory=AgentServiceConfig)
    llm: LLMConfig = Field(default_factory=LLMConfig)
    gateway: GatewayRef = Field(default_factory=GatewayRef)
    persona: PersonaConfig = Field(default_factory=PersonaConfig)
    memory: MemoryConfig = Field(default_factory=MemoryConfig)
    context: ContextConfig = Field(default_factory=ContextConfig)
    mcp_servers: list[McpServerConfig] = Field(default_factory=list)
    chat: ChatBehaviorConfig = Field(default_factory=ChatBehaviorConfig)
    group_roles: dict[str, dict[str, Any]] = Field(default_factory=dict)
    price_monitors: list[dict[str, Any]] = Field(default_factory=list)

    @property
    def memory_dir(self) -> Path:
        path = Path(self.memory.store_path)
        return path if path.is_absolute() else REPO_ROOT / path

    def resolved_mcp_servers(self) -> list[dict[str, Any]]:
        """Returns server dicts with stdio paths made absolute."""
        out: list[dict[str, Any]] = []
        for server in self.mcp_servers:
            item = server.model_dump()
            endpoint = item.get("endpoint")
            if endpoint and item.get("transport") == "stdio":
                item["endpoint"] = _absolutize(endpoint)
            item["args"] = [_absolutize(a) for a in (item.get("args") or [])]
            out.append(item)
        return out


def _absolutize(value: str) -> str:
    """Resolves a repo-relative path, leaving bare flags and command names alone."""
    if not value:
        return value
    if value.startswith("-"):
        return value
    candidate = Path(value)
    if candidate.is_absolute():
        return value
    looks_like_path = candidate.suffix != "" or "/" in value or "\\" in value
    if not looks_like_path:
        return value
    resolved = REPO_ROOT / candidate
    return str(resolved) if resolved.exists() else value


def _deep_merge(base: dict[str, Any], override: dict[str, Any]) -> dict[str, Any]:
    out = dict(base)
    for key, value in override.items():
        if value is None:
            continue
        current = out.get(key)
        if isinstance(current, dict) and isinstance(value, dict):
            out[key] = _deep_merge(current, value)
        else:
            out[key] = value
    return out


# Secrets and any value changed from the admin page land here instead of in
# agent.yaml. Keeping them in a separate, gitignored file preserves the comments
# in the main config and keeps keys out of version control.
LOCAL_OVERRIDE = REPO_ROOT / "config" / "agent.local.yaml"


def _read_yaml(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    try:
        return yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    except yaml.YAMLError:
        return {}


def load_settings(path: str | Path | None = None) -> Settings:
    """Loads agent config.

    Precedence, lowest to highest: environment defaults, agent.yaml,
    agent.local.yaml. The management page writes agent.local.yaml, so its
    saved model/channel choices must survive a restart instead of being
    overwritten by the deployment's starter values in LLM_* env vars.
    """
    target = Path(path) if path else REPO_ROOT / "config" / "agent.yaml"
    env_model = os.environ.get("LLM_MODEL")
    env_base = os.environ.get("LLM_BASE_URL")
    env_key = os.environ.get("LLM_API_KEY") or os.environ.get("OPENAI_API_KEY")
    env_defaults: dict[str, Any] = {"llm": {}}
    if env_model:
        env_defaults["llm"]["model"] = env_model
    if env_base:
        env_defaults["llm"]["base_url"] = env_base
    if env_key:
        env_defaults["llm"]["api_key"] = env_key
    raw: dict[str, Any] = _read_yaml(target)
    if env_defaults["llm"]:
        raw = _deep_merge(env_defaults, raw)
    # Only layer the local override when using the default config path; an
    # explicit path means the caller wants exactly that file.
    if path is None:
        raw = _deep_merge(raw, _read_yaml(LOCAL_OVERRIDE))

        from .secrets import (
            default_config_store,
            default_secret_store,
            load_encrypted_channels,
            load_stored_config,
        )

        load_stored_config(raw, default_config_store())
        load_encrypted_channels(raw, default_secret_store())

    if os.environ.get("GATEWAY_BASE_URL"):
        raw = _deep_merge(
            raw, {"gateway": {"base_url": os.environ["GATEWAY_BASE_URL"]}}
        )
    if os.environ.get("GATEWAY_AUTH_TOKEN"):
        raw = _deep_merge(
            raw, {"gateway": {"auth_token": os.environ["GATEWAY_AUTH_TOKEN"]}}
        )
    if os.environ.get("AGENT_AUTH_TOKEN"):
        raw = _deep_merge(
            raw, {"service": {"auth_token": os.environ["AGENT_AUTH_TOKEN"]}}
        )
    if os.environ.get("AGENT_HOST"):
        raw = _deep_merge(raw, {"service": {"host": os.environ["AGENT_HOST"]}})

    # MCP servers live in the gateway config, which is the single source of truth
    # for which servers exist, unless agent.yaml defines its own list.
    if not raw.get("mcp_servers"):
        gateway_cfg = Path(os.environ.get("GATEWAY_CONFIG_PATH") or REPO_ROOT / "config" / "gateway.yaml")
        if gateway_cfg.exists():
            try:
                gw = yaml.safe_load(gateway_cfg.read_text(encoding="utf-8")) or {}
                servers = gw.get("mcp_servers") or []
                if servers:
                    raw = _deep_merge(raw, {"mcp_servers": servers})
            except yaml.YAMLError:
                pass

    settings = Settings.model_validate(raw)
    migrate_legacy_llm(settings.llm)
    # Environment key precedence is an explicit deployment contract: a key
    # injected into the container always wins over a stored one.
    if env_key:
        settings.llm.api_key = env_key
    if settings.llm.models:
        selected = _selected_model(settings.llm)
        if selected is not None:
            channel = _channel_for_model(settings.llm, selected)
            if channel is None and len(settings.llm.channels) == 1:
                channel = settings.llm.channels[0]
            if channel is not None:
                if env_key:
                    channel.api_key = env_key
        sync_active_llm(settings.llm)
    return settings
