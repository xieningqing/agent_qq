from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field

Tier = Literal["owner", "authorized", "public"]
Surface = Literal["private", "group"]


class InboundMessage(BaseModel):
    session_key: str
    surface: Surface
    requester_qq: str
    tier: Tier
    allowed_tools: list[str] | None = None
    # Tools switched off globally in the gateway config. MCP tools are executed
    # here, so this list has to travel with the message to filter them.
    disabled_tools: list[str] = Field(default_factory=list)
    group_id: str | None = None
    message_id: str = ""
    request_id: str = ""
    text: str
    images: list[str] = Field(default_factory=list)
    attachments: list[AttachmentRef] = Field(default_factory=list)
    sender_name: str = ""
    mentioned: bool = False
    group_prompt: str = ""
    role_prompt: str = ""
    role_name: str = ""
    role_skill_ids: list[str] = Field(default_factory=list)
    timeout_ms: int = 0
    debug: bool = False
    model_id: str = ""
    model_route: str = ""
    routing: dict[str, Any] = Field(default_factory=dict)


class AttachmentRef(BaseModel):
    name: str
    path: str
    mime: str = ""
    size: int = 0


class ToolSchema(BaseModel):
    name: str
    description: str = ""
    parameters: dict[str, Any] = Field(default_factory=dict)
    tiers: list[str] = Field(default_factory=list)
    source: str = "builtin"
    available: bool = True
    # Whether this tool's output may be posted into a group chat. Null means
    # "not specified": gateway tools omit it, and defaulting those to
    # private_reply diverted ordinary group answers (weather, time) to DM.
    group_visibility: str | None = None


class TurnRequest(BaseModel):
    message: InboundMessage
    tools: list[ToolSchema] = Field(default_factory=list)
    memory: Any | None = None


class ToolCall(BaseModel):
    tool: str
    args: dict[str, Any] = Field(default_factory=dict)
    # MCP only: lets the gateway keep a private_reply result out of a group.
    group_visibility: str | None = None


class OutboundFile(BaseModel):
    path: str
    name: str | None = None
    folder: str | None = None


class TurnResponse(BaseModel):
    text: str
    tokens_used: int = 0
    input_tokens: int = 0
    output_tokens: int = 0
    model: str = ""
    model_id: str = ""
    channel_id: str = ""
    route_type: str = ""
    attempts: int = 0
    error: str = ""
    error_category: str = ""
    cancelled: bool = False
    estimated_cost: float | None = None
    currency: str = ""
    tool_calls: list[ToolCall] = Field(default_factory=list)
    images: list[str] = Field(default_factory=list)
    files: list[OutboundFile] = Field(default_factory=list)


class ToolContext(BaseModel):
    session_key: str
    surface: Surface
    requester_qq: str
    tier: Tier
    allowed_tools: list[str] | None = None
    group_id: str | None = None
    message_id: str = ""
    request_id: str = ""
