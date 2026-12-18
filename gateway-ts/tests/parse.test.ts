import { describe, expect, it } from "vitest";
import { parseEvent, stripLeadingMention } from "../src/onebot/parse.js";

const base = { post_type: "message", self_id: 10001, user_id: 42, message_id: 7 };

describe("parseEvent", () => {
  it("parses a private text message", () => {
    const parsed = parseEvent({ ...base, message_type: "private", message: "你好" });
    expect(parsed?.surface).toBe("private");
    expect(parsed?.sender_id).toBe("42");
    expect(parsed?.group_id).toBeNull();
    expect(parsed?.text).toBe("你好");
  });

  it("detects an at-segment in a group message", () => {
    const parsed = parseEvent({
      ...base,
      message_type: "group",
      group_id: 999,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: " 今天天气" } },
      ],
    });
    expect(parsed?.surface).toBe("group");
    expect(parsed?.mentioned_self).toBe(true);
    expect(parsed?.group_id).toBe("999");
  });

  it("does not treat a mention of another group member as a self-mention", () => {
    const parsed = parseEvent({
      ...base,
      message_type: "group",
      group_id: 999,
      message: [
        { type: "at", data: { qq: "20002" } },
        { type: "text", data: { text: " 你怎么看" } },
      ],
    });
    expect(parsed?.mentioned_self).toBe(false);
  });

  it("detects an at in raw CQ form", () => {
    const parsed = parseEvent({
      ...base,
      message_type: "group",
      group_id: 999,
      raw_message: "[CQ:at,qq=10001] 在吗",
      message: "[CQ:at,qq=10001] 在吗",
    });
    expect(parsed?.mentioned_self).toBe(true);
  });

  it("does not match a CQ at whose QQ only starts with the bot's QQ", () => {
    const parsed = parseEvent({
      ...base,
      message_type: "group",
      group_id: 999,
      raw_message: "[CQ:at,qq=100011] 在吗",
      message: "[CQ:at,qq=100011] 在吗",
    });
    expect(parsed?.mentioned_self).toBe(false);
  });

  it("ignores non-message posts", () => {
    expect(parseEvent({ post_type: "notice", user_id: 1 })).toBeNull();
  });

  it("ignores messages without a sender", () => {
    expect(parseEvent({ post_type: "message", message_type: "private", message: "hi" })).toBeNull();
  });
});

describe("stripLeadingMention", () => {
  it("removes the leading @bot so the model sees clean text", () => {
    expect(stripLeadingMention("@10001 今天天气", "10001")).toBe("今天天气");
  });
  it("leaves text without a mention untouched", () => {
    expect(stripLeadingMention("今天天气", "10001")).toBe("今天天气");
  });
});


describe("image segments", () => {
  it("extracts the image URL instead of replacing it with a placeholder", () => {
    const parsed = parseEvent({
      ...base,
      message_type: "group",
      group_id: 999,
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "image", data: { url: "https://example.com/a.jpg", file: "a.jpg" } },
        { type: "text", data: { text: " 这是什么" } },
      ],
    });
    expect(parsed?.images).toEqual(["https://example.com/a.jpg"]);
    expect(parsed?.text).toContain("[图片]");
    expect(parsed?.text).toContain("这是什么");
  });

  it("supports NapCat's http_url form", () => {
    const parsed = parseEvent({
      ...base,
      message_type: "private",
      message: [{ type: "image", data: { http_url: "https://example.com/b.png" } }],
    });
    expect(parsed?.images).toEqual(["https://example.com/b.png"]);
  });

  it("marks a local-only image when no URL is present", () => {
    const parsed = parseEvent({
      ...base,
      message_type: "private",
      message: [{ type: "image", data: { file: "C:\\imgs\\x.jpg" } }],
    });
    expect(parsed?.images).toEqual([]);
    expect(parsed?.text).toContain("仅本地文件");
  });
});
