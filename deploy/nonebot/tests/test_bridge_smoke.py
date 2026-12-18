import asyncio
import os
import sys
import unittest
from pathlib import Path

os.environ["DRIVER"] = "~fastapi"
os.environ["GATEWAY_AUTH_TOKEN"] = "smoke-secret"
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import nonebot
from fastapi.testclient import TestClient
from nonebot import get_driver
from nonebot.adapters.onebot.v11 import PrivateMessageEvent

from bot import build_driver

build_driver()

import nonebot_bridge


class BridgeSmokeTest(unittest.TestCase):
    def test_real_entrypoint_registers_onebot_and_container_listener(self):
        driver = get_driver()
        self.assertEqual(str(driver.config.host), "0.0.0.0")
        self.assertEqual(driver.config.port, 8080)
        self.assertIn("OneBot V11", driver._adapters)

    def test_health_and_action_permissions(self):
        with TestClient(get_driver().server_app) as client:
            response = client.get("/onebot/health")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.json(), {"ok": True, "onebot_connected": False})
            self.assertEqual(
                client.post("/onebot/action", json={"action": "get_login_info"}).status_code,
                401,
            )
            headers = {"authorization": "Bearer smoke-secret"}
            self.assertEqual(
                client.post(
                    "/onebot/action",
                    json={"action": "delete_msg", "params": {}},
                    headers=headers,
                ).status_code,
                403,
            )
            response = client.post(
                "/onebot/action",
                json={"action": "send_private_msg", "params": {"user_id": 1, "message": "x"}},
                headers=headers,
            )
            self.assertFalse(response.json()["ok"])

    def test_private_message_forwards_onebot_segments(self):
        captured = []

        async def fake_post(path, payload):
            captured.append((path, payload))
            return {"ok": True}

        original = nonebot_bridge.post_json
        nonebot_bridge.post_json = fake_post
        try:
            event = PrivateMessageEvent.model_validate({
                "time": 1,
                "self_id": 2,
                "post_type": "message",
                "message_type": "private",
                "sub_type": "friend",
                "user_id": 3,
                "message_id": 4,
                "message": [{"type": "text", "data": {"text": "hi"}}],
                "original_message": [{"type": "text", "data": {"text": "hi"}}],
                "raw_message": "hi",
                "font": 0,
                "sender": {"user_id": 3, "nickname": "n"},
            })

            async def run():
                await nonebot_bridge.forward_event(event)
                await asyncio.gather(*list(nonebot_bridge.forward_tasks))

            asyncio.run(run())
        finally:
            nonebot_bridge.post_json = original
        self.assertEqual(captured[0][0], "/v1/nonebot/event")
        self.assertEqual(captured[0][1]["message"], [{"type": "text", "data": {"text": "hi"}}])

    def test_action_fails_closed_without_bridge_token(self):
        previous = os.environ.pop("GATEWAY_AUTH_TOKEN", None)
        try:
            with TestClient(get_driver().server_app) as client:
                response = client.post(
                    "/onebot/action", json={"action": "get_login_info", "params": {}}
                )
                self.assertEqual(response.status_code, 503)
        finally:
            if previous is not None:
                os.environ["GATEWAY_AUTH_TOKEN"] = previous


if __name__ == "__main__":
    unittest.main()
