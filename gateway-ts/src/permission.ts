import type { GatewayConfig } from "./config.js";
import type { Tier } from "./types.js";

export interface Principal {
  tier: Tier;
  allowed_tools: string[] | null;
  /** Tools switched off globally; applied on top of whatever the tier allows. */
  disabled_tools: string[];
}

/**
 * Combines the global denylist with a person's own, so callers only ever see
 * one list. Kept in one place because three resolvers build principals.
 */
function disabledFor(qq: string, config: GatewayConfig): string[] {
  const global = config.permission.disabled_tools ?? [];
  const personal = qq ? config.permission.user_policy?.[qq]?.disabled_tools ?? [] : [];
  if (!personal.length) return global;
  return [...new Set([...global, ...personal])];
}

/**
 * Resolves who a QQ number is. Role comes from config only; nicknames and group
 * cards are never used because both are user-editable.
 */
export function resolvePrivatePrincipal(qq: string, config: GatewayConfig): Principal {
  const disabled = disabledFor(qq, config);
  if (config.permission.owner_qq.includes(qq)) {
    return { tier: "owner", allowed_tools: null, disabled_tools: disabled };
  }
  if (config.permission.whitelist.includes(qq)) {
    return { tier: "authorized", allowed_tools: null, disabled_tools: disabled };
  }
  return {
    tier: "public",
    allowed_tools: config.permission.base_tools,
    disabled_tools: disabled,
  };
}

/**
 * Resolves capability inside a group. A group upgrades to its configured tier,
 * but the tools list can only narrow what that tier already allows.
 */
export function resolveGroupPrincipal(groupId: string, config: GatewayConfig): Principal {
  return resolveGroupPrincipalFor(groupId, "", config);
}

/**
 * Resolves a sender's capability inside a group.
 *
 * The owner's identity is global, not group-scoped: an owner who speaks in a
 * group must retain owner tools even when that group has no upgraded policy.
 * Non-owners still follow the group policy.
 */
export function resolveGroupPrincipalFor(
  groupId: string,
  requesterQq: string,
  config: GatewayConfig,
): Principal {
  // Personal narrowing follows the sender into groups: someone who cannot use
  // send_file in a DM must not regain it by speaking in a group.
  const disabled = disabledFor(requesterQq, config);
  if (requesterQq && config.permission.owner_qq.includes(requesterQq)) {
    return { tier: "owner", allowed_tools: null, disabled_tools: disabled };
  }
  const policy = config.permission.group_policy[groupId];
  if (!policy) {
    return {
      tier: "public",
      allowed_tools: config.permission.base_tools,
      disabled_tools: disabled,
    };
  }
  const policyTier = policy.tier === "owner" ? "authorized" : policy.tier;
  const base = policyTier === "public" ? config.permission.base_tools : null;
  const narrowed = policy.tools ?? base;
  return { tier: policyTier, allowed_tools: narrowed, disabled_tools: disabled };
}

/**
 * owner and authorized may use everything the tool declares for their tier,
 * minus anything switched off globally. The global switch is the only way to
 * turn off an MCP tool, which the gateway itself cannot enumerate.
 */
export function isToolAllowed(toolName: string, toolTiers: string[], principal: Principal): boolean {
  if (principal.disabled_tools?.includes(toolName)) return false;
  if (!toolTiers.includes(principal.tier)) return false;
  if (principal.allowed_tools === null) return true;
  return principal.allowed_tools.includes(toolName);
}
