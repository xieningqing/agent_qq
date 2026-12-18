import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent.prompts import build_system_prompt


def test_private_owner_prompt_mentions_file_and_image_delivery():
    """The model used to answer "没有发送文件的接口" because nothing told it
    send_file exists. The capability must be stated in the prompt."""
    prompt = build_system_prompt(
        surface="private", tier="owner", allow_memory=True, tool_names={"send_file"}
    )
    assert "send_file" in prompt
    assert "data/" in prompt and "output/" in prompt
    assert "图片语法" in prompt


def test_file_hint_is_omitted_when_send_file_is_not_offered():
    """A public turn has no send_file; promising it caused the model to
    announce a capability it could not use."""
    prompt = build_system_prompt(
        surface="private", tier="public", allow_memory=False, tool_names={"get_weather"}
    )
    assert "send_file" not in prompt
    # The image path is independent of tools, so it stays.
    assert "图片语法" in prompt


def test_prompt_tells_model_not_to_claim_a_missing_tool():
    prompt = build_system_prompt(
        surface="private", tier="owner", allow_memory=True, tool_names={"send_file"}
    )
    assert "没有这个接口" in prompt


def test_group_prompt_forbids_private_recall_and_explains_the_diversion():
    prompt = build_system_prompt(surface="group", tier="owner", allow_memory=False)
    assert "群聊" in prompt
    assert "不读取、不透露任何个人记忆" in prompt
    assert "每条用户消息开头会标注发言人" in prompt
    assert "只回答最后一条用户消息的发言人" in prompt
    # Private-reply tools are diverted automatically by the pipeline; the
    # prompt only needs to stop the model from refusing to run tools.
    assert "正常调用工具" in prompt
    assert "memory" not in prompt, "group turns must not advertise the memory tool"


def test_memory_hint_only_appears_for_private_turns():
    private = build_system_prompt(surface="private", tier="owner", allow_memory=True)
    group = build_system_prompt(surface="group", tier="owner", allow_memory=False)
    assert "target=user" in private
    assert "target=user" not in group


def test_prompt_states_the_tier_and_that_tools_are_filtered():
    prompt = build_system_prompt(surface="private", tier="public", allow_memory=False)
    assert "public" in prompt
    assert "已按此档位过滤" in prompt


def test_persona_settings_are_injected_into_the_prompt():
    class Persona:
        name = "逸夕"
        identity = "群友的熟人助手"
        style = "轻松直接，少说套话"
        reply_length = "short"

    prompt = build_system_prompt(
        surface="private", tier="owner", allow_memory=True, persona=Persona()
    )
    assert "逸夕" in prompt
    assert "群友的熟人助手" in prompt
    assert "轻松直接，少说套话" in prompt
    assert "1-2 句话" in prompt
