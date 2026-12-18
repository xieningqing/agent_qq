import { WebSocket, WebSocketServer } from "ws";
import { log } from "../logger.js";
import { classifyActionResponse, classifyTransportError } from "../delivery.js";
import type { DeliveryResult } from "../types.js";
import type { OneBotActionResponse, OneBotEvent } from "./types.js";

type EventHandler = (event: OneBotEvent) => void;

/** NapCat reports the sent message id either flat or nested. */
function extractMessageId(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  const direct = record.message_id;
  if (direct !== undefined && direct !== null && String(direct)) return String(direct);
  const nested = record.data;
  if (nested && typeof nested === "object") {
    const inner = (nested as Record<string, unknown>).message_id;
    if (inner !== undefined && inner !== null && String(inner)) return String(inner);
  }
  return null;
}

/** Text becomes an array message only when an image is attached. */
export function buildTextMessage(
  text: string,
  atUserId?: string,
  imageUrl?: string,
): string | Array<{ type: string; data: Record<string, unknown> }> {
  const parts: Array<{ type: string; data: Record<string, unknown> }> = [];
  if (imageUrl) {
    parts.push({ type: "image", data: { url: imageUrl } });
  }
  if (atUserId) {
    parts.push({ type: "at", data: { qq: atUserId } });
  }
  if (text) {
    // QQ renders an at segment glued to the following text segment
    // ("@name回复"), so keep a leading space when the reply does not have one.
    const body = atUserId && !/^\s/.test(text) ? " " + text : text;
    parts.push({ type: "text", data: { text: body } });
  }
  return imageUrl || atUserId ? parts : text;
}

/**
 * OneBot 11 client over forward WebSocket, which is the mode NapCat pushes
 * events to. Requests correlate by echo id.
 */
export class OneBotClient {
  private wss: WebSocketServer | null = null;
  private sockets = new Set<WebSocket>();
  private handlers: EventHandler[] = [];
  private pending = new Map<string, (res: OneBotActionResponse) => void>();
  private echoSeq = 0;
  private lastDelivery: DeliveryResult | null = null;

  constructor(
    private readonly port: number,
    private readonly path: string,
    private readonly accessToken: string,
  ) {}

  onEvent(handler: EventHandler): void {
    this.handlers.push(handler);
  }

  get connected(): boolean {
    return [...this.sockets].some((s) => s.readyState === WebSocket.OPEN);
  }

  lastResult(): DeliveryResult | null {
    return this.lastDelivery;
  }

  start(): void {
    this.wss = new WebSocketServer({ port: this.port, path: this.path });
    this.wss.on("connection", (socket, req) => {
      if (this.accessToken) {
        const header = String(req.headers["authorization"] ?? "");
        const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
        const query = new URL(req.url ?? "/", "http://localhost").searchParams.get("access_token") ?? "";
        if (bearer !== this.accessToken && query !== this.accessToken) {
          log.warn("onebot connection rejected: bad token");
          socket.close(1008, "unauthorized");
          return;
        }
      }
      log.info("onebot connected", { sockets: this.sockets.size + 1 });
      this.sockets.add(socket);
      socket.on("message", (raw) => this.handleMessage(raw.toString()));
      socket.on("close", () => {
        this.sockets.delete(socket);
        log.info("onebot disconnected", { remaining: this.sockets.size });
      });
      socket.on("error", (err) => log.error("onebot socket error", { error: String(err) }));
    });
    this.wss.on("error", (err) => log.error("onebot server error", { error: String(err) }));
    log.info("onebot ws listening", { port: this.port, path: this.path });
  }

  private handleMessage(raw: string): void {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(raw);
    } catch {
      log.warn("onebot non-json payload ignored");
      return;
    }
    if (typeof data.echo === "string" && this.pending.has(data.echo)) {
      const resolve = this.pending.get(data.echo);
      this.pending.delete(data.echo);
      resolve?.(data as unknown as OneBotActionResponse);
      return;
    }
    for (const handler of this.handlers) {
      try {
        handler(data as unknown as OneBotEvent);
      } catch (err) {
        log.error("event handler threw", { error: String(err) });
      }
    }
  }

  async call(action: string, params: Record<string, unknown>, timeoutMs = 10000): Promise<OneBotActionResponse> {
    const socket = [...this.sockets].find((s) => s.readyState === WebSocket.OPEN);
    if (!socket) throw new Error("onebot not connected");
    const echo = `echo-${++this.echoSeq}`;
    const payload = JSON.stringify({ action, params, echo });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        reject(new Error(`onebot action timeout: ${action}`));
      }, timeoutMs);
      this.pending.set(echo, (res) => {
        clearTimeout(timer);
        resolve(res);
      });
      socket.send(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(echo);
          reject(err);
        }
      });
    });
  }

  /** Asks the protocol side who is logged in. Throws when not connected. */
  async loginInfo(): Promise<{ user_id: string; nickname: string } | null> {
    const res = await this.call("get_login_info", {});
    if (res.status === "failed" || !res.data) return null;
    const data = res.data as Record<string, unknown>;
    const userId = data.user_id;
    if (userId === undefined || userId === null) return null;
    return { user_id: String(userId), nickname: String(data.nickname ?? "") };
  }

  /** Returns the sent message id, which is what a later reply will quote. */
  async sendPrivate(userId: string, text: string, imageUrl?: string): Promise<string | null> {
    const message = buildTextMessage(text, undefined, imageUrl);
    const result = await this.track("send_private_msg", `dm:${userId}`, async () => {
      const res = await this.call("send_private_msg", { user_id: Number(userId), message });
      return classifyActionResponse("send_private_msg", `dm:${userId}`, res);
    });
    if (result.status !== "confirmed") {
      log.warn("send_private_msg failed", { user: userId, status: result.status, error: result.error });
      return null;
    }
    return result.message_id ?? null;
  }

  async sendPrivateFile(
    userId: string,
    file: string,
    name?: string,
  ): Promise<boolean> {
    const params: Record<string, unknown> = {
      user_id: Number(userId),
      file,
    };
    if (name) params.name = name;
    const result = await this.track("upload_private_file", `dm:${userId}`, async () => {
      const res = await this.call("upload_private_file", params);
      return classifyActionResponse("upload_private_file", `dm:${userId}`, res);
    });
    if (result.status !== "confirmed") {
      log.warn("upload_private_file failed", { user: userId, status: result.status, error: result.error, file });
      return false;
    }
    return true;
  }

  async sendGroup(
    groupId: string,
    text: string,
    atUserId?: string,
    imageUrl?: string,
  ): Promise<string | null> {
    const message = buildTextMessage(text, atUserId, imageUrl);
    const result = await this.track("send_group_msg", `group:${groupId}`, async () => {
      const res = await this.call("send_group_msg", { group_id: Number(groupId), message });
      return classifyActionResponse("send_group_msg", `group:${groupId}`, res);
    });
    if (result.status !== "confirmed") {
      log.warn("send_group_msg failed", { group: groupId, status: result.status, error: result.error });
      return null;
    }
    return result.message_id ?? null;
  }

  async sendGroupFile(
    groupId: string,
    file: string,
    name?: string,
    folder = "",
  ): Promise<boolean> {
    const params: Record<string, unknown> = {
      group_id: Number(groupId),
      file,
      folder,
    };
    if (name) params.name = name;
    const result = await this.track("upload_group_file", `group:${groupId}`, async () => {
      const res = await this.call("upload_group_file", params);
      return classifyActionResponse("upload_group_file", `group:${groupId}`, res);
    });
    if (result.status !== "confirmed") {
      log.warn("upload_group_file failed", { group: groupId, status: result.status, error: result.error, file });
      return false;
    }
    return true;
  }

  private async track(action: string, target: string, run: () => Promise<DeliveryResult>): Promise<DeliveryResult> {
    try {
      const result = await run();
      this.lastDelivery = result;
      return result;
    } catch (err) {
      const result = classifyTransportError(action, target, err);
      this.lastDelivery = result;
      return result;
    }
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.close(1001, "shutdown");
    this.sockets.clear();
    await new Promise<void>((resolve) => {
      if (!this.wss) return resolve();
      this.wss.close(() => resolve());
    });
    this.wss = null;
  }
}
