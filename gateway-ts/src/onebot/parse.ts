import type { OneBotEvent, OneBotMessageSegment } from "./types.js";

export interface ParsedInbound {
  surface: "private" | "group";
  sender_id: string;
  sender_name: string;
  group_id: string | null;
  message_id: string;
  text: string;
  images: string[];
  files: Array<{ name: string; url: string; file: string }>;
  mentioned_self: boolean;
  /** Set when this message quotes another one, used as a trigger on mobile. */
  reply_to_message_id: string | null;
  self_id: string;
}

interface SegmentRender {
  text: string;
  mentionedSelf: boolean;
  images: string[];
  files: Array<{ name: string; url: string; file: string }>;
  replyTo: string | null;
}

/**
 * Renders OneBot segments to plain text plus image URLs.
 *
 * The image URL matters: without it the model only sees "[图片]" and can do
 * nothing with the message. NapCat exposes either url, http url, or a local
 * file path depending on the message source.
 */
export function segmentsToText(
  message: string | OneBotMessageSegment[] | undefined,
  selfId = "",
): SegmentRender {
  if (typeof message === "string") {
    return {
      text: message,
      mentionedSelf: hasSelfMention(message, selfId),
      images: [],
      files: [],
      replyTo: null,
    };
  }
  if (!Array.isArray(message)) {
    return { text: "", mentionedSelf: false, images: [], files: [], replyTo: null };
  }
  let mentioned = false;
  let replyTo: string | null = null;
  const parts: string[] = [];
  const images: string[] = [];
  const files: Array<{ name: string; url: string; file: string }> = [];
  for (const seg of message) {
    if (!seg || typeof seg !== "object") continue;
    const data = (seg.data ?? {}) as Record<string, unknown>;
    if (seg.type === "text") {
      parts.push(String(data.text ?? ""));
    } else if (seg.type === "at") {
      // An @ segment can target anyone in the group. Only @ing the bot itself
      // is a trigger; otherwise normal group chatter would wake the agent.
      if (selfId && String(data.qq ?? "") === selfId) mentioned = true;
      parts.push(`@${String(data.qq ?? "")} `);
    } else if (seg.type === "image") {
      // NapCat puts a remote URL in url/http_url and a local path in file.
      // Keep the URL when present; the text placeholder keeps the prompt readable.
      const url = String(data.url ?? data.http_url ?? "").trim();
      if (url) images.push(url);
      parts.push(url ? "[图片]" : "[图片:仅本地文件]");
    } else if (seg.type === "reply") {
      // Quoting is the only reliable trigger on mobile: the @ entry point
      // replaces the attachment button, so a user cannot @ and attach at once.
      const id = String(data.id ?? "").trim();
      if (id) replyTo = id;
    } else if (seg.type === "face") {
      parts.push("[表情]");
    } else if (seg.type === "file") {
      const name = String(data.name ?? data.file_name ?? "未命名");
      const url = String(data.url ?? data.http_url ?? "").trim();
      const file = String(data.file ?? data.file_id ?? "").trim();
      if (url || file) files.push({ name, url, file });
      parts.push(`[文件:${name}]`);
    }
  }
  return { text: parts.join("").trim(), mentionedSelf: mentioned, images, files, replyTo };
}

export function parseEvent(event: OneBotEvent): ParsedInbound | null {
  if (event.post_type !== "message") return null;
  const surface = event.message_type;
  if (surface !== "private" && surface !== "group") return null;
  const senderId = String(event.user_id ?? "");
  if (!senderId) return null;
  const selfId = String(event.self_id ?? "");
  const { text, mentionedSelf, images, files, replyTo } = segmentsToText(event.message, selfId);
  const atInRaw = hasSelfMention(event.raw_message ?? "", selfId);
  return {
    surface,
    sender_id: senderId,
    sender_name: String(event.sender?.card || event.sender?.nickname || senderId),
    group_id: surface === "group" ? String(event.group_id ?? "") || null : null,
    message_id: String(event.message_id ?? ""),
    text,
    images,
    files,
    mentioned_self: mentionedSelf || atInRaw,
    reply_to_message_id: replyTo,
    self_id: selfId,
  };
}

/** Matches an exact CQ @ target, so qq=10001 does not match qq=100011. */
function hasSelfMention(raw: string, selfId: string): boolean {
  if (!selfId || !raw) return false;
  const escaped = selfId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\[CQ:at,qq=${escaped}(?=[,\\]])`).test(raw);
}

/** Strips the leading @bot so the model does not see protocol noise. */
export function stripLeadingMention(text: string, selfId: string): string {
  return text.replace(new RegExp(`^@${selfId}\\s*`), "").trim();
}
