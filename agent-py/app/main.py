from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, Header, HTTPException, Query

from .agent import AgentLoop
from .agent.executor import ToolExecutor
from .config import REPO_ROOT, Settings, load_settings
from .configadmin import ConfigManager
from .configstore import ConfigStore
from .context import ContextManager
from .llm import LLMClient
from .mcp import McpClient
from .memory import MemoryEntry, MemoryStore
from .schemas import TurnRequest, TurnResponse
from .secrets import default_secret_store
from .skills import SkillStore
from .skills.builtin import BUILTIN_SKILLS

logger = logging.getLogger("agent")


def require_v1_token(settings: Settings):
    """Builds the bearer-token dependency for the /v1 surface."""

    async def _check(authorization: str | None = Header(default=None)) -> None:
        expected = settings.service.auth_token
        if not expected:
            return
        presented = ""
        if authorization and authorization.lower().startswith("bearer "):
            presented = authorization[7:].strip()
        if presented != expected:
            raise HTTPException(status_code=401, detail="unauthorized")

    return _check


def memory_dict(entry: MemoryEntry) -> dict[str, object]:
    return {
        "id": entry.id,
        "user_id": entry.user_id,
        "target": entry.target,
        "content": entry.content,
        "write_origin": entry.write_origin,
        "updated_at": entry.updated_at,
        "memory_type": getattr(entry, "memory_type", "basic"),
        "expires_at": getattr(entry, "expires_at", None),
        "archived": getattr(entry, "archived", False),
        "pinned": getattr(entry, "pinned", False),
    }


def build_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or load_settings()

    context = ContextManager(settings.context)
    memory = MemoryStore(settings.memory_dir, settings.memory.max_entries)
    llm = LLMClient(settings.llm)
    executor = ToolExecutor(settings.gateway)
    mcp = McpClient(settings.resolved_mcp_servers())
    secret_store = default_secret_store()
    config_manager = ConfigManager(settings, secret_store, ConfigStore(secret_store.path))
    skills_dir = Path(os.environ.get("AGENT_SKILLS_DIR") or (REPO_ROOT / "data" / "skills"))
    skills = SkillStore(skills_dir)
    skills.ensure_builtin(BUILTIN_SKILLS)
    loop = AgentLoop(settings, llm, context, memory, executor, mcp=mcp, skills=skills)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        logging.basicConfig(
            level=getattr(logging, settings.service.log_level.upper(), logging.INFO),
            format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
        )
        await mcp.connect_all()
        logger.info("agent ready model=%s", settings.llm.model)
        yield
        await mcp.close()

    app = FastAPI(title="QQ Agent", version="0.1.0", lifespan=lifespan)

    @app.get("/health")
    async def health() -> dict[str, object]:
        return {
            "ok": True,
            **config_manager.health(),
            "sessions": len(context.sessions),
            "mcp_tools": len(mcp.schemas()),
            "skills": len(skills.list()),
            "skills_enabled": sum(1 for skill in skills.list() if skill.enabled),
            "model_health": loop.model_health(),
            "routing_enabled": bool(getattr(settings.llm, "routing", {}).get("enabled", False)),
        }

    @app.post(
        "/v1/turn",
        response_model=TurnResponse,
        dependencies=[Depends(require_v1_token(settings))],
    )
    async def turn(req: TurnRequest) -> TurnResponse:
        context.reap()
        try:
            # MCP tools are merged inside the loop, which is the single place
            # that owns the offered set. Adding them here as well double-counted
            # every MCP tool: the loop's dedupe kept the request valid, but each
            # turn logged a duplicate warning per tool and wasted the work.
            outcome = await loop.handle(req.message, list(req.tools))
        except (
            Exception
        ) as exc:  # noqa: BLE001 - a failed turn must not kill the service
            logger.exception("turn failed")
            raise HTTPException(status_code=500, detail=str(exc)) from exc
        from .llm.routing import estimate_cost
        from .llm import LLMClient
        model_obj = next((m for m in settings.llm.models if m.id == outcome.model_id), None)
        cost = estimate_cost(model_obj, outcome.input_tokens, outcome.output_tokens) if model_obj is not None else None
        return TurnResponse(
            text=outcome.text,
            tokens_used=outcome.tokens_used,
            input_tokens=outcome.input_tokens,
            output_tokens=outcome.output_tokens,
            model=outcome.model,
            model_id=outcome.model_id,
            channel_id=outcome.channel_id,
            route_type=outcome.route_type,
            attempts=outcome.attempts,
            error=outcome.error,
            error_category=outcome.error_category,
            cancelled=outcome.cancelled,
            estimated_cost=cost,
            currency="USD" if cost is not None else "",
            tool_calls=outcome.tool_calls,
            images=outcome.images,
            files=outcome.files,
        )

    @app.get("/v1/memory", dependencies=[Depends(require_v1_token(settings))])
    async def list_memory(
        page: int = Query(1, ge=1),
        page_size: int = Query(20, ge=1, le=200),
        user_id: str | None = Query(None),
    ) -> dict[str, object]:
        entries, total = memory.list_entries(
            user_id=user_id,
            page=page,
            page_size=page_size,
        )
        total_pages = max(1, (total + page_size - 1) // page_size)
        return {
            "entries": [memory_dict(e) for e in entries],
            "page": page,
            "page_size": page_size,
            "total": total,
            "total_pages": total_pages,
        }

    @app.get("/v1/memory/{user_id}", dependencies=[Depends(require_v1_token(settings))])
    async def read_memory(user_id: str) -> dict[str, object]:
        entries = memory.load(user_id)
        return {"entries": [memory_dict(e) for e in entries], "profile": memory.profile(user_id)}

    @app.patch("/v1/memory/{user_id}/{entry_id}", dependencies=[Depends(require_v1_token(settings))])
    async def update_memory(user_id: str, entry_id: str, payload: dict[str, Any]) -> dict[str, object]:
        entry = memory.update_meta(user_id, entry_id, **payload)
        if entry is None:
            raise HTTPException(status_code=404, detail="memory entry not found")
        return {"ok": True, "entry": memory_dict(entry)}

    @app.post("/v1/memory/{user_id}/forget", dependencies=[Depends(require_v1_token(settings))])
    async def forget_memory(user_id: str) -> dict[str, object]:
        return {"ok": True, "removed": memory.forget_user(user_id)}

    @app.delete(
        "/v1/memory/{user_id}/{entry_id}",
        dependencies=[Depends(require_v1_token(settings))],
    )
    async def delete_memory(user_id: str, entry_id: str) -> dict[str, bool]:
        return {"ok": memory.remove(user_id, entry_id)}

    @app.get("/v1/mcp", dependencies=[Depends(require_v1_token(settings))])
    async def mcp_status() -> dict[str, object]:
        return {
            "servers": mcp.servers,
            "tools": [
                {
                    "name": t.name,
                    "server": t.server,
                    "available": t.available,
                    "tiers": t.tiers,
                    "group_visibility": t.group_visibility,
                }
                for t in mcp.schemas()
            ],
        }

    @app.post("/v1/mcp/reload", dependencies=[Depends(require_v1_token(settings))])
    async def mcp_reload() -> dict[str, object]:
        """Re-reads gateway.yaml and reconnects, so adding a server needs no restart."""
        fresh = load_settings()
        await mcp.reload(fresh.resolved_mcp_servers())
        logger.info("mcp reloaded: %d tools", len(mcp.schemas()))
        return {
            "ok": not bool(mcp.errors),
            "errors": mcp.errors,
            "error": "部分 MCP 服务连接失败：" + "、".join(mcp.errors) if mcp.errors else "",
            "tools": [
                {"name": t.name, "server": t.server, "available": t.available}
                for t in mcp.schemas()
            ],
        }

    @app.get("/v1/skills", dependencies=[Depends(require_v1_token(settings))])
    async def list_skills() -> dict[str, object]:
        return {"skills": [skill.to_dict() for skill in skills.list()]}

    @app.get("/v1/skills/{skill_id}", dependencies=[Depends(require_v1_token(settings))])
    async def get_skill(skill_id: str) -> dict[str, object]:
        try:
            return {"skill": skills.get(skill_id).to_dict()}
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/v1/skills", dependencies=[Depends(require_v1_token(settings))])
    async def create_skill(payload: dict[str, Any]) -> dict[str, object]:
        try:
            skill = skills.create(
                name=str(payload.get("name") or ""),
                description=str(payload.get("description") or ""),
                content=str(payload.get("content") or ""),
                enabled=bool(payload.get("enabled", True)),
                skill_id=str(payload.get("id") or "").strip() or None,
            )
            return {"ok": True, "skill": skill.to_dict()}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.put("/v1/skills/{skill_id}", dependencies=[Depends(require_v1_token(settings))])
    async def update_skill(skill_id: str, payload: dict[str, Any]) -> dict[str, object]:
        try:
            skill = skills.update(
                skill_id,
                name=payload.get("name") if "name" in payload else None,
                description=payload.get("description") if "description" in payload else None,
                content=payload.get("content") if "content" in payload else None,
                enabled=payload.get("enabled") if "enabled" in payload else None,
            )
            return {"ok": True, "skill": skill.to_dict()}
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.delete("/v1/skills/{skill_id}", dependencies=[Depends(require_v1_token(settings))])
    async def delete_skill(skill_id: str) -> dict[str, object]:
        try:
            deleted = skills.delete(skill_id)
            if not deleted:
                raise HTTPException(status_code=404, detail="skill 不存在")
            return {"ok": True}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/v1/skills/import", dependencies=[Depends(require_v1_token(settings))])
    async def import_skill(payload: dict[str, Any]) -> dict[str, object]:
        try:
            imported = skills.import_upload(
                str(payload.get("filename") or ""),
                str(payload.get("data_base64") or ""),
            )
            return {
                "ok": True,
                "imported": [skill.to_dict() for skill in imported],
                "skills": [skill.to_dict() for skill in skills.list()],
            }
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/v1/config", dependencies=[Depends(require_v1_token(settings))])
    async def read_config() -> dict[str, Any]:
        return config_manager.snapshot()

    @app.get("/v1/secrets", dependencies=[Depends(require_v1_token(settings))])
    async def secret_status() -> dict[str, Any]:
        return config_manager.secret_status()

    @app.post("/v1/secrets/migrate", dependencies=[Depends(require_v1_token(settings))])
    async def migrate_secrets() -> dict[str, Any]:
        migrated = config_manager.migrate_secrets()
        return {"ok": True, "migrated": migrated, "message": f"已迁移 {migrated} 个密钥"}

    @app.put("/v1/config", dependencies=[Depends(require_v1_token(settings))])
    async def update_config(payload: dict[str, Any]) -> dict[str, Any]:
        """Applies configuration in place so the change takes effect immediately.

        The LLM client holds a reference to settings.llm, so mutating that object
        updates the running client without a restart.
        """
        payload = dict(payload or {})
        base_revision = payload.pop("_base_revision", None)
        if base_revision is not None and int(base_revision) != getattr(config_manager, "revision", 1):
            raise HTTPException(status_code=409, detail="配置已被其他操作更新，请重新读取后再保存")
        try:
            applied = config_manager.update(payload)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return {"ok": True, "applied": applied, "config": config_manager.snapshot(), "revision": getattr(config_manager, "revision", 1)}

    @app.post("/v1/config/test-llm", dependencies=[Depends(require_v1_token(settings))])
    async def test_llm(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Makes a real call so a bad key is caught here, not on the next message.

        Optional patch fields let the page test values before saving them.
        """
        payload = payload or {}
        try:
            if isinstance(payload.get("model"), dict):
                model = config_manager.model_from_test_payload(payload["model"])
            else:
                model_id = str(payload.get("model_id") or "").strip() or None
                model = config_manager.model_for_test(model_id)
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        if not model.api_key:
            return {"ok": False, "error": "该模型未配置 API 密钥"}
        try:
            result = await LLMClient(model).complete(
                [{"role": "user", "content": "ping"}],
                timeout=20.0,
            )
        except Exception as exc:  # noqa: BLE001 - surfaced to the caller as text
            logger.warning("llm test failed: %s", exc)
            return {"ok": False, "error": str(exc)}
        return {
            "ok": True,
            "model": model.model,
            "model_id": model.id,
            "reply": (result.content or "")[:200],
            "tokens_used": result.total_tokens,
        }

    @app.post("/v1/config/models", dependencies=[Depends(require_v1_token(settings))])
    async def list_channel_models(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        """Fetches the model list from a channel's /models endpoint."""
        try:
            return await config_manager.fetch_channel_models(payload or {})
        except ValueError as exc:
            return {"ok": False, "error": str(exc)}
        except Exception as exc:  # noqa: BLE001 - network errors belong to the caller
            logger.warning("model discovery failed: %s", exc)
            return {"ok": False, "error": str(exc)}

    @app.get("/v1/recent", dependencies=[Depends(require_v1_token(settings))])
    async def recent_turns(limit: int = Query(50, ge=1, le=80)) -> dict[str, object]:
        view = loop.recent_view(limit)
        turns = view.get("turns", [])
        view["today_input_tokens"] = sum(int(t.get("input_tokens") or 0) for t in turns)
        view["today_output_tokens"] = sum(int(t.get("output_tokens") or 0) for t in turns)
        return view

    @app.get("/v1/models", dependencies=[Depends(require_v1_token(settings))])
    async def list_models() -> dict[str, object]:
        from .llm.routing import available_models
        return {
            "models": [
                {
                    "id": m.id,
                    "name": m.name or m.id,
                    "capabilities": m.capabilities,
                    "enabled": m.enabled,
                }
                for m in available_models(settings)
            ],
            "routing": settings.llm.routing,
            "default_model": settings.llm.default_model,
        }

    @app.get("/v1/route", dependencies=[Depends(require_v1_token(settings))])
    async def preview_route(text: str = Query(""), task_type: str = Query("")) -> dict[str, object]:
        from .llm.routing import choose_route
        class _Msg:
            model_route = task_type
            images = []
            model_id = ""
        route = choose_route(settings, _Msg(), task_type=task_type or None)
        return {
            "task_type": route.task_type,
            "candidates": [{"id": m.id, "model": m.model, "name": m.name or m.id} for m in route.candidates],
            "reasons": route.reasons,
        }

    @app.get("/v1/model-health", dependencies=[Depends(require_v1_token(settings))])
    async def get_model_health() -> dict[str, object]:
        return {"health": loop.model_health()}

    @app.get("/v1/sessions", dependencies=[Depends(require_v1_token(settings))])
    async def sessions() -> dict[str, object]:
        return {
            "sessions": [
                {
                    "key": s.key,
                    "surface": s.surface,
                    "messages": len(s.messages),
                    "has_open_task": s.has_open_task,
                    "last_active": s.last_active,
                }
                for s in context.sessions.values()
            ]
        }

    @app.post("/v1/sessions/{session_key}/reset", dependencies=[Depends(require_v1_token(settings))])
    async def reset_session(session_key: str) -> dict[str, object]:
        context.clear(session_key)
        return {"ok": True}

    @app.get(
        "/v1/sessions/{session_key}",
        dependencies=[Depends(require_v1_token(settings))],
    )
    async def session_window(session_key: str) -> dict[str, object]:
        session = context.sessions.get(session_key)
        if session is None:
            raise HTTPException(status_code=404, detail="session not found")
        return {
            "key": session.key,
            "surface": session.surface,
            "summary": session.summary,
            "pinned_facts": list(session.pinned_facts),
            "has_open_task": session.has_open_task,
            "last_active": session.last_active,
            "messages": [
                {
                    "role": message.role,
                    "content": message.content,
                    "pinned": message.pinned,
                    "ts": message.ts,
                }
                for message in session.messages
            ],
        }

    return app


app = build_app()
