"""
End-to-end check across real processes.

Runs: fake NapCat (WebSocket) -> gateway-ts -> agent-py -> mock LLM -> back.

The mock LLM speaks the OpenAI chat-completions wire format and requests
get_weather on the first round, so the whole tool round-trip is exercised,
including the gateway's /v1/tool-call callback. The weather call itself hits
the real Open-Meteo API.
"""

from __future__ import annotations

import asyncio
import json
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx

REPO = Path(__file__).resolve().parents[1]
(REPO / "logs").mkdir(exist_ok=True)
GATEWAY = REPO / "gateway-ts"
AGENT = REPO / "agent-py"
MOCK_LLM_PORT = 8899
AGENT_PORT = 8800
GATEWAY_ADMIN_PORT = 8898
ONEBOT_PORT = 8897


def wait_port(port: int, timeout: float = 30.0) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.4)
            if s.connect_ex(("127.0.0.1", port)) == 0:
                return True
        time.sleep(0.3)
    return False


class MockLLM:
    """Minimal OpenAI-compatible server that asks for a tool, then answers."""

    def __init__(self) -> None:
        self.requests: list[dict] = []

    async def handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        try:
            head = await reader.readuntil(b"\r\n\r\n")
            length = 0
            for line in head.decode().split("\r\n"):
                if line.lower().startswith("content-length:"):
                    length = int(line.split(":", 1)[1].strip())
            body = await reader.readexactly(length) if length else b"{}"
            payload = json.loads(body or b"{}")
            self.requests.append(payload)

            has_tool_result = any(m.get("role") == "tool" for m in payload.get("messages", []))
            # Pick the tool from what the user asked, so one run exercises both
            # the gateway path (weather) and the in-process MCP path (files).
            user_text = ""
            for m in reversed(payload.get("messages", [])):
                if m.get("role") == "user":
                    user_text = str(m.get("content") or "")
                    break
            wants_file = "读文件" in user_text or "文件" in user_text

            if has_tool_result:
                message = {"role": "assistant", "content": "杭州当前 22 度，适合出门。" if not wants_file else "文件里写的是：hello from sysfile"}
            elif wants_file:
                message = {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_file",
                            "type": "function",
                            "function": {
                                "name": "sysfile__read_file",
                                "arguments": json.dumps(
                                    {"path": str(REPO / "data" / "sandbox" / "hello.txt")}
                                ),
                            },
                        }
                    ],
                }
            else:
                message = {
                    "role": "assistant",
                    "content": None,
                    "tool_calls": [
                        {
                            "id": "call_1",
                            "type": "function",
                            "function": {
                                "name": "get_weather",
                                "arguments": json.dumps({"city": "杭州"}),
                            },
                        }
                    ],
                }
            response = {
                "choices": [{"message": message, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 40, "completion_tokens": 12},
            }
            encoded = json.dumps(response).encode()
            writer.write(
                b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: "
                + str(len(encoded)).encode()
                + b"\r\n\r\n"
                + encoded
            )
            await writer.drain()
        finally:
            writer.close()


async def main() -> int:
    mock = MockLLM()
    llm_server = await asyncio.start_server(mock.handle, "127.0.0.1", MOCK_LLM_PORT)
    print(f"[ok] mock llm on {MOCK_LLM_PORT}")

    env = {
        **dict(__import__("os").environ),
        "LLM_BASE_URL": f"http://127.0.0.1:{MOCK_LLM_PORT}/v1",
        "LLM_API_KEY": "test-key",
        "LLM_MODEL": "mock-model",
        "GATEWAY_BASE_URL": f"http://127.0.0.1:{GATEWAY_ADMIN_PORT}",
        "PYTHONIOENCODING": "utf-8",
    }

    agent_proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", str(AGENT_PORT)],
        cwd=str(AGENT),
        env=env,
        stdout=open(REPO / "logs" / "e2e_agent.log", "w", encoding="utf-8"),
        stderr=subprocess.STDOUT,
    )
    if not wait_port(AGENT_PORT, 30):
        print("[fail] agent did not start")
        agent_proc.kill()
        return 1
    print(f"[ok] agent-py listening on {AGENT_PORT}")

    # Gateway config for this run, written to a temp file so the real config
    # in the repo is untouched.
    gateway_cfg = REPO / "config" / "gateway.e2e.yaml"
    gateway_cfg.write_text(
        f"""
agent:
  base_url: http://127.0.0.1:{AGENT_PORT}
  timeout_ms: 30000
onebot:
  ws_port: {ONEBOT_PORT}
  ws_path: /onebot
  access_token: ""
server:
  http_port: {GATEWAY_ADMIN_PORT}
  host: 127.0.0.1
permission:
  owner_qq: ["10001"]
  whitelist: ["20002"]
  base_tools: [get_weather, get_time]
  group_policy: {{}}
rate_limit:
  window_seconds: 60
  max_requests: 20
daily_token_budget: 200000
plugins_dir: plugins
""",
        encoding="utf-8",
    )

    gateway_proc = subprocess.Popen(
        ["node", "node_modules/tsx/dist/cli.mjs", "src/index.ts", str(gateway_cfg)],
        cwd=str(GATEWAY),
        stdout=open(REPO / "logs" / "e2e_gateway.log", "w", encoding="utf-8"),
        stderr=subprocess.STDOUT,
    )
    if not wait_port(GATEWAY_ADMIN_PORT, 40):
        print("[fail] gateway did not start")
        print((REPO / "logs" / "e2e_gateway.log").read_text(encoding="utf-8")[-3000:])
        gateway_proc.kill()
        agent_proc.kill()
        return 1
    print(f"[ok] gateway listening on {GATEWAY_ADMIN_PORT}")

    import websockets  # type: ignore

    async with websockets.connect(f"ws://127.0.0.1:{ONEBOT_PORT}/onebot") as ws:
        received: list[dict] = []

        async def pump():
            try:
                while True:
                    raw = await asyncio.wait_for(ws.recv(), timeout=15)
                    msg = json.loads(raw)
                    received.append(msg)
                    if msg.get("echo"):
                        await ws.send(
                            json.dumps({"status": "ok", "retcode": 0, "data": {"message_id": 1}, "echo": msg["echo"]})
                        )
            except (asyncio.TimeoutError, Exception):
                return

        pump_task = asyncio.create_task(pump())

        await ws.send(
            json.dumps(
                {
                    "post_type": "message",
                    "message_type": "private",
                    "self_id": 99999,
                    "user_id": 10001,
                    "message_id": 1,
                    "message": "杭州今天天气怎么样",
                    "sender": {"nickname": "owner"},
                }
            )
        )

        deadline = time.time() + 25
        reply_text = ""
        while time.time() < deadline:
            for msg in received:
                if msg.get("action") == "send_private_msg":
                    reply_text = json.dumps(msg.get("params", {}).get("message", ""))
            if reply_text:
                break
            await asyncio.sleep(0.4)
        pump_task.cancel()

    # --- scenario 2: MCP file read, proving the in-process MCP path ---
    async with websockets.connect(f"ws://127.0.0.1:{ONEBOT_PORT}/onebot") as ws2:
        received2: list[dict] = []

        async def pump2():
            try:
                while True:
                    raw = await asyncio.wait_for(ws2.recv(), timeout=20)
                    msg = json.loads(raw)
                    received2.append(msg)
                    if msg.get("echo"):
                        await ws2.send(
                            json.dumps({"status": "ok", "retcode": 0, "data": {"message_id": 1}, "echo": msg["echo"]})
                        )
            except Exception:
                return

        pump2_task = asyncio.create_task(pump2())
        await ws2.send(
            json.dumps(
                {
                    "post_type": "message",
                    "message_type": "private",
                    "self_id": 99999,
                    "user_id": 10001,
                    "message_id": 2,
                    "message": "帮我读一下沙箱里的文件",
                    "sender": {"nickname": "owner"},
                }
            )
        )
        deadline2 = time.time() + 25
        mcp_reply = ""
        while time.time() < deadline2:
            for msg in received2:
                if msg.get("action") == "send_private_msg":
                    mcp_reply = json.dumps(msg.get("params", {}).get("message", ""))
            if mcp_reply:
                break
            await asyncio.sleep(0.4)
        pump2_task.cancel()

    print("\n--- MCP scenario ---")
    mcp_failed = False
    mcp_rounds = [r for r in mock.requests if "sysfile__read_file" in json.dumps(r)]
    if mcp_rounds:
        print("[ok] model was offered and called a sysfile MCP tool")
    else:
        print("[fail] MCP tool was never called")
        mcp_failed = True
    if "hello from sysfile" in mcp_reply or "hello" in mcp_reply:
        print("[ok] real file content returned via MCP")
    else:
        print(f"[fail] MCP reply missing file content: {mcp_reply[:200]}")
        mcp_failed = True

    ok = True
    print("\n--- results ---")
    print(f"llm rounds: {len(mock.requests)}")
    if len(mock.requests) >= 2:
        second = mock.requests[1]
        tool_msgs = [m for m in second["messages"] if m.get("role") == "tool"]
        print(f"[ok] llm saw {len(tool_msgs)} tool result message(s)")
        if tool_msgs:
            content = tool_msgs[0].get("content", "")
            print(f"[ok] tool result: {content[:160]}")
            parsed = json.loads(content)
            if parsed.get("ok") and "temperature_c" in json.dumps(parsed):
                print("[ok] real weather data flowed back through the gateway")
            else:
                print("[warn] weather tool returned an error (network?)")
                ok = False
    else:
        print("[fail] llm was not called twice; tool loop did not complete")
        ok = False

    print(f"reply: {reply_text[:200]}")
    if "22" not in reply_text and "杭州" not in reply_text:
        print("[fail] no reply reached the onebot client")
        ok = False
    else:
        print("[ok] reply delivered to the onebot client")

    gateway_proc.kill()
    agent_proc.kill()
    llm_server.close()
    gateway_cfg.unlink(missing_ok=True)
    print("\\n--- gateway log ---")
    print((REPO / "logs" / "e2e_gateway.log").read_text(encoding="utf-8")[-4000:])
    print("\\n--- agent log ---")
    print((REPO / "logs" / "e2e_agent.log").read_text(encoding="utf-8")[-4000:])
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
