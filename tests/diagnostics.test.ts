import { expect, test } from "vitest";
import { createScopePolicy } from "../src/core/scope";
import { composeDiagnostics } from "../src/ui/diagnostics";

test("diagnostics list hidden ignored/oversized paths and flag untrusted scans without fake actions", () => {
  const policy = createScopePolicy({
    ignorePrefixes: ["private"],
    maxFileSizeMb: 1,
  });
  const files = new Map([
    [".env", 100],
    ["private/secret.md", 200],
    ["big.bin", 2 * 1024 * 1024],
  ]);
  const rows = composeDiagnostics({
    files,
    pendingPush: [],
    waitUpload: [],
    waitCommit: [],
    waitLocal: [],
    skippedPaths: [],
    isolations: {},
    ignoredByDisk: (p) => policy.ignored(p),
    policy,
    trackedSize: () => undefined,
    hiddenTrusted: true,
  });
  const byPath = new Map(rows.map((r) => [r.path, r]));
  expect(byPath.get("private/secret.md")).toMatchObject({
    local: true,
    allow: true,
  });
  expect(byPath.get("big.bin")?.reason).toContain("超过大小上限");
  expect(byPath.get("big.bin")?.allow).toBe(false);
  expect(rows.some((r) => r.path === "隐藏文件扫描状态")).toBe(false);

  const untrusted = composeDiagnostics({
    files,
    pendingPush: [],
    waitUpload: [],
    waitCommit: [],
    waitLocal: [],
    skippedPaths: [],
    isolations: {},
    ignoredByDisk: (p) => policy.ignored(p),
    policy,
    trackedSize: () => undefined,
    hiddenTrusted: false,
  });
  expect(untrusted[0]).toMatchObject({
    path: "隐藏文件扫描状态",
    allow: false,
    local: false,
  });
  expect(untrusted[0].reason).toContain("扫描未完成");
});
