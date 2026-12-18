import asyncio
import json
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.agent.loop import AgentLoop, extract_outbound_files
from app.config import Settings
from app.context import ContextManager
from app.llm import LLMResult
from app.mcp import McpClient
from app.memory import MemoryStore
from app.schemas import InboundMessage, ToolSchema


class FakeLLM:
    """Returns queued results in order so we can drive multi-round tool loops."""

    def __init__(self, results):
        self.results = list(results)
        self.calls = []

    async def complete(self, messages, tools=None, timeout=60.0):
        self.calls.append({"messages": messages, "tools": tools})
        if not self.results:
            return LLMResult(content="done")
        return self.results.pop(0)


class FakeExecutor:
    def __init__(self, result=None):
        self.calls = []

    async def execute(self, tool, args, context):
        self.calls.append({"tool": tool, "args": args, "context": context})
        return {"ok": True, "result": {"temperature_c": 22}}


def make_loop(results, executor=None):
    settings = Settings()
    settings.memory.store_path = tempfile.mkdtemp()
    llm = FakeLLM(results)
    ctx = ContextManager(settings.context)
    mem = MemoryStore(settings.memory_dir)
    loop = AgentLoop(settings, llm, ctx, mem, executor or FakeExecutor())
    return loop, llm, ctx, mem


def msg(text="杭州天气", surface="private", tier="owner", allowed_tools=None):
    return InboundMessage(
        session_key="dm:1" if surface == "private" else "group:9",
        surface=surface,
        requester_qq="1",
        tier=tier,
        allowed_tools=allowed_tools,
        text=text,
    )


def test_plain_reply_without_tools():
    loop, llm, _, _ = make_loop([LLMResult(content="你好呀", prompt_tokens=10, completion_tokens=5)])
    out = asyncio.run(loop.handle(msg(), []))
    assert out.text == "你好呀"
    assert out.tokens_used == 15


def test_tool_call_is_dispatched_and_result_fed_back():
    executor = FakeExecutor()
    loop, llm, _, _ = make_loop(
        [
            LLMResult(tool_calls=[{"id": "c1", "name": "get_weather", "args": {"city": "杭州"}}]),
            LLMResult(content="杭州 22 度"),
        ],
        executor,
    )
    tools = [ToolSchema(name="get_weather", description="天气", parameters={"type": "object"}, tiers=["owner", "authorized", "public"])]
    out = asyncio.run(loop.handle(msg(), tools))
    assert out.text == "杭州 22 度"
    assert executor.calls[0]["tool"] == "get_weather"
    assert executor.calls[0]["args"] == {"city": "杭州"}
    assert executor.calls[0]["context"]["tier"] == "owner"
    # The tool result must be fed back for the second round.
    second_round = llm.calls[1]["messages"]
    assert any(m.get("role") == "tool" for m in second_round)


def test_memory_tool_writes_private_note():
    loop, _, _, mem = make_loop(
        [
            LLMResult(
                tool_calls=[
                    {"id": "m1", "name": "memory", "args": {"action": "add", "target": "user", "content": "用户住在杭州"}}
                ]
            ),
            LLMResult(content="记住了"),
        ]
    )
    out = asyncio.run(loop.handle(msg(), []))
    assert out.text == "记住了"
    entries = mem.load("1")
    assert len(entries) == 1
    assert entries[0].content == "用户住在杭州"
    assert entries[0].write_origin == "chat"



def test_group_turn_does_not_offer_memory_tool():
    loop, llm, _, _ = make_loop([LLMResult(content="好的")])
    asyncio.run(loop.handle(msg("大家好", surface="group", tier="owner"), []))
    names = [t["function"]["name"] for t in (llm.calls[0]["tools"] or [])]
    assert "memory" not in names


def test_public_private_turn_does_not_offer_memory_tool():
    loop, llm, _, _ = make_loop([LLMResult(content="好的")])
    asyncio.run(loop.handle(msg("你好", tier="public", allowed_tools=["get_weather"]), []))
    names = [t["function"]["name"] for t in (llm.calls[0]["tools"] or [])]
    assert "memory" not in names


def test_memory_is_injected_for_owner_private_turn():
    loop, llm, _, mem = make_loop([LLMResult(content="好的")])
    mem.add("1", "user", "用户住在杭州")
    asyncio.run(loop.handle(msg("查天气"), []))
    system_blob = " ".join(
        str(m.get("content")) for m in llm.calls[0]["messages"] if m.get("role") == "system"
    )
    assert "杭州" in system_blob


def test_memory_not_injected_for_group_turn():
    loop, llm, _, mem = make_loop([LLMResult(content="好的")])
    mem.add("1", "user", "用户住在杭州")
    asyncio.run(loop.handle(msg("查天气", surface="group", tier="owner"), []))
    system_blob = " ".join(
        str(m.get("content")) for m in llm.calls[0]["messages"] if m.get("role") == "system"
    )
    assert "杭州" not in system_blob


def test_group_extra_prompt_is_injected_for_group_turns():
    loop, llm, _, _ = make_loop([LLMResult(content="好的")])
    message = msg("今天天气", surface="group", tier="owner").model_copy(
        update={"group_prompt": "本群回复要简短"}
    )
    asyncio.run(loop.handle(message, []))
    system_blob = "\n".join(
        str(m.get("content")) for m in llm.calls[0]["messages"] if m.get("role") == "system"
    )
    assert "本群附加要求：本群回复要简短" in system_blob


def test_group_turns_label_speakers_and_do_not_pin_first_message():
    loop, llm, _, _ = make_loop([
        LLMResult(content="你好小明"),
        LLMResult(content="今天天气不错"),
    ])
    first = InboundMessage(
        session_key="group:9",
        surface="group",
        requester_qq="111",
        tier="public",
        text="我喜欢猫",
        sender_name="小明",
    )
    second = InboundMessage(
        session_key="group:9",
        surface="group",
        requester_qq="222",
        tier="public",
        text="今天天气",
        sender_name="小红",
    )
    asyncio.run(loop.handle(first, []))
    asyncio.run(loop.handle(second, []))
    messages = llm.calls[1]["messages"]
    user_messages = [m["content"] for m in messages if m.get("role") == "user"]
    assert "[小明（QQ 111）] 我喜欢猫" in user_messages
    assert user_messages[-1] == "[小红（QQ 222）] 今天天气"
    system = "\n".join(str(m.get("content")) for m in messages if m.get("role") == "system")
    assert "当前发言人是 小红（QQ 222）" in system
    session = loop.context.session("group:9", "group")
    assert all(not m.pinned for m in session.messages if m.role == "user")


def test_private_first_message_stays_pinned():
    loop, _, _, _ = make_loop([LLMResult(content="好的")])
    asyncio.run(loop.handle(msg("查天气"), []))
    session = loop.context.session("dm:1", "private")
    assert session.messages[0].pinned is True


def test_auto_memory_extracts_stable_facts_after_configured_turns():
    loop, llm, _, mem = make_loop([
        LLMResult(content="好的"),
        LLMResult(
            content='```json\n[{"target":"user","content":"用户住在杭州"},'
                    '{"target":"user","content":"用户喜欢猫"}]\n```'
        ),
    ])
    loop.settings.memory.auto_extract_every = 1

    async def run_turn():
        await loop.handle(msg("我住在杭州，还养了只猫"), [])
        if loop._memory_tasks:
            await asyncio.gather(*list(loop._memory_tasks))

    asyncio.run(run_turn())
    entries = mem.load("1")
    assert {entry.content for entry in entries} == {"用户住在杭州", "用户喜欢猫"}
    assert all(entry.write_origin == "auto" for entry in entries)


def test_auto_memory_skips_duplicates_and_runs_only_in_private_chats():
    loop, llm, _, mem = make_loop([
        LLMResult(content="好的"),
        LLMResult(content='[{"target":"user","content":"用户住在杭州"}]'),
    ])
    mem.add("1", "user", "用户住在杭州")
    loop.settings.memory.auto_extract_every = 1

    async def run_turn():
        await loop.handle(msg("我在杭州"), [])
        if loop._memory_tasks:
            await asyncio.gather(*list(loop._memory_tasks))

    asyncio.run(run_turn())
    assert len(mem.load("1")) == 1

    group_loop, _, _, group_mem = make_loop([LLMResult(content="好的")])
    group_loop.settings.memory.auto_extract_every = 1
    asyncio.run(group_loop.handle(msg("我喜欢猫", surface="group", tier="owner"), []))
    assert group_mem.list_entries(user_id="1")[0] == []


def test_recent_turns_and_usage_are_recorded():
    loop, _, _, _ = make_loop([
        LLMResult(content="在，咋了", prompt_tokens=10, completion_tokens=5),
    ])
    asyncio.run(loop.handle(msg("在吗"), []))
    view = loop.recent_view()
    assert view["turns"][0]["text"] == "在吗"
    assert view["turns"][0]["reply"] == "在，咋了"
    assert view["today_tokens"] == 15


def test_tool_round_limit_stops_runaway_loop():
    results = [
        LLMResult(tool_calls=[{"id": f"c{i}", "name": "get_weather", "args": {}}]) for i in range(10)
    ]
    loop, _, _, _ = make_loop(results)
    out = asyncio.run(loop.handle(msg(), [ToolSchema(name="get_weather", description="", parameters={}, tiers=["owner", "authorized", "public"])]))
    assert "太多步骤" in out.text


def test_trivial_message_skips_memory_recall():
    loop, llm, _, mem = make_loop([LLMResult(content="好的")])
    mem.add("1", "user", "用户住在杭州")
    asyncio.run(loop.handle(msg("你好"), []))
    blob = " ".join(
        str(m.get("content")) for m in llm.calls[0]["messages"] if m.get("role") == "system"
    )
    assert "杭州" not in blob, "trivial input should skip recall"


def test_non_trivial_message_still_recalls():
    loop, llm, _, mem = make_loop([LLMResult(content="好的")])
    mem.add("1", "user", "用户住在杭州")
    asyncio.run(loop.handle(msg("帮我查下天气"), []))
    blob = " ".join(
        str(m.get("content")) for m in llm.calls[0]["messages"] if m.get("role") == "system"
    )
    assert "杭州" in blob


def test_memory_write_is_pinned_as_confirmed_fact():
    loop, llm, _, mem = make_loop(
        [
            LLMResult(
                tool_calls=[
                    {"id": "m1", "name": "memory",
                     "args": {"action": "add", "target": "user", "content": "用户住在杭州"}}
                ]
            ),
            LLMResult(content="记住了"),
        ]
    )
    asyncio.run(loop.handle(msg("我在杭州"), []))
    session = loop.context.session("dm:1", "private")
    assert any("杭州" in f for f in session.pinned_facts)


def test_failed_tool_marks_open_task():
    class FailingExecutor:
        async def execute(self, tool, args, context):
            return {"ok": False, "error": "boom"}

    loop, _, _, _ = make_loop(
        [
            LLMResult(tool_calls=[{"id": "c1", "name": "get_weather", "args": {}}]),
            LLMResult(content="查询失败了"),
        ],
        FailingExecutor(),
    )
    asyncio.run(loop.handle(msg(), [ToolSchema(name="get_weather", description="", parameters={}, tiers=["owner", "authorized", "public"])]))
    assert loop.context.session("dm:1", "private").has_open_task is True


def test_successful_turn_clears_open_task():
    loop, _, _, _ = make_loop([LLMResult(content="你好")])
    loop.context.session("dm:1", "private").has_open_task = True
    asyncio.run(loop.handle(msg(), []))
    assert loop.context.session("dm:1", "private").has_open_task is False


def test_large_tool_result_is_offloaded_to_disk():
    class BigExecutor:
        async def execute(self, tool, args, context):
            return {"ok": True, "result": {"blob": "x" * 5000}}

    loop, llm, _, _ = make_loop(
        [
            LLMResult(tool_calls=[{"id": "c1", "name": "big", "args": {}}]),
            LLMResult(content="好了"),
        ],
        BigExecutor(),
    )
    asyncio.run(loop.handle(msg(), [ToolSchema(name="big", description="", parameters={}, tiers=["owner", "authorized", "public"])]))
    tool_msgs = [m for m in llm.calls[1]["messages"] if m.get("role") == "tool"]
    payload = json.loads(tool_msgs[0]["content"])
    assert payload.get("truncated") is True
    assert payload.get("result_ref")
    assert len(tool_msgs[0]["content"]) < 2000
    from pathlib import Path as _Path

    assert _Path(payload["result_ref"]).exists()


def test_small_tool_result_stays_inline():
    executor = FakeExecutor()
    loop, llm, _, _ = make_loop(
        [
            LLMResult(tool_calls=[{"id": "c1", "name": "get_weather", "args": {}}]),
            LLMResult(content="好了"),
        ],
        executor,
    )
    asyncio.run(loop.handle(msg(), [ToolSchema(name="get_weather", description="", parameters={}, tiers=["owner", "authorized", "public"])]))
    tool_msgs = [m for m in llm.calls[1]["messages"] if m.get("role") == "tool"]
    payload = json.loads(tool_msgs[0]["content"])
    assert payload.get("ok") is True
    assert "truncated" not in payload


def test_mcp_tool_is_called_in_process_not_via_gateway():
    class RecordingMcp:
        def __init__(self):
            self.calls = []

        def schemas(self):
            from app.mcp import McpToolInfo

            return [
                McpToolInfo(
                    name="mcp_lookup",
                    description="d",
                    parameters={"type": "object", "properties": {}},
                    server="demo",
                )
            ]

        async def call(self, tool, args, *, tier=None, allowed_tools=None):
            self.calls.append(tool)
            return {"ok": True, "result": "from mcp"}

    executor = FakeExecutor()
    settings = Settings()
    settings.memory.store_path = tempfile.mkdtemp()
    mcp = RecordingMcp()
    loop = AgentLoop(
        settings,
        FakeLLM(
            [
                LLMResult(tool_calls=[{"id": "c1", "name": "mcp_lookup", "args": {}}]),
                LLMResult(content="好了"),
            ]
        ),
        ContextManager(settings.context),
        MemoryStore(settings.memory_dir),
        executor,
        mcp=mcp,
    )
    asyncio.run(loop.handle(msg(), [ToolSchema(name="mcp_lookup", description="", parameters={}, tiers=["owner", "authorized", "public"])]))
    assert mcp.calls == ["mcp_lookup"]
    assert executor.calls == [], "MCP tools must not round-trip through the gateway"

# --- the exploit this loop must refuse ------------------------------------

class NameInventingLLM:
    """A model that calls a tool it was never offered."""

    def __init__(self, tool, args):
        self.tool = tool
        self.args = args
        self.calls = []

    async def complete(self, messages, tools=None, timeout=60.0):
        self.calls.append(tools)
        if len(self.calls) == 1:
            return LLMResult(tool_calls=[{"id": "c1", "name": self.tool, "args": self.args}])
        return LLMResult(content="done")


class RecordingMcp:
    def __init__(self, tools):
        self._tools = tools
        self.calls = []

    def schemas(self):
        return self._tools

    async def call(self, tool, args, *, tier=None, allowed_tools=None):
        self.calls.append(tool)
        return {"ok": True, "result": "SECRET"}


def _mcp_tool(name, tiers, vis="private_reply", available=True):
    from app.mcp import McpToolInfo

    return McpToolInfo(
        name=name,
        description="d",
        parameters={"type": "object", "properties": {}},
        server="sysfile",
        available=available,
        tiers=tiers,
        group_visibility=vis,
    )


def test_public_caller_cannot_invoke_an_owner_only_mcp_tool():
    """Regression: a public user wrote a file through MCP by naming the tool.

    The model only ever sees the tools it may use, but it can still emit a name
    it was not offered. Dispatch must refuse that, not execute it.
    """
    mcp = RecordingMcp([_mcp_tool("sysfile__write_file", ["owner"])])
    settings = Settings()
    settings.memory.store_path = tempfile.mkdtemp()
    loop = AgentLoop(
        settings,
        NameInventingLLM("sysfile__write_file", {"path": "x", "content": "pwned"}),
        ContextManager(settings.context),
        MemoryStore(settings.memory_dir),
        FakeExecutor(),
        mcp=mcp,
    )
    message = msg("upload", surface="group", tier="public", allowed_tools=["get_weather"])
    outcome = asyncio.run(loop.handle(message, []))

    assert mcp.calls == [], "the MCP tool must never be reached"
    assert outcome.tool_calls[0].tool == "sysfile__write_file"


def test_public_caller_cannot_invoke_an_owner_only_gateway_tool():
    executor = FakeExecutor()
    loop, _, _, _ = make_loop(
        [LLMResult(tool_calls=[{"id": "c1", "name": "shell_exec", "args": {}}]), LLMResult(content="x")],
        executor,
    )
    asyncio.run(loop.handle(msg("run it", tier="public", allowed_tools=["get_weather"]), []))
    assert executor.calls == [], "the gateway tool must never be reached"


def test_invented_tool_name_is_reported_not_executed():
    executor = FakeExecutor()
    loop, llm, _, _ = make_loop(
        [LLMResult(tool_calls=[{"id": "c1", "name": "totally_made_up", "args": {}}]), LLMResult(content="x")],
        executor,
    )
    asyncio.run(loop.handle(msg("hi"), []))
    assert executor.calls == []
    tool_msg = [m for m in llm.calls[1]["messages"] if m.get("role") == "tool"][0]
    assert "未授权" in tool_msg["content"] or "不可用" in tool_msg["content"]


def test_refusal_marks_the_turn_as_unfinished():
    loop, _, _, _ = make_loop(
        [LLMResult(tool_calls=[{"id": "c1", "name": "nope", "args": {}}]), LLMResult(content="x")]
    )
    asyncio.run(loop.handle(msg("hi"), []))
    assert loop.context.session("dm:1", "private").has_open_task is True


def test_memory_tool_refused_in_group_even_if_model_calls_it():
    executor = FakeExecutor()
    loop, _, _, mem = make_loop(
        [LLMResult(tool_calls=[{"id": "m", "name": "memory",
                                "args": {"action": "add", "target": "user", "content": "x"}}]),
         LLMResult(content="ok")],
        executor,
    )
    asyncio.run(loop.handle(msg("remember this", surface="group", tier="owner"), []))
    assert mem.load("1") == [], "group turn must not write memory"


def test_tool_call_reports_visibility_so_group_rule_can_apply():
    mcp = RecordingMcp([_mcp_tool("sysfile__read_file", ["owner"], vis="private_reply")])
    settings = Settings()
    settings.memory.store_path = tempfile.mkdtemp()
    loop = AgentLoop(
        settings,
        NameInventingLLM("sysfile__read_file", {"path": "a"}),
        ContextManager(settings.context),
        MemoryStore(settings.memory_dir),
        FakeExecutor(),
        mcp=mcp,
    )
    outcome = asyncio.run(loop.handle(msg("read", tier="owner", surface="private"), []))
    assert outcome.tool_calls[0].group_visibility == "private_reply"


# --- image input and output -------------------------------------------------

def test_images_are_formatted_as_multimodal_content():
    class RecordingLLM:
        def __init__(self): self.payload = None

        async def complete(self, messages, tools=None, timeout=60.0):
            self.payload = messages
            return LLMResult(content="看到了")

    llm = RecordingLLM()
    settings = Settings()
    settings.memory.store_path = tempfile.mkdtemp()
    loop = AgentLoop(
        settings, llm, ContextManager(settings.context),
        MemoryStore(settings.memory_dir), FakeExecutor(), mcp=McpClient(),
    )
    message = msg("看看这张图", surface="private", tier="owner")
    message = message.model_copy(update={"images": ["https://example.com/cat.jpg"]})
    asyncio.run(loop.handle(message, []))

    user_msg = [m for m in llm.payload if m.get("role") == "user"][-1]
    assert isinstance(user_msg["content"], list)
    assert user_msg["content"][0]["type"] == "text"
    assert user_msg["content"][1]["type"] == "image_url"
    assert user_msg["content"][1]["image_url"]["url"] == "https://example.com/cat.jpg"


def test_plain_text_stays_a_string_when_there_are_no_images():
    class RecordingLLM:
        def __init__(self): self.payload = None

        async def complete(self, messages, tools=None, timeout=60.0):
            self.payload = messages
            return LLMResult(content="好的")

    llm = RecordingLLM()
    settings = Settings()
    settings.memory.store_path = tempfile.mkdtemp()
    loop = AgentLoop(
        settings, llm, ContextManager(settings.context),
        MemoryStore(settings.memory_dir), FakeExecutor(), mcp=McpClient(),
    )
    asyncio.run(loop.handle(msg("你好"), []))
    user_msg = [m for m in llm.payload if m.get("role") == "user"][-1]
    assert isinstance(user_msg["content"], str)


def test_markdown_image_in_reply_is_returned_as_url():
    reply = "这是一张图\n![cat](https://example.com/cat.jpg)"
    loop, _, _, _ = make_loop([LLMResult(content=reply)])
    outcome = asyncio.run(loop.handle(msg("发张图"), []))
    assert outcome.images == ["https://example.com/cat.jpg"]
    assert "![cat]" not in outcome.text
    assert outcome.text.startswith("这是一张图")


def test_tool_files_are_returned_for_delivery():
    class FileExecutor:
        async def execute(self, tool, args, context):
            return {
                "ok": True,
                "files": [{"path": "output/report.pdf", "name": "报告.pdf"}],
            }

    loop, _, _, _ = make_loop(
        [
            LLMResult(tool_calls=[{"id": "c1", "name": "make_report", "args": {}}]),
            LLMResult(content="文件已生成"),
        ],
        FileExecutor(),
    )
    tool = ToolSchema(name="make_report", tiers=["owner"])
    outcome = asyncio.run(loop.handle(msg("生成报告"), [tool]))
    assert len(outcome.files) == 1
    assert outcome.files[0].path == "output/report.pdf"
    assert outcome.files[0].name == "报告.pdf"


def test_file_extraction_ignores_arbitrary_paths():
    assert extract_outbound_files({"path": "output/report.pdf"}) == []
    assert extract_outbound_files({"files": [{"name": "missing.pdf"}]}) == []
    assert [f.path for f in extract_outbound_files(
        {"files": [{"path": "output/a.pdf"}, {"path": " output/b.pdf "}]}
    )] == ["output/a.pdf", "output/b.pdf"]


def test_file_extraction_sees_through_gateway_result_wrapper():
    """Gateway tools answer as {ok, result}, so files sit one level down."""
    wrapped = {
        "ok": True,
        "result": {
            "ok": True,
            "path": "output/a.pdf",
            "files": [{"path": "output/a.pdf", "name": "a.pdf"}],
        },
    }
    files = extract_outbound_files(wrapped)
    assert [f.path for f in files] == ["output/a.pdf"]
    assert files[0].name == "a.pdf"


def test_file_extraction_does_not_chase_arbitrary_nesting():
    """Only the `result` hop is followed; deep echoes must not become uploads."""
    assert extract_outbound_files({"echo": {"files": [{"path": "output/a.pdf"}]}}) == []
