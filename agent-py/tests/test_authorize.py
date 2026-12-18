import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent.authorize import build_offered, tier_allows
from app.schemas import InboundMessage, ToolSchema


def msg(tier="public", surface="private", allowed=None, group_id=None):
    return InboundMessage(
        session_key="dm:1" if surface == "private" else "group:9",
        surface=surface,
        requester_qq="1",
        tier=tier,
        allowed_tools=allowed,
        group_id=group_id,
        text="hi",
    )


def gw(name, tiers, available=True):
    return ToolSchema(name=name, description="", parameters={}, tiers=tiers, available=available)


class McpTool:
    def __init__(self, name, tiers, available=True, vis="private_reply"):
        self.name = name
        self.description = ""
        self.parameters = {}
        self.tiers = tiers
        self.available = available
        self.group_visibility = vis


# --- the predicate itself -------------------------------------------------

def test_tier_allows_requires_declared_tier():
    assert tier_allows(["owner"], "t", "owner", None)
    assert not tier_allows(["owner"], "t", "public", None)


def test_tier_allows_honours_allowlist():
    assert not tier_allows(["public"], "get_weather", "public", ["get_time"])
    assert tier_allows(["public"], "get_time", "public", ["get_time"])


def test_tier_allows_null_allowlist_means_unrestricted():
    assert tier_allows(["authorized"], "anything", "authorized", None)


# --- gateway tools ---------------------------------------------------------

def test_public_callers_only_receive_base_tools():
    offered = build_offered(
        msg(tier="public", allowed=["get_weather"]),
        gateway_tools=[gw("get_weather", ["public"]), gw("shell", ["owner"])],
        mcp_tools=[],
        memory_enabled=True,
    )
    assert {s.name for s in offered.schemas} == {"get_weather"}


def test_unavailable_tools_are_not_offered():
    offered = build_offered(
        msg(tier="owner"), [gw("broken", ["owner"], available=False)], [], memory_enabled=False
    )
    assert offered.names == set()


# --- MCP tools: the bypass this suite exists for ---------------------------

def test_owner_only_mcp_tool_is_not_offered_to_public():
    offered = build_offered(
        msg(tier="public", allowed=["get_weather"]),
        gateway_tools=[],
        mcp_tools=[McpTool("sysfile__write_file", ["owner"])],
        memory_enabled=True,
    )
    assert "sysfile__write_file" not in offered.names
    assert not offered.allows("sysfile__write_file")


def test_mcp_tools_are_filtered_by_the_same_predicate_as_gateway_tools():
    offered = build_offered(
        msg(tier="authorized", allowed=None),
        gateway_tools=[gw("get_weather", ["public", "authorized"])],
        mcp_tools=[McpTool("sysfile__read_file", ["owner"]), McpTool("notes__add", ["authorized"])],
        memory_enabled=True,
    )
    assert {s.name for s in offered.schemas} == {"get_weather", "notes__add"}


def test_allowed_list_also_constrains_mcp_tools():
    offered = build_offered(
        msg(tier="authorized", allowed=["get_weather"]),
        gateway_tools=[gw("get_weather", ["authorized"])],
        mcp_tools=[McpTool("sysfile__read_file", ["authorized"])],
        memory_enabled=True,
    )
    assert "sysfile__read_file" not in offered.names


def test_offline_mcp_tool_is_not_offered():
    offered = build_offered(
        msg(tier="owner"),
        gateway_tools=[],
        mcp_tools=[McpTool("sysfile__read_file", ["owner"], available=False)],
        memory_enabled=False,
    )
    assert offered.names == set()


def test_visibility_is_reported_for_mcp_tools():
    offered = build_offered(
        msg(tier="owner"),
        gateway_tools=[],
        mcp_tools=[McpTool("sysfile__read_file", ["owner"], vis="private_reply")],
        memory_enabled=True,
    )
    assert offered.visibility_of("sysfile__read_file") == "private_reply"


def test_gateway_tool_without_visibility_is_not_private_reply():
    """A gateway tool that says nothing must not be treated as private_reply.

    The gateway's builtin tools omit group_visibility. Defaulting it to
    private_reply diverted ordinary group answers (weather, time) to DM.
    """
    offered = build_offered(
        msg(tier="owner", surface="group", group_id="9"),
        gateway_tools=[gw("get_weather", ["owner"])],
        mcp_tools=[],
        memory_enabled=False,
    )
    assert offered.visibility_of("get_weather") is None


def test_gateway_tool_visibility_is_preserved_when_declared():
    """send_file declares private_reply and must keep it through the gate."""
    tool = gw("send_file", ["owner"]).model_copy(update={"group_visibility": "private_reply"})
    offered = build_offered(
        msg(tier="owner", surface="group", group_id="9"),
        gateway_tools=[tool],
        mcp_tools=[],
        memory_enabled=False,
    )
    assert offered.visibility_of("send_file") == "private_reply"


# --- memory ---------------------------------------------------------------

def test_memory_offered_only_in_private_chat_for_allowed_tiers():
    assert build_offered(msg(tier="owner"), [], [], memory_enabled=True).memory_allowed
    assert not build_offered(msg(tier="public"), [], [], memory_enabled=True).memory_allowed
    assert not build_offered(
        msg(tier="owner", surface="group", group_id="9"), [], [], memory_enabled=True
    ).memory_allowed


def test_memory_disabled_by_config():
    assert not build_offered(msg(tier="owner"), [], [], memory_enabled=False).memory_allowed


# --- duplicate tool names -------------------------------------------------
# Upstream rejects the whole request with "the tool name is invalid or
# duplicated", so a collision must never reach the wire.

def test_gateway_and_mcp_collision_is_deduped():
    offered = build_offered(
        msg(tier="owner"),
        gateway_tools=[gw("shared_name", ["owner"])],
        mcp_tools=[McpTool("shared_name", ["owner"])],
        memory_enabled=False,
    )
    names = [s.name for s in offered.schemas]
    assert names.count("shared_name") == 1, "duplicate schema would be rejected upstream"


def test_mcp_tool_is_not_injected_twice():
    """The turn endpoint must not pre-merge MCP tools into gateway_tools.

    Doing so made every MCP tool appear in both inputs, which the dedupe hid
    but which logged a duplicate warning per tool on every turn.
    """
    offered = build_offered(
        msg(tier="owner"),
        gateway_tools=[gw("sysfile__read_file", ["owner"])],
        mcp_tools=[McpTool("sysfile__read_file", ["owner"])],
        memory_enabled=False,
    )
    assert [s.name for s in offered.schemas].count("sysfile__read_file") == 1
    assert offered.schemas[0].source == "mcp", "the MCP definition should win"


def test_duplicate_gateway_tools_are_collapsed():
    offered = build_offered(
        msg(tier="owner"),
        gateway_tools=[gw("dup", ["owner"]), gw("dup", ["owner"])],
        mcp_tools=[],
        memory_enabled=False,
    )
    assert [s.name for s in offered.schemas].count("dup") == 1


def test_memory_tool_disabled_when_a_tool_already_uses_the_name():
    offered = build_offered(
        msg(tier="owner"),
        gateway_tools=[gw("memory", ["owner"])],
        mcp_tools=[],
        memory_enabled=True,
    )
    # The synthetic memory schema must not be added on top of a real "memory".
    assert offered.memory_allowed is False
    assert [s.name for s in offered.schemas].count("memory") == 1


def test_memory_still_offered_when_name_is_free():
    offered = build_offered(
        msg(tier="owner"),
        gateway_tools=[gw("get_weather", ["owner"])],
        mcp_tools=[],
        memory_enabled=True,
    )
    assert offered.memory_allowed is True
    assert "memory" in offered.names


# --- global tool switches --------------------------------------------------
# The gateway owns the switch list but cannot enumerate MCP tools, so it
# travels on the message and is applied here as well.

def msg_with_disabled(disabled, tier="owner", surface="private", allowed=None):
    return InboundMessage(
        session_key="dm:1" if surface == "private" else "group:9",
        surface=surface,
        requester_qq="1",
        tier=tier,
        allowed_tools=allowed,
        disabled_tools=disabled,
        group_id=None if surface == "private" else "9",
        text="hi",
    )


def test_disabled_gateway_tool_is_not_offered():
    offered = build_offered(
        msg_with_disabled(["send_file"]),
        gateway_tools=[gw("send_file", ["owner"]), gw("get_weather", ["owner"])],
        mcp_tools=[],
        memory_enabled=False,
    )
    assert offered.names == {"get_weather"}


def test_disabled_mcp_tool_is_not_offered():
    """This is the case the gateway cannot handle on its own."""
    offered = build_offered(
        msg_with_disabled(["sysfile__write_file"]),
        gateway_tools=[],
        mcp_tools=[
            McpTool("sysfile__write_file", ["owner"]),
            McpTool("sysfile__read_file", ["owner"]),
        ],
        memory_enabled=False,
    )
    assert offered.names == {"sysfile__read_file"}


def test_disabled_tool_is_refused_even_for_an_unrestricted_tier():
    message = msg_with_disabled(["send_file"])
    offered = build_offered(
        message,
        gateway_tools=[gw("send_file", ["owner"])],
        mcp_tools=[],
        memory_enabled=False,
    )
    assert not offered.allows("send_file")


def test_disabling_memory_switch_hides_the_synthetic_tool():
    """memory is synthesised by the loop, so it needs its own check.

    Without it the switch showed up in the UI but had no effect.
    """
    offered = build_offered(
        msg_with_disabled(["memory"]),
        gateway_tools=[],
        mcp_tools=[],
        memory_enabled=True,
    )
    assert offered.memory_allowed is False
    assert "memory" not in offered.names


def test_memory_still_offered_when_not_disabled():
    offered = build_offered(
        msg_with_disabled([]),
        gateway_tools=[],
        mcp_tools=[],
        memory_enabled=True,
    )
    assert offered.memory_allowed is True
    assert "memory" in offered.names
