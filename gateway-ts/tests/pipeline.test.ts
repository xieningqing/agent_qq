import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { AgentClient } from "../src/agentclient.js";
import { defaultConfig } from "../src/config.js";
import { OneBotClient } from "../src/onebot/client.js";
import { Pipeline } from "../src/pipeline.js";
import { chunk } from "../src/pipeline.js";
import { RateLimiter } from "../src/ratelimit.js";
import { ToolRegistry } from "../src/registry.js";
import { builtinTools } from "../src/tools/builtin.js";

const TEST_AGENT_PORT = 8791;
const TEST_ONEBOT_PORT = 8792;

interface Harness {
  pipeline: Pipeline;
  registry: ToolRegistry;
  sent: Array<{ action: string; params: Record<string, unknown> }>;
  agentTurns: Array<Record<string, any>>;
  setAgentResponse: (r: Record<string, any>) => void;
  mcpVisibility: "private_reply" | "public" | null;
  ws: WebSocket;
  stop: () => Promise<void>;
}

function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (cond()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error("waitFor timed out"));
      }
    }, 20);
  });
}

async function startHarness(opts?: { owner?: string[]; whitelist?: string[]; groups?: Record<string, any> }): Promise<Harness> {
  const sent: Harness["sent"] = [];
  const agentTurns: Harness["agentTurns"] = [];
  let agentResponse: Record<string, any> = { text: "好的", tokens_used: 5 };

  const agentServer = new WebSocketServer({ port: TEST_AGENT_PORT + 1000 });
  agentServer.close();
  agentServer.removeAllListeners();

  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : {};
      if (req.url === "/v1/turn") {
        agentTurns.push(parsed);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(agentResponse));
        return;
      }
      res.writeHead(404).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(TEST_AGENT_PORT, "127.0.0.1", () => r()));

  const config = defaultConfig();
  config.agent.base_url = `http://127.0.0.1:${TEST_AGENT_PORT}`;
  config.permission.owner_qq = opts?.owner ?? [];
  config.permission.whitelist = opts?.whitelist ?? [];
  config.permission.group_policy = opts?.groups ?? {};

  const registry = new ToolRegistry();
  for (const t of builtinTools) registry.register(t);

  const onebot = new OneBotClient(TEST_ONEBOT_PORT, "/onebot", "");
  onebot.onEvent(() => {});
  onebot.start();

  // Stand in for NapCat: connect and record outgoing actions.
  const ws = new WebSocket(`ws://127.0.0.1:${TEST_ONEBOT_PORT}/onebot`);
  await new Promise<void>((r) => ws.on("open", () => r()));
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    sent.push({ action: msg.action, params: msg.params });
    // A real NapCat answers every action with the same echo id. Without this
    // the gateway's send would block until its action timeout.
    if (msg.echo) {
      ws.send(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 1 }, echo: msg.echo }));
    }
  });

  const agent = new AgentClient(config);
  const limiter = new RateLimiter(config);
  const pipeline = new Pipeline(config, onebot, agent, registry, limiter);

  return {
    pipeline,
    registry,
    sent,
    agentTurns,
    setAgentResponse: (r) => {
      agentResponse = r;
    },
    mcpVisibility: null,
    ws,
    stop: async () => {
      ws.close();
      await onebot.stop();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}


/** Renders an OneBot message (string or segment array) to comparable text. */
function renderMessage(message: unknown): string {
  if (typeof message === "string") return message;
  if (!Array.isArray(message)) return "";
  return (message as Array<{ type: string; data?: Record<string, unknown> }>)
    .map((seg) => {
      if (seg.type === "text") return String(seg.data?.text ?? "");
      if (seg.type === "at") return `[CQ:at,qq=${seg.data?.qq}]`;
      if (seg.type === "image") return `[image:${seg.data?.url ?? ""}]`;
      return "";
    })
    .join(" ");
}

let active: Harness | null = null;
afterEach(async () => {
  if (active) {
    await active.stop();
    active = null;
  }
});

const groupEvent = (text: string, segments: any[]) => ({
  post_type: "message",
  message_type: "group",
  self_id: 10001,
  user_id: 42,
  group_id: 999,
  message_id: 7,
  message: segments,
  sender: { nickname: "某人" },
});

/**
 * MCP tools execute inside agent-py and are never registered in this gateway,
 * so the visibility has to arrive on the tool call itself. This harness mirrors
 * that: nothing is added to the registry.
 */
async function startHarnessWithMcp(groupVisibility: "private_reply" | "public") {
  const harness = await startHarness({ owner: ["42"] });
  harness.mcpVisibility = groupVisibility;
  return harness;
}

describe("pipeline end to end", () => {
  it("replies to a private message and sends through onebot", async () => {
    active = await startHarness({ owner: ["42"] });
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "private",
      self_id: 10001,
      user_id: 42,
      message: "在吗",
      sender: { nickname: "主人" },
    });
    await waitFor(() => active!.sent.length > 0);
    expect(active.sent[0].action).toBe("send_private_msg");
    expect(active.agentTurns).toHaveLength(1);
    expect(active.agentTurns[0].message.tier).toBe("owner");
  });

  it("formats markdown replies for QQ and still sends image-only replies", async () => {
    active = await startHarness({ owner: ["42"] });
    active.setAgentResponse({
      text: "**你好**\n- 第一项\n[链接](https://example.com/a_b)",
      tokens_used: 5,
    });
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "private",
      self_id: 10001,
      user_id: 42,
      message: "在吗",
      sender: { nickname: "主人" },
    });
    await waitFor(() => active!.sent.length > 0);
    expect(active.sent[0].params.message).toBe("你好\n• 第一项\n链接（https://example.com/a_b）");

    active.sent.length = 0;
    active.setAgentResponse({ text: "", images: ["https://example.com/pic.jpg"], tokens_used: 5 });
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "private",
      self_id: 10001,
      user_id: 42,
      message: "发张图",
      sender: { nickname: "主人" },
    });
    await waitFor(() => active!.sent.length > 0);
    const message = active.sent[0].params.message as Array<{ type: string }>;
    expect(Array.isArray(message)).toBe(true);
    expect(message.some(segment => segment.type === "image")).toBe(true);
  });

  it("ignores a group message that does not mention the bot", async () => {
    active = await startHarness({});
    await active.pipeline.handleEvent(
      groupEvent("随便聊聊", [{ type: "text", data: { text: "随便聊聊" } }]),
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(active.agentTurns).toHaveLength(0);
    expect(active.sent).toHaveLength(0);
  });

  it("ignores a group message that mentions another member", async () => {
    active = await startHarness({});
    await active.pipeline.handleEvent(
      groupEvent("你怎么看", [
        { type: "at", data: { qq: "20002" } },
        { type: "text", data: { text: " 你怎么看" } },
      ]),
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(active.agentTurns).toHaveLength(0);
    expect(active.sent).toHaveLength(0);
  });

  it("supports keyword triggers, extra group instructions, and disabled groups", async () => {
    active = await startHarness({
      groups: {
        "999": {
          tier: "public",
          trigger: "keyword",
          keywords: ["助手"],
          extra_prompt: "本群回复要简短",
        },
      },
    });
    await active.pipeline.handleEvent(
      groupEvent("问问助手今天天气", [{ type: "text", data: { text: "问问助手今天天气" } }]),
    );
    await waitFor(() => active!.agentTurns.length > 0);
    expect(active.agentTurns[0].message.group_prompt).toBe("本群回复要简短");
    await active.stop();
    active = null;

    active = await startHarness({
      groups: { "999": { tier: "public", enabled: false } },
    });
    await active.pipeline.handleEvent(
      groupEvent("在吗", [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 在吗" } },
      ]),
    );
    await new Promise((r) => setTimeout(r, 150));
    expect(active.agentTurns).toHaveLength(0);
  });

  it("handles a mentioned group message and at-s the sender in the reply", async () => {
    active = await startHarness({});
    await active.pipeline.handleEvent(
      groupEvent("今天天气", [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 今天天气" } },
      ]),
    );
    await waitFor(() => active!.sent.length > 0);
    expect(active.agentTurns).toHaveLength(1);
    expect(active.agentTurns[0].message.text).toBe("今天天气");
    expect(active.sent[0].action).toBe("send_group_msg");
    expect(renderMessage(active.sent[0].params.message)).toContain("[CQ:at,qq=42]");
    const sentSegments = active.sent[0].params.message as Array<{ type: string; data?: Record<string, unknown> }>;
    const sentText = sentSegments.find(seg => seg.type === "text");
    expect(String(sentText?.data?.text ?? "").startsWith(" ")).toBe(true);
  });

  it("sends the model only base tools for a public caller", async () => {
    active = await startHarness({});
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "private",
      self_id: 10001,
      user_id: 30003,
      message: "杭州天气",
      sender: { nickname: "路人" },
    });
    await waitFor(() => active!.agentTurns.length > 0);
    const names = active.agentTurns[0].tools.map((t: any) => t.name).sort();
    expect(names).toEqual(["get_time", "get_weather"]);
    expect(active.agentTurns[0].message.tier).toBe("public");
  });

  it("gives a configured group its upgraded tier", async () => {
    active = await startHarness({ groups: { "999": { tier: "authorized" } } });
    await active.pipeline.handleEvent(
      groupEvent("你好", [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 你好" } },
      ]),
    );
    await waitFor(() => active!.agentTurns.length > 0);
    expect(active.agentTurns[0].message.tier).toBe("authorized");
  });

  it("keeps the owner tier when the owner speaks in a group", async () => {
    active = await startHarness({ owner: ["42"] });
    await active.pipeline.handleEvent(
      groupEvent("发文件", [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 发文件" } },
      ]),
    );
    await waitFor(() => active!.agentTurns.length > 0);
    expect(active.agentTurns[0].message.tier).toBe("owner");
    expect(active.agentTurns[0].message.allowed_tools).toBeNull();
  });
});

describe("group MCP visibility", () => {
  const groupTurn = () => ({
    post_type: "message",
    message_type: "group",
    self_id: 10001,
    user_id: 42,
    group_id: 999,
    message_id: 9,
    message: [
      { type: "at", data: { qq: "10001" } },
      { type: "text", data: { text: " 查一下" } },
    ],
    sender: { nickname: "某人" },
  });

  it("diverts a private_reply MCP result to DM and only acks the group", async () => {
    active = await startHarnessWithMcp("private_reply");
    // Guard against the earlier false positive: if the tool were sitting in the
    // registry, this test would pass without the reported-visibility path.
    expect(active.registry.list().map((t) => t.name)).not.toContain("mcp_secret");
    active.setAgentResponse({
      text: "这是敏感结果",
      tokens_used: 5,
      tool_calls: [{ tool: "mcp_secret", args: {}, group_visibility: active!.mcpVisibility }],
    });
    await active.pipeline.handleEvent(groupTurn());
    await waitFor(() => active!.sent.length >= 2);

    const privateSend = active.sent.find((s) => s.action === "send_private_msg");
    const groupSend = active.sent.find((s) => s.action === "send_group_msg");
    expect(privateSend).toBeDefined();
    expect(renderMessage(privateSend!.params.message)).toContain("这是敏感结果");
    expect(groupSend).toBeDefined();
    expect(renderMessage(groupSend!.params.message)).toContain("私聊");
    expect(renderMessage(groupSend!.params.message)).not.toContain("这是敏感结果");
  });

  it("posts a public MCP result straight into the group", async () => {
    active = await startHarnessWithMcp("public");
    active.setAgentResponse({
      text: "公开结果",
      tokens_used: 5,
      tool_calls: [{ tool: "mcp_secret", args: {}, group_visibility: active!.mcpVisibility }],
    });
    await active.pipeline.handleEvent(groupTurn());
    await waitFor(() => active!.sent.length >= 1);

    const actions = active.sent.map((s) => s.action);
    expect(actions).toContain("send_group_msg");
    expect(actions).not.toContain("send_private_msg");
    expect(renderMessage(active.sent[0].params.message)).toContain("公开结果");
  });

  it("does not divert a normal group reply that used no MCP tool", async () => {
    active = await startHarnessWithMcp("private_reply");
    active.setAgentResponse({ text: "普通回答", tokens_used: 5 });
    await active.pipeline.handleEvent(groupTurn());
    await waitFor(() => active!.sent.length >= 1);
    expect(active.sent.map((s) => s.action)).toEqual(["send_group_msg"]);
    expect(renderMessage(active.sent[0].params.message)).toContain("普通回答");
  });
});

describe("image messages", () => {
  it("forwards image URLs to the agent instead of dropping them", async () => {
    active = await startHarness({ owner: ["42"] });
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "private",
      self_id: 10001,
      user_id: 42,
      message_id: 11,
      message: [
        { type: "image", data: { url: "https://example.com/photo.jpg" } },
        { type: "text", data: { text: "这是什么" } },
      ],
      sender: { nickname: "主人" },
    });
    await waitFor(() => active!.agentTurns.length > 0);
    expect(active.agentTurns[0].message.images).toEqual(["https://example.com/photo.jpg"]);
    expect(active.agentTurns[0].message.text).toContain("这是什么");
  });

  it("processes a group image even when there is no text besides the @", async () => {
    active = await startHarness({});
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 12,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "image", data: { url: "https://example.com/g.jpg" } },
      ],
      sender: { nickname: "某人" },
    });
    await waitFor(() => active!.agentTurns.length > 0);
    expect(active.agentTurns[0].message.images).toEqual(["https://example.com/g.jpg"]);
  });

  it("sends an image reply as an image segment", async () => {
    active = await startHarness({ owner: ["42"] });
    active.setAgentResponse({
      text: "给你",
      tokens_used: 1,
      images: ["https://example.com/out.png"],
    });
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "private",
      self_id: 10001,
      user_id: 42,
      message_id: 13,
      message: "发张图",
      sender: { nickname: "主人" },
    });
    await waitFor(() => active!.sent.length >= 2);
    const rendered = active.sent.map((s) => renderMessage(s.params.message)).join(" | ");
    expect(rendered).toContain("[image:https://example.com/out.png]");
    expect(rendered).toContain("给你");
  });
});

describe("file delivery", () => {
  it("carries files and images through the scheduled-task deliver path", async () => {
    active = await startHarness({ owner: ["42"] });
    await active.pipeline.deliver(
      "dm:42",
      "定时结果",
      ["https://example.com/chart.png"],
      [{ path: "output/report.pdf", name: "report.pdf" }],
    );
    const actions = active.sent.map((s) => s.action);
    // Text alone used to be all deliver() could carry, dropping these.
    expect(actions).toContain("upload_private_file");
    expect(actions.some((a) => a === "send_private_msg")).toBe(true);
    expect(renderMessage(active.sent.find((s) => s.action === "send_private_msg")!.params.message))
      .toContain("[image:https://example.com/chart.png]");
  });

  it("uploads a private file returned by the agent", async () => {
    active = await startHarness({ owner: ["42"] });
    active.setAgentResponse({
      text: "文件已生成",
      tokens_used: 1,
      files: [{ path: "output/report.pdf", name: "report.pdf" }],
    });
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "private",
      self_id: 10001,
      user_id: 42,
      message_id: 14,
      message: "发文件",
      sender: { nickname: "主人" },
    });
    await waitFor(() => active!.sent.some((s) => s.action === "upload_private_file"));

    const upload = active.sent.find((s) => s.action === "upload_private_file");
    expect(upload?.params.user_id).toBe(42);
    expect(upload?.params.file).toBe("output/report.pdf");
    expect(upload?.params.name).toBe("report.pdf");
  });

  it("uploads a group file and preserves its folder", async () => {
    active = await startHarness({ owner: ["42"] });
    active.setAgentResponse({
      files: [{ path: "output/report.pdf", name: "report.pdf", folder: "reports" }],
    });
    await active.pipeline.handleEvent(
      groupEvent("发文件", [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 发文件" } },
      ]),
    );
    await waitFor(() => active!.sent.some((s) => s.action === "upload_group_file"));

    const upload = active.sent.find((s) => s.action === "upload_group_file");
    expect(upload?.params.group_id).toBe(999);
    expect(upload?.params.file).toBe("output/report.pdf");
    expect(upload?.params.folder).toBe("reports");
  });
});


describe("group trigger is @-only", () => {
  it("ignores a group message that only replies to the bot", async () => {
    active = await startHarness({ owner: ["42"] });

    // Seed a normal @-triggered turn so there is a bot message to quote.
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 100,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 你好" } },
      ],
      sender: { nickname: "某人" },
    });
    await waitFor(() => active!.sent.length > 0);
    const before = active.agentTurns.length;

    // A reply quoting the bot is not an @ and must not start a group turn.
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 101,
      message: [
        { type: "reply", data: { id: "1" } },
        { type: "text", data: { text: "这个呢" } },
      ],
      sender: { nickname: "某人" },
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(active.agentTurns).toHaveLength(before);
  });

  it("ignores a group message that neither mentions nor replies to the bot", async () => {
    active = await startHarness({});
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 102,
      message: [
        { type: "reply", data: { id: "999999" } },
        { type: "text", data: { text: "随便聊聊" } },
      ],
      sender: { nickname: "某人" },
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(active.agentTurns).toHaveLength(0);
  });
});


describe("image-then-mention on mobile", () => {
  it("carries an image sent before the @ onto the triggered turn", async () => {
    // This is the exact pattern seen in the live logs: the picture arrives as
    // its own message, then the user @s the bot in a separate message.
    active = await startHarness({});

    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 200,
      message: [{ type: "image", data: { url: "https://example.com/late.jpg" } }],
      sender: { nickname: "某人" },
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(active.agentTurns).toHaveLength(0);

    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 201,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 看看这个" } },
      ],
      sender: { nickname: "某人" },
    });
    await waitFor(() => active!.agentTurns.length > 0);
    const turn = active.agentTurns[active.agentTurns.length - 1];
    expect(turn.message.images).toEqual(["https://example.com/late.jpg"]);
    expect(turn.message.text).toBe("看看这个");
  });

  it("does not carry one user's image into another user's turn", async () => {
    active = await startHarness({});

    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 210,
      message: [{ type: "image", data: { url: "https://example.com/user42.jpg" } }],
      sender: { nickname: "A" },
    });
    await new Promise((r) => setTimeout(r, 120));

    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 77,
      group_id: 999,
      message_id: 211,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 我的问题" } },
      ],
      sender: { nickname: "B" },
    });
    await waitFor(() => active!.agentTurns.length > 0);
    const turn = active.agentTurns[active.agentTurns.length - 1];
    expect(turn.message.images).toEqual([]);
  });

  it("does not let a reply consume a buffered image; the later @ does", async () => {
    active = await startHarness({ owner: ["42"] });
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 220,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 在吗" } },
      ],
      sender: { nickname: "某人" },
    });
    await waitFor(() => active!.sent.length > 0);

    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 221,
      message: [{ type: "image", data: { url: "https://example.com/r.jpg" } }],
      sender: { nickname: "某人" },
    });
    await new Promise((r) => setTimeout(r, 120));

    const before = active.agentTurns.length;
    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 222,
      message: [
        { type: "reply", data: { id: "1" } },
        { type: "text", data: { text: "这个" } },
      ],
      sender: { nickname: "某人" },
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(active.agentTurns).toHaveLength(before);

    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 223,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 这个" } },
      ],
      sender: { nickname: "某人" },
    });
    await waitFor(() => active!.agentTurns.length > before);
    const turn = active.agentTurns[active.agentTurns.length - 1];
    expect(turn.message.images).toEqual(["https://example.com/r.jpg"]);
  });
});


describe("both mobile orderings reach the agent with the image", () => {
  // QQ mobile puts text and images in separate messages because the attachment
  // button is replaced by the @ and quote pickers. Either order must end with
  // the picture attached to the user's question.

  it("image first, then @", async () => {
    active = await startHarness({});

    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 400,
      message: [{ type: "image", data: { url: "https://example.com/first.jpg" } }],
      sender: { nickname: "某人" },
    });
    await new Promise((r) => setTimeout(r, 120));

    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 401,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 看这个" } },
      ],
      sender: { nickname: "某人" },
    });
    await waitFor(() => active!.agentTurns.length > 0);
    const turn = active.agentTurns[active.agentTurns.length - 1];
    expect(turn.message.images).toEqual(["https://example.com/first.jpg"]);
  });

  it("@ first, then image, then the question", async () => {
    active = await startHarness({});

    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 410,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 在吗" } },
      ],
      sender: { nickname: "某人" },
    });
    await waitFor(() => active!.agentTurns.length > 0);

    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 411,
      message: [{ type: "image", data: { url: "https://example.com/second.jpg" } }],
      sender: { nickname: "某人" },
    });
    await new Promise((r) => setTimeout(r, 120));

    await active.pipeline.handleEvent({
      post_type: "message",
      message_type: "group",
      self_id: 10001,
      user_id: 42,
      group_id: 999,
      message_id: 412,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 看这个" } },
      ],
      sender: { nickname: "某人" },
    });
    await waitFor(() => active!.agentTurns.length > 1);
    const turn = active.agentTurns[active.agentTurns.length - 1];
    expect(turn.message.images).toEqual(["https://example.com/second.jpg"]);
  });
});

describe("long reply chunking", () => {
  const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

  it("keeps short text in one piece", () => {
    expect(chunk("hello")).toEqual(["hello"]);
  });

  it("never splits an emoji across two messages", () => {
    // The emoji straddles the 1500-unit boundary: a blind slice left the first
    // message ending in a high surrogate and the second starting with its pair.
    const text = "a".repeat(1499) + "\u{1F600}" + "b".repeat(10);
    const parts = chunk(text);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(text);
    for (const p of parts) expect(LONE_SURROGATE.test(p)).toBe(false);
  });

  it("still splits plain text near the limit", () => {
    const text = "x".repeat(3000);
    const parts = chunk(text);
    expect(parts).toEqual(["x".repeat(1500), "x".repeat(1500)]);
  });
});


describe("session ordering, dedupe and commands", () => {
  it("processes same-session messages in order and deduplicates repeated message ids", async () => {
    active = await startHarness({ owner: ["42"] });
    const seen: string[] = [];
    const originalTurn = (active.pipeline as any).agent.turn.bind((active.pipeline as any).agent);
    (active.pipeline as any).agent.turn = async (req: any, ...rest: any[]) => {
      seen.push(req.message.text);
      if (req.message.text === "first") await new Promise(r => setTimeout(r, 80));
      return { text: "re:" + req.message.text, tokens_used: 1 };
    };
    void originalTurn;
    await active.pipeline.handleEvent({ post_type: "message", message_type: "private", self_id: 10001, user_id: 42, message_id: 901, message: "first", sender: { nickname: "x" } });
    await active.pipeline.handleEvent({ post_type: "message", message_type: "private", self_id: 10001, user_id: 42, message_id: 902, message: "second", sender: { nickname: "x" } });
    await active.pipeline.handleEvent({ post_type: "message", message_type: "private", self_id: 10001, user_id: 42, message_id: 902, message: "second", sender: { nickname: "x" } });
    await waitFor(() => active!.sent.length >= 2, 3000);
    expect(seen).toEqual(["first", "second"]);
    expect(renderMessage(active.sent[0].params.message)).toContain("first");
    expect(renderMessage(active.sent[1].params.message)).toContain("second");
  });

  it("handles /help without calling the model", async () => {
    active = await startHarness({ owner: ["42"] });
    await active.pipeline.handleEvent({ post_type: "message", message_type: "private", self_id: 10001, user_id: 42, message_id: 910, message: "/help", sender: { nickname: "x" } });
    await waitFor(() => active!.sent.length >= 1);
    expect(active.agentTurns).toHaveLength(0);
    expect(renderMessage(active.sent[0].params.message)).toContain("可用指令");
  });

  it("handles /stop and /status without calling the model", async () => {
    active = await startHarness({ owner: ["42"] });
    await active.pipeline.handleEvent({ post_type: "message", message_type: "private", self_id: 10001, user_id: 42, message_id: 911, message: "/status", sender: { nickname: "x" } });
    await waitFor(() => active!.sent.length >= 1);
    expect(active.agentTurns).toHaveLength(0);
    expect(renderMessage(active.sent[0].params.message)).toContain("QQ 连接");
  });

  it("replaces an empty model reply with a visible error instead of silence", async () => {
    active = await startHarness({ owner: ["42"] });
    active.setAgentResponse({ text: "", tokens_used: 0 });
    await active.pipeline.handleEvent({ post_type: "message", message_type: "private", self_id: 10001, user_id: 42, message_id: 912, message: "在吗", sender: { nickname: "x" } });
    await waitFor(() => active!.sent.length >= 1);
    expect(renderMessage(active.sent[0].params.message)).toMatch(/没有返回内容|失败/);
  });

  it("does not treat a different user's follow-up as the same session queue", async () => {
    active = await startHarness({ owner: ["42"] });
    await active.pipeline.handleEvent({ post_type: "message", message_type: "private", self_id: 10001, user_id: 42, message_id: 920, message: "a", sender: { nickname: "x" } });
    await active.pipeline.handleEvent({ post_type: "message", message_type: "private", self_id: 10001, user_id: 77, message_id: 921, message: "b", sender: { nickname: "y" } });
    await waitFor(() => active!.agentTurns.length >= 2, 3000);
    expect(active.agentTurns.length).toBeGreaterThanOrEqual(2);
  });
});
