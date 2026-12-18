from __future__ import annotations

import asyncio
import os
from contextlib import suppress
from typing import Any

import httpx
from nonebot import get_bot, get_driver, on_message
from nonebot.adapters.onebot.v11 import Bot, MessageEvent

from .actions import router

_server_app = get_driver().server_app
if _server_app is None:
    raise RuntimeError("NoneBot FastAPI server app is unavailable")
_server_app.include_router(router)

matcher = on_message(priority=10, block=False)
heartbeat_task: asyncio.Task[Any] | None = None
forward_tasks: set[asyncio.Task[Any]] = set()
forward_slots = asyncio.Semaphore(32)
forward_tails: dict[str, asyncio.Task[Any]] = {}


def gateway_settings() -> tuple[str, dict[str, str]]:
    base = os.getenv("GATEWAY_BASE_URL", "http://gateway:8002").rstrip("/")
    token = os.getenv("GATEWAY_AUTH_TOKEN", "")
    headers = {"content-type": "application/json"}
    if token:
        headers["authorization"] = f"Bearer {token}"
    return base, headers


async def post_json(path: str, payload: dict[str, Any], timeout: float = 120) -> Any:
    base, headers = gateway_settings()
    async with httpx.AsyncClient(timeout=httpx.Timeout(timeout, connect=5)) as client:
        response = await client.post(f"{base}{path}", json=payload, headers=headers)
        response.raise_for_status()
        return response.json()


@matcher.handle()
async def forward_event(event: MessageEvent) -> None:
    if len(forward_tasks) >= 64:
        get_driver().logger.warning("gateway forwarding queue is full; dropping event")
        return
    payload = event.model_dump(mode="json")
    group_id = getattr(event, "group_id", None)
    session = f"{event.message_type}:{group_id or event.user_id}"
    previous = forward_tails.get(session)

    async def run_in_order() -> None:
        if previous is not None:
            await asyncio.gather(previous, return_exceptions=True)
        await forward_payload(payload)

    task = asyncio.create_task(run_in_order())
    forward_tasks.add(task)
    forward_tails[session] = task

    def done(completed: asyncio.Task[Any]) -> None:
        forward_tasks.discard(completed)
        if forward_tails.get(session) is completed:
            forward_tails.pop(session, None)

    task.add_done_callback(done)


async def forward_payload(payload: dict[str, Any]) -> None:
    async with forward_slots:
        try:
            await post_json("/v1/nonebot/event", payload)
        except httpx.HTTPError as exc:
            get_driver().logger.error(f"gateway event forwarding failed: {exc}")


async def heartbeat_once() -> None:
    try:
        bot: Bot = get_bot()
    except (ValueError, KeyError):
        await post_json("/v1/nonebot/heartbeat", {"connected": False}, timeout=3)
        return
    try:
        info = await bot.call_api("get_login_info")
        await post_json(
            "/v1/nonebot/heartbeat",
            {"connected": True, "login": info},
            timeout=5,
        )
    except Exception as exc:
        await post_json("/v1/nonebot/heartbeat", {"connected": False}, timeout=3)
        get_driver().logger.warning(f"onebot heartbeat failed: {exc}")


async def heartbeat_loop() -> None:
    while True:
        with suppress(Exception):
            await heartbeat_once()
        await asyncio.sleep(10)


@get_driver().on_startup
async def startup() -> None:
    global heartbeat_task
    heartbeat_task = asyncio.create_task(heartbeat_loop())


@get_driver().on_shutdown
async def shutdown() -> None:
    global heartbeat_task
    if heartbeat_task:
        heartbeat_task.cancel()
        with suppress(asyncio.CancelledError):
            await heartbeat_task
        heartbeat_task = None
    tasks = list(forward_tasks)
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)
