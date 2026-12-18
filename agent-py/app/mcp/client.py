from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

logger = logging.getLogger(__name__)

PROTOCOL_VERSION = "2024-11-05"
DEFAULT_TIMEOUT = 30.0


@dataclass
class McpToolInfo:
    name: str
    description: str
    parameters: dict[str, Any]
    server: str
    available: bool = True
    tiers: list[str] = field(default_factory=lambda: ["owner", "authorized"])
    group_visibility: str = "private_reply"
    # The name the server knows this tool by, which may differ once namespaced.
    remote_name: str = ""


def _extract_error_text(result: dict[str, Any]) -> str:
    """Pulls the human-readable message out of an MCP error result."""
    parts: list[str] = []
    for block in result.get("content") or []:
        if isinstance(block, dict) and block.get("type") == "text":
            parts.append(str(block.get("text") or ""))
    return " ".join(p for p in parts if p).strip() or "mcp tool reported an error"


class McpError(RuntimeError):
    pass


class StdioSession:
    """One MCP server over stdio, speaking newline-delimited JSON-RPC 2.0."""

    def __init__(self, name: str, command: str, args: list[str], cwd: str | None = None) -> None:
        self.name = name
        # Windows cannot spawn "npx" directly; create_subprocess_exec needs the
        # resolved npx.cmd. Resolving here also lets a bare command inherit the
        # PATH the agent itself was started with.
        self.command = shutil.which(command) or command
        self.args = args
        self.cwd = cwd
        self.proc: asyncio.subprocess.Process | None = None
        self._seq = 0
        self._pending: dict[int, asyncio.Future] = {}
        self._reader_task: asyncio.Task | None = None
        self._stderr_task: asyncio.Task | None = None
        self.tools: list[dict[str, Any]] = []

    async def start(self) -> None:
        env = {**os.environ}
        self.proc = await asyncio.create_subprocess_exec(
            self.command,
            *self.args,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=self.cwd,
            env=env,
        )
        self._reader_task = asyncio.create_task(self._read_loop())
        self._stderr_task = asyncio.create_task(self._drain_stderr())
        await self.request(
            "initialize",
            {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {"name": "agent-qq", "version": "0.1.0"},
            },
        )
        await self.notify("notifications/initialized", {})
        await self.refresh_tools()

    async def refresh_tools(self) -> list[dict[str, Any]]:
        result = await self.request("tools/list", {})
        self.tools = result.get("tools") or []
        return self.tools

    async def call_tool(self, name: str, args: dict[str, Any]) -> Any:
        return await self.request("tools/call", {"name": name, "arguments": args})

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        await self._write({"jsonrpc": "2.0", "method": method, "params": params})

    async def request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        if self.proc is None or self.proc.returncode is not None:
            raise McpError(f"mcp server {self.name} is not running")
        self._seq += 1
        request_id = self._seq
        loop = asyncio.get_running_loop()
        future: asyncio.Future = loop.create_future()
        self._pending[request_id] = future
        await self._write({"jsonrpc": "2.0", "id": request_id, "method": method, "params": params})
        try:
            return await asyncio.wait_for(future, timeout=DEFAULT_TIMEOUT)
        except asyncio.TimeoutError as exc:
            self._pending.pop(request_id, None)
            raise McpError(f"mcp {self.name} timed out on {method}") from exc

    async def _write(self, payload: dict[str, Any]) -> None:
        if self.proc is None or self.proc.stdin is None:
            raise McpError(f"mcp server {self.name} has no stdin")
        data = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        self.proc.stdin.write(data)
        await self.proc.stdin.drain()

    async def _read_loop(self) -> None:
        assert self.proc is not None and self.proc.stdout is not None
        try:
            while True:
                line = await self.proc.stdout.readline()
                if not line:
                    break
                text = line.decode("utf-8", errors="replace").strip()
                if not text:
                    continue
                try:
                    message = json.loads(text)
                except json.JSONDecodeError:
                    logger.debug("mcp %s non-json output: %s", self.name, text[:200])
                    continue
                request_id = message.get("id")
                if request_id is None:
                    continue
                future = self._pending.pop(request_id, None)
                if future is None or future.done():
                    continue
                if "error" in message:
                    future.set_exception(McpError(str(message["error"])))
                else:
                    future.set_result(message.get("result") or {})
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.error("mcp %s read loop failed: %s", self.name, exc)
        finally:
            for future in self._pending.values():
                if not future.done():
                    future.set_exception(McpError(f"mcp server {self.name} disconnected"))
            self._pending.clear()

    async def _drain_stderr(self) -> None:
        if self.proc is None or self.proc.stderr is None:
            return
        try:
            while True:
                line = await self.proc.stderr.readline()
                if not line:
                    break
                logger.debug("mcp %s stderr: %s", self.name, line.decode(errors="replace").strip())
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            pass

    async def close(self) -> None:
        for task in (self._reader_task, self._stderr_task):
            if task:
                task.cancel()
        if self.proc and self.proc.returncode is None:
            self.proc.terminate()
            try:
                await asyncio.wait_for(self.proc.wait(), timeout=5)
            except asyncio.TimeoutError:
                self.proc.kill()


class McpClient:
    """
    MCP client. Schemas are passed to the model unchanged, because MCP carries
    auth context, session lifetime, and dynamic schemas that a single
    execute(params) signature cannot represent.

    A server that drops keeps its tools listed with available=False, so the
    model sees the capability as offline instead of hallucinating a call to a
    connection that no longer exists.
    """

    def __init__(self, servers: list[dict[str, Any]] | None = None) -> None:
        self.servers = servers or []
        self._tools: dict[str, McpToolInfo] = {}
        self._sessions: dict[str, StdioSession] = {}
        self.errors: dict[str, str] = {}

    def register_tools(self, server: str, tools: list[McpToolInfo]) -> None:
        for tool in tools:
            self._tools[tool.name] = tool
        logger.info("mcp server %s contributed %d tools", server, len(tools))

    def mark_unavailable(self, server: str) -> None:
        for tool in self._tools.values():
            if tool.server == server:
                tool.available = False
        logger.warning("mcp server %s marked unavailable", server)

    def mark_available(self, server: str) -> None:
        for tool in self._tools.values():
            if tool.server == server:
                tool.available = True

    async def reconnect(self, server: str) -> bool:
        """Drops one server's session and re-establishes it.

        Without this a single failed call would leave the server marked offline
        forever, because mark_unavailable was previously terminal.
        """
        name = server
        config = next((s for s in self.servers if s.get("name") == name), None)
        if config is None:
            return False
        session = self._sessions.pop(name, None)
        if session is not None:
            try:
                await session.close()
            except Exception:  # noqa: BLE001
                pass
        for tool in list(self._tools.values()):
            if tool.server == name:
                del self._tools[tool.name]
        try:
            await self._connect_one(name, config)
            logger.info("mcp server %s reconnected", name)
            return True
        except Exception as exc:  # noqa: BLE001
            logger.error("mcp reconnect failed for %s: %s", name, exc)
            self.mark_unavailable(name)
            return False

    def schemas(self) -> list[McpToolInfo]:
        return list(self._tools.values())

    async def reload(self, servers: list[dict[str, Any]]) -> list[McpToolInfo]:
        """Drops every session and reconnects with a new server list.

        The loop keeps a reference to this client, so reloading in place is what
        lets a config change take effect without restarting the agent.
        """
        await self.close()
        self._tools.clear()
        self.errors.clear()
        self.servers = servers
        await self.connect_all()
        return self.schemas()

    async def connect_all(self) -> None:
        """Connects every enabled server. One bad server degrades its own tools
        rather than failing agent startup."""
        for server in self.servers:
            if not server.get("enabled", True):
                continue
            name = server.get("name") or "unnamed"
            try:
                await self._connect_one(name, server)
                self.errors.pop(name, None)
            except Exception as exc:  # noqa: BLE001
                logger.error("mcp connect failed for %s: %s", name, exc)
                self.errors[name] = "连接失败，请检查命令、运行环境及参数"
                self.mark_unavailable(name)

    async def _connect_one(self, name: str, server: dict[str, Any]) -> None:
        transport = server.get("transport", "stdio")
        if transport != "stdio":
            raise NotImplementedError(
                f"MCP transport '{transport}' is not wired yet for server {name}"
            )
        command, args, cwd = self._resolve_command(server)
        session = StdioSession(name, command, args, cwd)
        await session.start()
        self._sessions[name] = session

        allowed_tiers = server.get("allowed_tiers") or ["owner", "authorized"]
        visibility = server.get("group_visibility", "private_reply")
        tools: list[McpToolInfo] = []
        for raw in session.tools:
            remote = str(raw.get("name") or "")
            if not remote:
                continue
            schema = raw.get("inputSchema") or {"type": "object", "properties": {}}
            tools.append(
                McpToolInfo(
                    # Namespaced so two servers cannot collide on a tool name.
                    name=f"{name}__{remote}",
                    remote_name=remote,
                    description=str(raw.get("description") or ""),
                    parameters=schema,
                    server=name,
                    available=True,
                    tiers=list(allowed_tiers),
                    group_visibility=visibility,
                )
            )
        self.register_tools(name, tools)

    @staticmethod
    def _resolve_command(server: dict[str, Any]) -> tuple[str, list[str], str | None]:
        """Accepts either an explicit command+args or a node script path."""
        command = server.get("command")
        args = server.get("args")
        if command and isinstance(args, list):
            return str(command), [str(a) for a in args], server.get("cwd")

        endpoint = str(server.get("endpoint") or "")
        if not endpoint:
            raise McpError("stdio server needs command+args or endpoint")
        script = Path(endpoint)
        if not script.exists():
            raise McpError(f"mcp script not found: {script}")
        extra = [str(a) for a in (server.get("args") or [])]
        return "node", [str(script), *extra], server.get("cwd")

    def authorize(self, tool: str, tier: str, allowed_tools: list[str] | None) -> str | None:
        """Returns a refusal reason, or None when the call is permitted.

        The loop already filters by tier when it decides what to offer, but the
        client keeps its own check so a future caller cannot reach a tool by
        naming it directly.
        """
        info = self._tools.get(tool)
        if info is None:
            return f"unknown mcp tool: {tool}"
        if not info.available:
            return f"mcp server offline: {info.server}"
        if tier not in info.tiers:
            return f"tier {tier} may not use {tool}"
        if allowed_tools is not None and tool not in allowed_tools:
            return f"tool not in allowlist: {tool}"
        return None

    async def call(
        self,
        tool: str,
        args: dict[str, Any],
        *,
        tier: str | None = None,
        allowed_tools: list[str] | None = None,
    ) -> dict[str, Any]:
        if tier is not None:
            refusal = self.authorize(tool, tier, allowed_tools)
            if refusal:
                logger.warning("mcp call refused: %s", refusal)
                return {"ok": False, "error": refusal}

        info = self._tools.get(tool)
        if info is None:
            return {"ok": False, "error": f"unknown mcp tool: {tool}"}
        if not info.available:
            return {"ok": False, "error": f"mcp server offline: {info.server}"}
        session = self._sessions.get(info.server)
        if session is None:
            return {"ok": False, "error": f"mcp server not connected: {info.server}"}
        try:
            result = await session.call_tool(info.remote_name or info.name, args)
        except Exception as exc:  # noqa: BLE001
            self.mark_unavailable(info.server)
            return {"ok": False, "error": str(exc)}

        # MCP reports tool-level failure as isError inside an otherwise
        # successful JSON-RPC response. Surfacing that as success would let the
        # model treat an access denial as a completed read.
        if isinstance(result, dict) and result.get("isError"):
            return {"ok": False, "error": _extract_error_text(result), "result": result}
        return {"ok": True, "result": result}

    async def close(self) -> None:
        for session in self._sessions.values():
            try:
                await session.close()
            except Exception:  # noqa: BLE001
                pass
        self._sessions.clear()
