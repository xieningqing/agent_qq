/**
 * Deterministic QQ command routing. Commands execute before the LLM; their
 * handlers return text and never invoke the model unless explicitly marked.
 */
export interface CommandResult {
  text: string;
  handled: boolean;
  system?: boolean;
}

export type CommandHandler = (args: {
  sessionKey: string;
  surface: "private" | "group";
  userId: string;
  groupId: string | null;
  tier: string;
  rawArgs: string;
  fullText: string;
}) => Promise<string | null> | string | null;

export interface CommandDef {
  name: string;
  aliases: string[];
  description: string;
  tiers?: string[];
  handler: CommandHandler;
}

export function parseCommand(text: string): { name: string; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return { name: match[1].toLowerCase(), args: (match[2] || "").trim() };
}

export class CommandRegistry {
  private readonly commands = new Map<string, CommandDef>();

  register(def: CommandDef): void {
    const key = def.name.toLowerCase();
    this.commands.set(key, def);
    for (const alias of def.aliases) this.commands.set(alias.toLowerCase(), def);
  }

  resolve(name: string): CommandDef | undefined {
    return this.commands.get(name.toLowerCase());
  }

  listForTier(tier: string, surface?: "private" | "group"): Array<{ name: string; description: string }> {
    const seen = new Set<CommandDef>();
    const out: Array<{ name: string; description: string }> = [];
    for (const def of this.commands.values()) {
      if (seen.has(def)) continue;
      seen.add(def);
      if (def.tiers && !def.tiers.includes(tier)) continue;
      out.push({ name: def.name, description: def.description });
    }
    return out;
  }
}
