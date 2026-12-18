from __future__ import annotations

import os
from typing import Any

from fastapi import APIRouter, Header, HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from nonebot import get_bot
from nonebot.adapters.onebot.v11 import Bot

router = APIRouter(prefix="/onebot", tags=["onebot"])

ALLOWED_ACTIONS = {
    "send_private_msg",
    "send_group_msg",
    "upload_private_file",
    "upload_group_file",
    "get_login_info",
    "get_status",
    "get_version_info",
}


class ActionRequest(BaseModel):
    action: str = Field(min_length=1, max_length=100)
    params: dict[str, Any] = Field(default_factory=dict)


def authorize(authorization: str | None) -> None:
    expected = os.getenv("GATEWAY_AUTH_TOKEN", "")
    if not expected:
        raise HTTPException(status_code=503, detail="GATEWAY_AUTH_TOKEN is not configured")
    presented = (authorization or "").removeprefix("Bearer ").strip()
    if presented != expected:
        raise HTTPException(status_code=401, detail="unauthorized")


def validate_action(action: str) -> None:
    if action not in ALLOWED_ACTIONS:
        raise HTTPException(status_code=403, detail=f"action not allowed: {action}")


@router.get("/health")
async def health() -> dict[str, bool]:
    try:
        get_bot()
        return {"ok": True, "onebot_connected": True}
    except (ValueError, KeyError):
        return {"ok": True, "onebot_connected": False}


@router.post("/action")
async def action(body: ActionRequest, authorization: str | None = Header(default=None)) -> Any:
    authorize(authorization)
    validate_action(body.action)
    try:
        bot: Bot = get_bot()
        result = await bot.call_api(body.action, **body.params)
    except (ValueError, KeyError):
        return JSONResponse({"ok": False, "error": "OneBot client is not connected"})
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)})
    if isinstance(result, dict) and result.get("status") == "failed":
        return JSONResponse(
            {"ok": False, "error": result.get("wording") or result.get("message") or body.action}
        )
    return {"ok": True, "data": result}
