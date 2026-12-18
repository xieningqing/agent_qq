from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Iterable

from ..schemas import InboundMessage, ToolSchema

logger = logging.getLogger(__name__)

MEMORY_TOOL_NAME = "memory"

# Tiers that may read and write their own private memory.
MEMORY_TIERS = ("owner", "authorized")


def tier_allows(
    tool_tiers: Iterable[str],
    name: str,
    tier: str,
    allowed_tools: list[str] | None,
    disabled_tools: Iterable[str] | None = None,
) -> bool:
    """
    The single permission predicate used for every tool, whatever its source.

    A tool is callable when the caller's tier is declared by the tool AND, when
    the caller carries an explicit allowlist, the tool is named in it. Keeping
    this in one place is what stops MCP tools from skipping the check that
    gateway-hosted tools go through.
    """
    if disabled_tools and name in set(disabled_tools):
        return False
    if tier not in set(tool_tiers):
        return False
    if allowed_tools is not None and name not in allowed_tools:
        return False
    return True


def memory_allowed(message: InboundMessage, enabled: bool) -> bool:
    """Memory is private-chat only and never available to the public tier."""
    return enabled and message.surface == "private" and message.tier in MEMORY_TIERS


@dataclass(frozen=True)
class OfferedSet:
    """
    Exactly what this turn may execute.

    The model is only shown `schemas`, but the model can still invent a tool name
    it was never offered. `names` is therefore the authority for dispatch: a name
    outside this set is refused no matter where it came from.
    """

    schemas: list[ToolSchema]
    names: frozenset[str]
    memory_allowed: bool

    def allows(self, name: str) -> bool:
        return name in self.names

    def visibility_of(self, name: str) -> str | None:
        for schema in self.schemas:
            if schema.name == name:
                return getattr(schema, "group_visibility", None)
        return None


def build_offered(
    message: InboundMessage,
    gateway_tools: list[ToolSchema],
    mcp_tools: list[Any],
    *,
    memory_enabled: bool,
) -> OfferedSet:
    """
    Computes the callable set for one turn from every tool source.

    Gateway tools and MCP tools are filtered by the same predicate, so the two
    cannot drift apart. Memory is added only when this caller may use it.
    """
    schemas: list[ToolSchema] = []

    for tool in gateway_tools:
        if not tool.available:
            continue
        if tier_allows(
            tool.tiers,
            tool.name,
            message.tier,
            message.allowed_tools,
            message.disabled_tools,
        ):
            schemas.append(tool)

    for tool in mcp_tools:
        if not getattr(tool, "available", True):
            continue
        tiers = list(getattr(tool, "tiers", []) or [])
        name = str(getattr(tool, "name", ""))
        if not name or not tier_allows(
            tiers,
            name,
            message.tier,
            message.allowed_tools,
            message.disabled_tools,
        ):
            continue
        schemas.append(
            ToolSchema(
                name=name,
                description=str(getattr(tool, "description", "") or ""),
                parameters=dict(getattr(tool, "parameters", {}) or {}),
                tiers=tiers,
                source="mcp",
                available=True,
                group_visibility=str(getattr(tool, "group_visibility", "private_reply")),
            )
        )

    # A duplicate tool name makes the upstream reject the whole request with
    # "the tool name is invalid or duplicated", so the last definition of a
    # given name wins rather than being sent twice.
    deduped: dict[str, ToolSchema] = {}
    for schema in schemas:
        if schema.name in deduped:
            logger.warning(
                "duplicate tool name %r from %s replaced by %s",
                schema.name,
                deduped[schema.name].source,
                schema.source,
            )
        deduped[schema.name] = schema
    schemas = list(deduped.values())

    names = {t.name for t in schemas}
    allow_memory = memory_allowed(message, memory_enabled)
    # The memory tool is synthesised by the loop rather than registered, so it
    # never passes through the loop above. Without this check a global switch
    # naming "memory" looked effective in the UI but did nothing.
    if allow_memory and MEMORY_TOOL_NAME in set(message.disabled_tools or []):
        allow_memory = False
    if allow_memory:
        # memory is added as a synthetic schema by the loop; if a real tool
        # already claimed that name the loop would send it twice.
        if MEMORY_TOOL_NAME in names:
            logger.warning(
                "a tool named %r already exists; disabling the built-in memory tool",
                MEMORY_TOOL_NAME,
            )
            allow_memory = False
        else:
            names.add(MEMORY_TOOL_NAME)
    else:
        allow_memory = False

    return OfferedSet(
        schemas=schemas,
        names=frozenset(names),
        memory_allowed=allow_memory,
    )
