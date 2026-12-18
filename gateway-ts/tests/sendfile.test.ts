import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { repoRoot } from "../src/config.js";
import { builtinTools, sendFile } from "../src/tools/builtin.js";

const ctx = {} as any;
const sandbox = resolve(repoRoot, "output", "__sendfile_test");

describe("send_file tool", () => {
  beforeAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
    mkdirSync(sandbox, { recursive: true });
    writeFileSync(resolve(sandbox, "report.txt"), "hello", "utf8");
    writeFileSync(resolve(repoRoot, "output", "__sendfile_loose.txt"), "hello", "utf8");
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
    rmSync(resolve(repoRoot, "output", "__sendfile_loose.txt"), { force: true });
  });

  it("is registered as a builtin tool", () => {
    expect(builtinTools.map((t) => t.name)).toContain("send_file");
  });

  it("returns an absolute files entry for a repo-relative path", async () => {
    const result = (await sendFile.handler(
      { path: "output/__sendfile_test/report.txt" },
      ctx,
    )) as any;
    // Absolute: OneBot resolves relative paths against NapCat's cwd, not ours.
    expect(result.files[0].path).toBe(resolve(sandbox, "report.txt"));
    expect(result.files[0].name).toBe("report.txt");
  });

  it("honours an explicit display name", async () => {
    const result = (await sendFile.handler(
      { path: "output/__sendfile_test/report.txt", name: "报告.txt" },
      ctx,
    )) as any;
    expect(result.files[0].name).toBe("报告.txt");
  });

  it("refuses paths outside the sendable directories", async () => {
    await expect(sendFile.handler({ path: "config/gateway.yaml" }, ctx)).rejects.toThrow(
      /只能发送/,
    );
    await expect(sendFile.handler({ path: "../secrets.txt" }, ctx)).rejects.toThrow(/只能发送/);
  });

  it("reports a missing file instead of claiming success", async () => {
    await expect(
      sendFile.handler({ path: "output/__sendfile_test/nope.txt" }, ctx),
    ).rejects.toThrow(/文件不存在/);
  });

  it("is visible in groups, so a group request sends the file to the group", () => {
    expect(sendFile.group_visibility).toBe("public");
  });

  it("refuses a symlink that escapes the sendable directories", async () => {
    // A lexically-valid path inside output/ that resolves elsewhere must be
    // rejected; `resolve` alone would not catch this.
    const link = resolve(sandbox, "escape.txt");
    rmSync(link, { force: true });
    try {
      symlinkSync(resolve(repoRoot, "config", "gateway.yaml"), link, "file");
    } catch {
      // Windows needs elevated rights for symlinks; skip rather than fail.
      return;
    }
    await expect(
      sendFile.handler({ path: "output/__sendfile_test/escape.txt" }, ctx),
    ).rejects.toThrow(/只能发送/);
  });
});
