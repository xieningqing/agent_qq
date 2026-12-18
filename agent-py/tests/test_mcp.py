import asyncio
import json
import shutil
import sys
import tempfile
import warnings
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest

from app.mcp.client import McpClient, StdioSession


def test_stdio_session_resolves_bare_command_to_executable_path():
    """A bare "npx" must be resolved before spawn.

    On Windows create_subprocess_exec cannot launch "npx" or "npx.cmd"
    directly, so the session has to resolve it to the real path.
    """
    resolved = shutil.which("node")
    if resolved is None:
        pytest.skip("node not installed")
    session = StdioSession("fs", "node", ["-e", "0"])
    assert session.command == resolved

REPO = Path(__file__).resolve().parents[2]
FS_SCRIPT = (
    REPO
    / "mcp-servers"
    / "node_modules"
    / "@modelcontextprotocol"
    / "server-filesystem"
    / "dist"
    / "index.js"
)

HAS_SERVER = FS_SCRIPT.exists()
needs_server = pytest.mark.skipif(not HAS_SERVER, reason="filesystem MCP server not installed")

# The stdio transport is bound to one event loop for its lifetime, exactly as it
# is in the running service. Each test therefore drives a whole scenario inside
# a single asyncio.run rather than splitting connect and call across loops.


def sandbox() -> Path:
    root = Path(tempfile.mkdtemp())
    (root / "note.txt").write_text("hello from sandbox", encoding="utf-8")
    (root / "data.json").write_text(json.dumps({"k": "v"}), encoding="utf-8")
    return root


def run(coro):
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        return asyncio.run(coro)


def client_for(root: Path, **overrides) -> McpClient:
    server = {
        "name": "sysfile",
        "transport": "stdio",
        "endpoint": str(FS_SCRIPT),
        "args": [str(root)],
    }
    server.update(overrides)
    return McpClient([server])


@needs_server
def test_stdio_session_lists_tools():
    async def scenario():
        session = StdioSession("fs", "node", [str(FS_SCRIPT), str(sandbox())])
        await session.start()
        try:
            return [t["name"] for t in session.tools]
        finally:
            await session.close()

    names = run(scenario())
    assert "read_file" in names
    assert "list_directory" in names
    assert len(names) >= 5


@needs_server
def test_stdio_session_reads_a_file():
    root = sandbox()

    async def scenario():
        session = StdioSession("fs", "node", [str(FS_SCRIPT), str(root)])
        await session.start()
        try:
            return await session.call_tool("read_file", {"path": str(root / "note.txt")})
        finally:
            await session.close()

    assert "hello from sandbox" in json.dumps(run(scenario()), ensure_ascii=False)


@needs_server
def test_client_namespaces_tools_lists_and_calls_them():
    root = sandbox()

    async def scenario():
        client = client_for(root, allowed_tiers=["owner"], group_visibility="private_reply")
        await client.connect_all()
        try:
            names = [t.name for t in client.schemas()]
            assert "sysfile__read_file" in names
            assert all(t.server == "sysfile" for t in client.schemas())
            assert all(t.tiers == ["owner"] for t in client.schemas())

            info = next(t for t in client.schemas() if t.name == "sysfile__read_file")
            assert info.remote_name == "read_file"
            assert info.group_visibility == "private_reply"

            result = await client.call("sysfile__read_file", {"path": str(root / "note.txt")})
            assert result["ok"] is True
            assert "hello from sandbox" in json.dumps(result, ensure_ascii=False)

            listing = await client.call("sysfile__list_directory", {"path": str(root)})
            assert listing["ok"] is True
            assert "note.txt" in json.dumps(listing, ensure_ascii=False)
        finally:
            await client.close()

    run(scenario())


@needs_server
def test_server_root_restriction_holds():
    """The MCP server's own sandboxing must not be bypassed by the client."""
    root = sandbox()
    outside = Path(tempfile.mkdtemp()) / "secret.txt"
    outside.write_text("top secret", encoding="utf-8")

    async def scenario():
        client = client_for(root)
        await client.connect_all()
        try:
            result = await client.call("sysfile__read_file", {"path": str(outside)})
            return result
        finally:
            await client.close()

    result = run(scenario())
    payload = json.dumps(result, ensure_ascii=False)
    assert result["ok"] is False or "top secret" not in payload


@needs_server
def test_missing_file_returns_error_not_silent_success():
    root = sandbox()

    async def scenario():
        client = client_for(root)
        await client.connect_all()
        try:
            return await client.call("sysfile__read_file", {"path": str(root / "nope.txt")})
        finally:
            await client.close()

    result = run(scenario())
    payload = json.dumps(result, ensure_ascii=False).lower()
    assert "error" in payload or "not found" in payload or "no such" in payload


@needs_server
def test_unavailable_server_refuses_calls_instead_of_executing():
    root = sandbox()

    async def scenario():
        client = client_for(root)
        await client.connect_all()
        client.mark_unavailable("sysfile")
        try:
            assert all(t.available is False for t in client.schemas())
            return await client.call("sysfile__read_file", {"path": str(root / "note.txt")})
        finally:
            await client.close()

    result = run(scenario())
    assert result["ok"] is False
    assert "offline" in result["error"]


@needs_server
def test_unknown_tool_is_refused():
    root = sandbox()

    async def scenario():
        client = client_for(root)
        await client.connect_all()
        try:
            return await client.call("sysfile__does_not_exist", {})
        finally:
            await client.close()

    result = run(scenario())
    assert result["ok"] is False
    assert "unknown mcp tool" in result["error"]


def test_unsupported_transport_reports_unavailable():
    client = McpClient([{"name": "remote", "transport": "sse", "endpoint": "http://x.invalid"}])

    async def scenario():
        await client.connect_all()

    run(scenario())
    assert client.schemas() == []


def test_bad_server_does_not_stop_startup():
    client = McpClient(
        [{"name": "broken", "transport": "stdio", "endpoint": "C:/nope/does-not-exist.js"}]
    )

    async def scenario():
        await client.connect_all()

    run(scenario())
    assert client.schemas() == []


@needs_server
def test_disabled_server_contributes_no_tools():
    root = sandbox()

    async def scenario():
        client = client_for(root, enabled=False)
        await client.connect_all()
        return client.schemas()

    assert run(scenario()) == []


@needs_server
def test_access_denial_is_reported_as_failure_not_success():
    """The MCP server returns isError inside a successful JSON-RPC response.

    Treating that as success would let the model believe a refused read worked.
    """
    root = sandbox()
    outside = Path(tempfile.mkdtemp()) / "secret.txt"
    outside.write_text("top secret", encoding="utf-8")

    async def scenario():
        client = client_for(root)
        await client.connect_all()
        try:
            return await client.call("sysfile__read_file", {"path": str(outside)})
        finally:
            await client.close()

    result = run(scenario())
    assert result["ok"] is False, "an access denial must not be reported as success"
    assert "Access denied" in result["error"]
    assert "top secret" not in json.dumps(result, ensure_ascii=False)

@needs_server
def test_reload_swaps_servers_without_restart():
    """A config change must take effect on a live client.

    The agent loop holds a reference to this client, so reload has to mutate in
    place; rebuilding the client instead would leave the loop pointing at a dead
    one and the new server would never appear.
    """
    root = sandbox()

    async def scenario():
        client = client_for(root, name="first")
        await client.connect_all()
        before = {t.name for t in client.schemas()}
        assert any(n.startswith("first__") for n in before)

        # Same client object, different server config.
        second = [
            {
                "name": "second",
                "transport": "stdio",
                "endpoint": str(FS_SCRIPT),
                "args": [str(root)],
            }
        ]
        await client.reload(second)
        after = {t.name for t in client.schemas()}
        return before, after

    before, after = run(scenario())
    assert any(n.startswith("second__") for n in after), "new server's tools missing"
    assert not any(n.startswith("first__") for n in after), "old server's tools lingered"
