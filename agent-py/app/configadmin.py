from __future__ import annotations

import logging
import os
from contextlib import nullcontext
from typing import Any
from urllib.parse import urlparse

import httpx
import yaml

from .config import (
    LLMChannelConfig,
    LLMModelConfig,
    LOCAL_OVERRIDE,
    Settings,
    _deep_merge,
    _read_yaml,
    migrate_legacy_llm,
    sync_active_llm,
)
from .configstore import ConfigStore

logger = logging.getLogger(__name__)

# Fields the admin page may change while the service runs. Anything not listed
# here stays file-only, so a bad request cannot reconfigure the whole service.
EDITABLE_LLM = {
    "base_url",
    "api_key",
    "model",
    "temperature",
    "max_tokens",
    "models",
    "channels",
    "default_model",
    "routing",
}
EDITABLE_MODEL_FIELDS = {
    "id",
    "name",
    "channel_id",
    "model",
    "temperature",
    "max_tokens",
    "enabled",
    "capabilities",
}
EDITABLE_CHANNEL_FIELDS = {
    "id",
    "name",
    "provider",
    "base_url",
    "api_key",
    "clear_key",
    "enabled",
}
EDITABLE_CONTEXT = {"max_messages", "max_tokens", "summary_target_tokens"}
EDITABLE_PERSONA = {"name", "identity", "style", "reply_length"}
EDITABLE_MEMORY = {"enabled", "max_inject_tokens", "auto_extract"}

# Never echoed back over HTTP, not even masked-with-a-preview: the response is
# only ever "is it set" plus the last few characters.
SECRET_FIELDS = {"api_key"}


def _mask(secret: str) -> str:
    if not secret:
        return ""
    if len(secret) <= 4:
        return "*" * len(secret)
    return "*" * (len(secret) - 4) + secret[-4:]


def _extract_model_ids(data: Any) -> list[str]:
    """Reads model identifiers from common OpenAI-compatible /models shapes."""
    items: Any = []
    if isinstance(data, dict):
        for key in ("data", "models", "result"):
            if isinstance(data.get(key), list):
                items = data[key]
                break
    elif isinstance(data, list):
        items = data
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if isinstance(item, str):
            model_id = item
        elif isinstance(item, dict):
            model_id = item.get("id") or item.get("model") or item.get("name") or ""
            if not isinstance(model_id, str):
                continue
        else:
            continue
        model_id = model_id.strip()
        if model_id and model_id not in seen:
            seen.add(model_id)
            out.append(model_id)
        if len(out) >= 500:
            break
    return out


class ConfigManager:
    """Owns the live settings object and persists admin-page changes.

    The settings object is mutated in place rather than replaced, because
    components hold references to its sub-objects (LLMClient keeps settings.llm).
    Replacing the object would leave those references pointing at stale values.
    """

    def __init__(
        self,
        settings: Settings,
        secret_store: Any | None = None,
        config_store: ConfigStore | None = None,
    ) -> None:
        self.settings = settings
        self.secret_store = secret_store
        self.config_store = config_store
        self.revision = 1

    def snapshot(self) -> dict[str, Any]:
        """Returns the editable view with secrets masked."""
        revision = getattr(self, "revision", 1)
        # A legacy config is upgraded in memory when the admin page first reads
        # it. It is written only after the user saves, so startup stays read-only.
        if migrate_legacy_llm(self.settings.llm):
            logger.info("legacy llm config exposed as default model entry")
        s = self.settings
        return {
            "_revision": revision,
            "llm": {
                "base_url": s.llm.base_url,
                "model": s.llm.model,
                "temperature": s.llm.temperature,
                "max_tokens": s.llm.max_tokens,
                "api_key_set": bool(s.llm.api_key),
                "api_key_masked": _mask(s.llm.api_key),
                "default_model": s.llm.default_model,
                "routing": s.llm.routing,
                "channels": [self._channel_snapshot(c) for c in s.llm.channels],
                "models": [self._model_snapshot(m) for m in s.llm.models],
            },
            "memory": {
                "enabled": s.memory.enabled,
                "max_inject_tokens": s.memory.max_inject_tokens,
                "max_entries": s.memory.max_entries,
                "auto_extract": s.memory.auto_extract,
            },
            "context": {
                "max_messages": s.context.max_messages,
                "max_tokens": s.context.max_tokens,
                "summary_target_tokens": s.context.summary_target_tokens,
            },
            "persona": s.persona.model_dump(),
        }

    def health(self) -> dict[str, Any]:
        active = self._active_model()
        channel = next(
            (c for c in self.settings.llm.channels if c.id == active.channel_id),
            None,
        )
        return {
            "model": active.model,
            "llm_configured": bool(
                channel.api_key if channel else self.settings.llm.api_key
            ),
            "llm_base_url": channel.base_url if channel else self.settings.llm.base_url,
            "llm_models": len(self.settings.llm.models),
            "llm_channels": len(self.settings.llm.channels),
            "llm_default_model": active.id,
        }

    def secret_status(self) -> dict[str, Any]:
        store = self.secret_store
        if store is None:
            raise RuntimeError("加密存储未配置")
        return {
            "ok": True,
            "storage": "sqlite-aes-256-gcm",
            "database": store.path.name,
            "master_key_source": "environment" if os.environ.get("SECRET_ENCRYPTION_KEY") else "file",
            "configured": store.path.exists(),
            "channels": [
                {
                    "id": channel["id"],
                    "name": channel["name"],
                    "api_key_set": channel["api_key_set"],
                    "api_key_masked": channel["api_key_masked"],
                }
                for channel in self.snapshot()["llm"]["channels"]
            ],
            "default_key_set": bool(self.settings.llm.api_key),
        }

    def migrate_secrets(self) -> int:
        if self.secret_store is None:
            raise RuntimeError("加密存储未配置")
        from .secrets import migrate_legacy_secrets

        return migrate_legacy_secrets(self.settings, self.secret_store)

    def update(self, patch: dict[str, Any]) -> dict[str, Any]:
        previous = self.settings
        self.settings = previous.model_copy(deep=True)
        try:
            with self.secret_store.transaction() if self.secret_store is not None else nullcontext():
                applied = self._apply_update(patch)
            # The SQLite store shares the file with the encrypted secrets table.
            # Writing it after that transaction commits avoids a second
            # connection blocking on the still-open write lock.
            if applied:
                self._persist_sql()
            for section in ("llm", "memory", "context", "persona"):
                original = getattr(previous, section)
                candidate = getattr(self.settings, section)
                for name in type(candidate).model_fields:
                    setattr(original, name, getattr(candidate, name))
            self.revision = getattr(self, "revision", 1) + 1
            return applied
        finally:
            self.settings = previous

    def _apply_update(self, patch: dict[str, Any]) -> dict[str, Any]:
        """Applies a validated patch in place and persists it.

        Returns the applied changes with secrets masked.
        """
        applied: dict[str, Any] = {}

        llm_section = patch.get("llm")
        if isinstance(llm_section, dict) and (
            "models" in llm_section or "default_model" in llm_section
        ):
            # The model-list shape is validated by the model handlers below; do
            # not let the flat legacy whitelist reject its list-shaped fields.
            legacy_patch = {
                key: value
                for key, value in llm_section.items()
                if key not in {"models", "channels", "default_model"}
            }
            llm_patch = self._pick(legacy_patch, EDITABLE_LLM, "llm")
        else:
            llm_patch = self._pick(llm_section, EDITABLE_LLM, "llm")
        memory_patch = self._pick(patch.get("memory"), EDITABLE_MEMORY, "memory")
        context_patch = self._pick(patch.get("context"), EDITABLE_CONTEXT, "context")
        persona_patch = self._pick(patch.get("persona"), EDITABLE_PERSONA, "persona")
        numeric_rules = (
            (context_patch, "max_messages", 1),
            (context_patch, "max_tokens", 100),
            (context_patch, "summary_target_tokens", 1),
            (memory_patch, "max_inject_tokens", 0),
            (llm_patch, "max_tokens", 1),
        )
        for section, field, minimum in numeric_rules:
            if field in section and (type(section[field]) is not int or section[field] < minimum):
                raise ValueError(f"{field} 必须是大于或等于 {minimum} 的整数")
        if "auto_extract" in memory_patch and not isinstance(memory_patch["auto_extract"], bool):
            raise ValueError("memory.auto_extract 必须是布尔值")

        if isinstance(llm_section, dict) and "models" in llm_section:
            self._update_models(llm_section, applied)

        if "api_key" in llm_patch:
            # An explicit empty string clears the key; that is a legitimate
            # action, so it must not be filtered out as a falsey value.
            value = str(llm_patch["api_key"]).strip()
            self.settings.llm.api_key = value
            applied["llm.api_key"] = _mask(value)

        for field in ("base_url", "model", "temperature", "max_tokens"):
            if field in llm_patch:
                setattr(self.settings.llm, field, llm_patch[field])
                applied[f"llm.{field}"] = llm_patch[field]
        if "routing" in llm_patch and isinstance(llm_patch["routing"], dict):
            self.settings.llm.routing = llm_patch["routing"]
            applied["llm.routing"] = llm_patch["routing"]

        for field, value in memory_patch.items():
            setattr(self.settings.memory, field, value)
            applied[f"memory.{field}"] = value

        for field, value in context_patch.items():
            setattr(self.settings.context, field, value)
            applied[f"context.{field}"] = value

        if persona_patch:
            if "reply_length" in persona_patch:
                length = str(persona_patch["reply_length"] or "normal")
                if length not in {"short", "normal", "detailed"}:
                    raise ValueError("persona.reply_length 只能是 short / normal / detailed")
                persona_patch["reply_length"] = length
            for field in ("name", "identity", "style"):
                if field in persona_patch:
                    value = str(persona_patch[field] or "").strip()
                    limit = 80 if field == "name" else 2000
                    if len(value) > limit:
                        raise ValueError(f"persona.{field} 不能超过 {limit} 个字符")
                    if field == "name" and not value:
                        raise ValueError("机器人名字不能为空")
                    persona_patch[field] = value
            for field, value in persona_patch.items():
                setattr(self.settings.persona, field, value)
                applied[f"persona.{field}"] = value

        if applied:
            self._persist(applied)
            logger.info("config updated: %s", ", ".join(sorted(applied)))

        return applied

    def _model_snapshot(self, model: LLMModelConfig) -> dict[str, Any]:
        return {
            "id": model.id,
            "name": model.name,
            "channel_id": model.channel_id,
            "model": model.model,
            "temperature": model.temperature,
            "max_tokens": model.max_tokens,
            "enabled": model.enabled,
            "capabilities": model.capabilities,
        }

    def _channel_snapshot(self, channel: LLMChannelConfig) -> dict[str, Any]:
        return {
            "id": channel.id,
            "name": channel.name,
            "provider": channel.provider,
            "base_url": channel.base_url,
            "enabled": channel.enabled,
            "api_key_set": bool(channel.api_key),
            "api_key_masked": _mask(channel.api_key),
        }

    def _update_models(self, patch: dict[str, Any], applied: dict[str, Any]) -> None:
        raw_channels = patch.get("channels")
        if not isinstance(raw_channels, list):
            raise ValueError("llm.channels 必须是数组")
        existing_channels = {c.id: c for c in self.settings.llm.channels}
        channels: list[LLMChannelConfig] = []
        seen_channels: set[str] = set()
        for index, item in enumerate(raw_channels):
            if not isinstance(item, dict):
                raise ValueError("每个渠道配置必须是对象")
            unknown = set(item) - EDITABLE_CHANNEL_FIELDS
            if unknown:
                raise ValueError(f"渠道配置不支持的字段: {', '.join(sorted(unknown))}")
            channel_id = str(item.get("id") or "").strip()
            if not channel_id:
                raise ValueError(f"第 {index + 1} 个渠道缺少 id")
            if channel_id in seen_channels:
                raise ValueError(f"渠道 id 重复: {channel_id}")
            seen_channels.add(channel_id)
            previous = existing_channels.get(channel_id)
            channel = LLMChannelConfig(
                id=channel_id,
                name=str(item.get("name") or channel_id),
                provider=str(item.get("provider") or "openai"),
                base_url=str(item.get("base_url") or "").strip(),
                api_key=previous.api_key if previous else "",
                enabled=bool(item.get("enabled", True)),
            )
            if bool(item.get("clear_key")) and not str(item.get("api_key") or "").strip():
                channel.api_key = ""
            elif "api_key" in item:
                channel.api_key = str(item["api_key"]).strip()
            if not channel.base_url:
                raise ValueError(f"渠道 {channel_id} 的服务地址不能为空")
            channels.append(channel)

        raw_models = patch.get("models")
        if not isinstance(raw_models, list):
            raise ValueError("llm.models 必须是数组")
        existing = {m.id: m for m in self.settings.llm.models}
        models: list[LLMModelConfig] = []
        seen: set[str] = set()
        for index, item in enumerate(raw_models):
            if not isinstance(item, dict):
                raise ValueError("每个模型配置必须是对象")
            unknown = set(item) - EDITABLE_MODEL_FIELDS
            if unknown:
                raise ValueError(f"模型配置不支持的字段: {', '.join(sorted(unknown))}")
            model_id = str(item.get("id") or "").strip()
            if not model_id:
                raise ValueError(f"第 {index + 1} 个模型缺少 id")
            if model_id in seen:
                raise ValueError(f"模型 id 重复: {model_id}")
            seen.add(model_id)
            channel_id = str(item.get("channel_id") or "").strip()
            if channel_id not in {c.id for c in channels}:
                raise ValueError(f"模型 {model_id} 引用了不存在的渠道")
            current = LLMModelConfig(
                id=model_id,
                name=str(item.get("name") or model_id),
                channel_id=channel_id,
                model=str(item.get("model") or "").strip(),
                temperature=float(item.get("temperature", 0.3)),
                max_tokens=int(item.get("max_tokens", 1024)),
                enabled=bool(item.get("enabled", True)),
                capabilities=[str(c) for c in (item.get("capabilities") or [])],
            )
            if not current.model:
                raise ValueError(f"模型 {model_id} 的模型名称不能为空")
            models.append(current)

        default_model = str(
            patch.get("default_model") or self.settings.llm.default_model or ""
        ).strip()
        enabled_channels = {c.id for c in channels if c.enabled}
        enabled_models = [
            m for m in models if m.enabled and m.channel_id in enabled_channels
        ]
        if not enabled_models:
            raise ValueError("至少需要启用一个模型，且它所属渠道也必须启用")
        if default_model not in {m.id for m in enabled_models}:
            default_model = enabled_models[0].id

        self.settings.llm.channels = channels
        self.settings.llm.models = models
        self.settings.llm.default_model = default_model
        sync_active_llm(self.settings.llm)
        applied["llm.models"] = [self._model_snapshot(m) for m in models]
        applied["llm.channels"] = [self._channel_snapshot(c) for c in channels]
        applied["llm.default_model"] = default_model

    def model_for_test(self, model_id: str | None = None) -> LLMModelConfig:
        if model_id:
            found = next(
                (m for m in self.settings.llm.models if m.id == model_id), None
            )
            if found is None:
                raise ValueError(f"模型不存在: {model_id}")
            return self._with_channel_credentials(found)
        return self._with_channel_credentials(self._active_model())

    def _with_channel_credentials(self, model: LLMModelConfig) -> LLMModelConfig:
        """Copies connection details from the model's channel.

        Keys live on channels, not models, so a model loaded from config has an
        empty api_key until the channel is resolved. Without this, testing a
        correctly configured model reported "未配置 API 密钥".

        Returns a copy: the live settings object must not be mutated by a test.
        """
        model = model.model_copy()
        channel = next(
            (
                c
                for c in self.settings.llm.channels
                if c.id and c.id == model.channel_id
            ),
            None,
        )
        if channel is not None:
            if channel.base_url:
                model.base_url = channel.base_url
            if channel.api_key:
                model.api_key = channel.api_key
        elif not model.api_key:
            model.api_key = self.settings.llm.api_key
            model.base_url = model.base_url or self.settings.llm.base_url
        return model

    def model_from_test_payload(self, item: dict[str, Any]) -> LLMModelConfig:
        """Builds an unsaved model for the connection test."""
        unknown = set(item) - (EDITABLE_MODEL_FIELDS | {"channel"})
        if unknown:
            raise ValueError(f"模型配置不支持的字段: {', '.join(sorted(unknown))}")
        model_id = str(item.get("id") or "unsaved").strip()
        channel_id = str(item.get("channel_id") or "").strip()
        saved_channel = next(
            (c for c in self.settings.llm.channels if c.id == channel_id), None
        )
        channel = saved_channel
        if isinstance(item.get("channel"), dict):
            draft = item["channel"]
            # The page never echoes a stored key back, so a draft channel with
            # no api_key means "keep the saved one", not "clear it".
            if saved_channel is not None and not draft.get("clear_key") and not str(draft.get("api_key") or "").strip():
                draft = {**draft, "api_key": saved_channel.api_key}
            channel = LLMChannelConfig(**draft)
            if draft.get("clear_key") and not str(draft.get("api_key") or "").strip():
                channel.api_key = ""
        if channel is None:
            raise ValueError("测试模型需要选择一个渠道")
        model = LLMModelConfig(
            id=model_id,
            name=str(item.get("name") or model_id),
            channel_id=channel.id,
            model=str(item.get("model") or "").strip(),
            temperature=float(item.get("temperature", 0.3)),
            max_tokens=int(item.get("max_tokens", 1024)),
            enabled=bool(item.get("enabled", True)),
        )
        if not model.model:
            raise ValueError("测试模型需要填写模型名称")
        model.base_url = channel.base_url
        model.api_key = channel.api_key
        return model

    async def fetch_channel_models(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Lists model IDs offered by an OpenAI-compatible channel.

        The page may send the values currently in the form so the list can be
        fetched before saving. An empty api_key keeps the stored key unless
        clear_key is set; the key itself never travels back to the browser.
        """
        payload = payload or {}
        channel_payload = payload.get("channel") if isinstance(payload.get("channel"), dict) else payload
        channel_id = str(channel_payload.get("id") or payload.get("channel_id") or "").strip()
        saved = next((c for c in self.settings.llm.channels if c.id == channel_id), None)
        base_url = str(channel_payload.get("base_url") or (saved.base_url if saved else "")).strip()
        if not base_url:
            raise ValueError("请先填写渠道的 API 地址")
        parsed = urlparse(base_url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise ValueError("渠道 API 地址需要以 http:// 或 https:// 开头")
        api_key = str(channel_payload.get("api_key") or "").strip()
        if channel_payload.get("clear_key"):
            api_key = ""
        elif not api_key and saved is not None:
            api_key = saved.api_key
        headers = {"authorization": f"Bearer {api_key}"} if api_key else {}
        url = base_url.rstrip("/") + "/models"
        async with httpx.AsyncClient(timeout=15.0, follow_redirects=True) as client:
            response = await client.get(url, headers=headers)
        if response.status_code in (401, 403):
            return {"ok": False, "error": f"API 密钥无效或没有权限（HTTP {response.status_code}）"}
        if response.status_code == 404:
            return {"ok": False, "error": "该服务没有提供 /models 接口（HTTP 404），请手动填写模型 ID"}
        try:
            data = response.json()
        except ValueError:
            return {"ok": False, "error": f"服务返回的不是 JSON（HTTP {response.status_code}）"}
        if response.status_code >= 400:
            detail = ""
            if isinstance(data, dict):
                err = data.get("error")
                detail = str(err.get("message") if isinstance(err, dict) else err or "")
            detail = detail or response.text[:200]
            return {"ok": False, "error": f"获取模型失败（HTTP {response.status_code}）: {detail}".strip()}
        models = _extract_model_ids(data)
        return {"ok": True, "models": models, "count": len(models), "base_url": base_url}

    def _active_model(self) -> LLMModelConfig:
        selected = sync_active_llm(self.settings.llm)
        if selected is None:
            return LLMModelConfig(
                id="legacy",
                name="默认模型",
                provider=self.settings.llm.provider,
                base_url=self.settings.llm.base_url,
                api_key=self.settings.llm.api_key,
                model=self.settings.llm.model,
                temperature=self.settings.llm.temperature,
                max_tokens=self.settings.llm.max_tokens,
            )
        return selected

    def _pick(self, section: Any, allowed: set[str], name: str) -> dict[str, Any]:
        if section is None:
            return {}
        if not isinstance(section, dict):
            raise ValueError(f"{name} must be an object")
        unknown = set(section) - allowed
        if unknown:
            raise ValueError(f"{name} 不支持的字段: {', '.join(sorted(unknown))}")
        return dict(section)

    def _persist(self, applied: dict[str, Any]) -> None:
        """Writes the applied values to the gitignored local override file."""
        existing = _read_yaml(LOCAL_OVERRIDE)
        payload: dict[str, Any] = {}
        for key, value in applied.items():
            section, field = key.split(".", 1)
            if section == "llm" and field == "api_key":
                if self.secret_store is not None:
                    self.secret_store.set("llm.default", self.settings.llm.api_key)
                else:
                    payload.setdefault("llm", {})["api_key"] = self.settings.llm.api_key
            elif section == "llm" and field == "models":
                payload.setdefault("llm", {})["models"] = [
                    m.model_dump(
                        exclude={"api_key", "base_url", "provider"},
                    )
                    for m in self.settings.llm.models
                ]
            elif section == "llm" and field == "channels":
                if self.secret_store is not None:
                    for channel in self.settings.llm.channels:
                        name = f"llm.channel.{channel.id}"
                        self.secret_store.set(name, channel.api_key)
                payload.setdefault("llm", {})["channels"] = [
                    c.model_dump(exclude={"api_key"} if self.secret_store is not None else set())
                    for c in self.settings.llm.channels
                ]
            else:
                payload.setdefault(section, {})[field] = value

        merged = _deep_merge(existing, payload)
        if self.secret_store is not None and "llm" in merged:
            legacy = merged["llm"]
            if "api_key" in legacy and not self.secret_store.contains("llm.default"):
                self.secret_store.set("llm.default", str(legacy["api_key"] or ""))
            for channel in legacy.get("channels") or []:
                if isinstance(channel, dict) and "api_key" in channel:
                    name = f"llm.channel.{channel.get('id', '')}"
                    if not self.secret_store.contains(name):
                        self.secret_store.set(name, str(channel["api_key"] or ""))
            for model in legacy.get("models") or []:
                if isinstance(model, dict) and "api_key" in model and model.get("id"):
                    name = f"llm.model.{model['id']}"
                    if not self.secret_store.contains(name):
                        self.secret_store.set(name, str(model["api_key"] or ""))
                    model.pop("api_key", None)
            if "llm.channels" in applied:
                active_ids = {channel.id for channel in self.settings.llm.channels}
                for entry in self.secret_store.list():
                    name = entry["name"]
                    if name.startswith("llm.channel.") and name.removeprefix("llm.channel.") not in active_ids:
                        self.secret_store.set(name, "")
            merged["llm"].pop("api_key", None)
            for channel in merged["llm"].get("channels") or []:
                if isinstance(channel, dict):
                    channel.pop("api_key", None)
        LOCAL_OVERRIDE.parent.mkdir(parents=True, exist_ok=True)
        from .secrets import write_yaml_atomic

        write_yaml_atomic(
            LOCAL_OVERRIDE,
            "# 由管理页面写入。此文件不在版本控制内。\n"
            + yaml.safe_dump(merged, allow_unicode=True, sort_keys=False),
        )

    def _persist_sql(self) -> None:
        """Stores the complete editable configuration in SQLite.

        The whole set is written at once so saving a single section can never
        drop model or channel lists written by an earlier one. Secrets stay in
        the encrypted secrets table and are excluded here.
        """
        store = self.config_store
        if store is None:
            return
        llm = self.settings.llm.model_dump(exclude={"api_key"})
        for channel in llm.get("channels") or []:
            channel.pop("api_key", None)
        for model in llm.get("models") or []:
            model.pop("api_key", None)
        store.set(
            "agent",
            {
                "llm": llm,
                "memory": self.settings.memory.model_dump(),
                "context": self.settings.context.model_dump(),
                "persona": self.settings.persona.model_dump(),
            },
        )
