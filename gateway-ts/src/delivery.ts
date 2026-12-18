import type { DeliveryResult } from "./types.js";

/**
 * Normalises the two transport shapes (direct OneBot and NoneBot bridge) into
 * one delivery result. An explicit `failed`/negative retcode is rejected, a
 * timeout or thrown transport error is unknown, and a success with no id is
 * still confirmed (the send completed but the protocol omitted the id).
 */
export function classifyActionResponse(action: string, target: string, res: any): DeliveryResult {
  if (!res || typeof res !== "object") {
    return { status: "confirmed", action, target };
  }
  const retcode = Number(res.retcode);
  const failed = res.status === "failed" || (Number.isFinite(retcode) && retcode < 0);
  if (failed) {
    return {
      status: "rejected",
      action,
      target,
      error: String(res.wording || res.message || res.error || "protocol rejected the message"),
    };
  }
  const data = res.data ?? {};
  const nested = data?.data ?? {};
  const id = data.message_id ?? nested.message_id;
  return {
    status: "confirmed",
    action,
    target,
    message_id: id === undefined || id === null ? null : String(id),
  };
}

export function classifyTransportError(action: string, target: string, err: unknown): DeliveryResult {
  const message = err instanceof Error ? err.message : String(err);
  const timeout = /timeout|aborted|timed out/i.test(message);
  return {
    status: timeout ? "unknown" : /not connected|closed|refused/i.test(message) ? "rejected" : "unknown",
    action,
    target,
    error: message,
  };
}

export function isDelivered(result: DeliveryResult): boolean {
  return result.status === "confirmed";
}
