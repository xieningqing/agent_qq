from __future__ import annotations

from typing import Any

import httpx

from ..config import GatewayRef


class ToolExecutor:
    """
    Executes tools through the gateway, which owns the plugin runtime. The
    gateway re-checks permission, so this class is a transport, not the
    authority on what a caller may run.
    """

    def __init__(self, config: GatewayRef) -> None:
        self.config = config

    async def execute(
        self,
        tool: str,
        args: dict[str, Any],
        context: dict[str, Any],
    ) -> dict[str, Any]:
        url = self.config.base_url.rstrip("/") + "/v1/tool-call"
        timeout = max(1.0, self.config.timeout_ms / 1000)
        async with httpx.AsyncClient(timeout=timeout) as client:
            headers = {}
            if self.config.auth_token:
                headers["authorization"] = f"Bearer {self.config.auth_token}"
            resp = await client.post(
                url,
                json={"tool": tool, "args": args, "context": context},
                headers=headers,
            )
        if resp.status_code >= 400:
            return {"ok": False, "error": f"gateway http {resp.status_code}"}
        return resp.json()
