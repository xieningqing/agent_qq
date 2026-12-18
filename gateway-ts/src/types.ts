export type Tier = "owner" | "authorized" | "public";
export type Surface = "private" | "group";
export type DeliveryStatus = "confirmed" | "rejected" | "unknown";

export interface DeliveryResult {
  status: DeliveryStatus;
  action: string;
  target: string;
  message_id?: string | null;
  error?: string;
}

export interface AttachmentRef {
  name: string;
  path: string;
  mime?: string;
  size?: number;
}

export interface ToolContext {
  session_key: string;
  surface: Surface;
  requester_qq: string;
  tier: Tier;
  /** null means "everything this tier allows"; a list narrows it further. */
  allowed_tools: string[] | null;
  group_id: string | null;
  message_id: string;
  request_id: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  tiers: Tier[];
  source: "builtin" | "plugin" | "mcp";
  plugin?: string;
  available: boolean;
  /** MCP only: whether this tool's result may appear in a group chat. */
  group_visibility?: "private_reply" | "public";
  handler: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  tiers: Tier[];
  source: string;
  available: boolean;
  group_visibility?: "private_reply" | "public";
}

export interface InboundMessage {
  session_key: string;
  surface: Surface;
  requester_qq: string;
  tier: Tier;
  allowed_tools: string[] | null;
  /**
   * Tools switched off globally. Carried to the agent because MCP tools are
   * executed there and the gateway cannot enumerate them.
   */
  disabled_tools?: string[];
  group_id: string | null;
  message_id: string;
  request_id: string;
  text: string;
  /** Remote image URLs extracted from OneBot image segments. */
  images: string[];
  /** Files already downloaded into the shared output volume for this request. */
  attachments?: AttachmentRef[];
  sender_name: string;
  mentioned: boolean;
  group_prompt?: string;
  role_prompt?: string;
  role_name?: string;
  role_skill_ids?: string[];
  /** End-to-end budget for the turn (model + tools), in milliseconds. */
  timeout_ms?: number;
  /** Leaves production memories/usage/tasks untouched when true. */
  debug?: boolean;
  /** Optional explicit model override, validated against configured models. */
  model_id?: string;
  /** Extra user context available to model routing (e.g. image present). */
  model_route?: string;
  /** Gateway model_routing section, passed so Agent routing stays in one admin source. */
  routing?: Record<string, unknown>;
}

export interface ToolCallRequest {
  tool: string;
  args: Record<string, unknown>;
  context: ToolContext;
}

export interface ToolCallResult {
  ok: boolean;
  result?: unknown;
  error?: string;
}
