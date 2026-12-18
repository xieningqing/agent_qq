import { describe, expect, it } from "vitest";
import { classifyActionResponse, classifyTransportError } from "../src/delivery.js";

describe("delivery classification", () => {
  it("separates confirmed, rejected and unknown outcomes", () => {
    expect(classifyActionResponse("send_group_msg", "group:1", { status: "ok", retcode: 0, data: { message_id: 5 } }))
      .toMatchObject({ status: "confirmed", message_id: "5" });
    expect(classifyActionResponse("send_group_msg", "group:1", { status: "failed", retcode: 100 }))
      .toMatchObject({ status: "rejected" });
    expect(classifyTransportError("send_group_msg", "group:1", new Error("onebot action timeout")).status).toBe("unknown");
  });
});
