import { expect, test } from "vitest";
import {
  DIAGNOSTIC_LOG_LIMIT,
  DiagnosticLog,
  exportDiagnosticSummary,
  parseDiagnosticLog,
  sanitizeDiagnosticEvent,
} from "../src/core/diagnostics";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError } from "../src/remote/store";
import {
  CLOCK_SKEW_WARN_MS,
  captureDateHeader,
  parseHttpDateSkew,
  probeTarget,
} from "../src/sync/connectivity";

test("diagnostic log stays bounded and strips all paths, path hashes, credentials and endpoints", async () => {
  const secretPath = "私密日记/客户名单.md";
  const secretHash = "a".repeat(64);
  const secretEndpoint = "https://oss-cn-hangzhou.aliyuncs.com/my-bucket/vault";
  const secretKey = "AKIASECRETKEY123456";

  const dirty = {
    atMs: 1_700_000_000_123.9,
    kind: "sync-fail",
    provider: "oss",
    platform: "desktop",
    errorCode: "network",
    httpStatus: 503,
    path: secretPath,
    paths: [secretPath],
    pathHash: secretHash,
    detail: `failed PUT ${secretEndpoint} with ${secretKey}`,
    endpoint: secretEndpoint,
    accessKeyId: secretKey,
    deviceId: "dev-123",
    vaultId: "vault-456",
  };

  const clean = sanitizeDiagnosticEvent(dirty);
  expect(clean).toEqual({
    atMs: 1_700_000_000_123,
    kind: "sync-fail",
    provider: "oss",
    platform: "desktop",
    errorCode: "network",
    httpStatus: 503,
  });

  // Drop error codes that look like URLs/http strings
  expect(
    sanitizeDiagnosticEvent({
      atMs: 1000,
      kind: "sync-fail",
      errorCode: "http-err",
    })?.errorCode
  ).toBeUndefined();

  const log = new DiagnosticLog();
  for (let i = 0; i < DIAGNOSTIC_LOG_LIMIT + 35; i++) {
    log.add({
      atMs: i,
      kind: i % 5 === 0 ? "sync-fail" : "sync-ok",
      provider: "s3",
      platform: "desktop",
      pushed: 1,
      pulled: 0,
      errorCode: i % 5 === 0 ? "network" : undefined,
    });
  }
  expect(log.snapshot()).toHaveLength(DIAGNOSTIC_LOG_LIMIT);
  expect(log.snapshot()[0]?.atMs).toBe(35);

  const state = await StateStore.open(`diag-${crypto.randomUUID()}`);
  try {
    await state.setDiagnosticLog([
      ...(log.snapshot() as unknown as Parameters<
        StateStore["setDiagnosticLog"]
      >[0]),
    ]);
    const loaded = await state.getDiagnosticLog();
    expect(loaded).toHaveLength(DIAGNOSTIC_LOG_LIMIT);
    expect(loaded[0]?.atMs).toBe(35);
    expect(loaded[loaded.length - 1]?.atMs).toBe(DIAGNOSTIC_LOG_LIMIT + 34);

    // Ensure no extra IndexedDB object store was added (must stay strictly 5 tables)
    const db = (state as unknown as { db: IDBDatabase }).db;
    expect(Array.from(db.objectStoreNames).sort()).toEqual([
      "files",
      "meta",
      "outbox",
      "pending",
      "textBaseCache",
    ]);

    const exported = exportDiagnosticSummary(
      parseDiagnosticLog([...loaded, dirty]),
      {
        platform: "desktop",
        provider: "oss",
        nowMs: 1_700_000_005_000,
      }
    );
    const json = JSON.stringify(exported);
    expect(exported.schema).toBe("wugan-diag-v1");
    expect(exported.counts.total).toBe(DIAGNOSTIC_LOG_LIMIT);
    expect(json).not.toContain(secretPath);
    expect(json).not.toContain(secretHash);
    expect(json).not.toContain(secretEndpoint);
    expect(json).not.toContain(secretKey);
    expect(json).not.toContain("dev-123");
    expect(json).not.toContain("vault-456");
  } finally {
    state.close();
  }
});

test("probeTarget checks clock skew, capabilities and versioning strictly read-only", async () => {
  const remote = new FakeRemoteStore();
  const nowMs = Date.parse("2026-06-01T12:00:00Z");
  const skewHeader = captureDateHeader({
    DATE: "Mon, 01 Jun 2026 12:08:00 GMT",
  });
  expect(skewHeader).toBe("Mon, 01 Jun 2026 12:08:00 GMT");
  expect(parseHttpDateSkew(skewHeader, nowMs)).toBe(8 * 60_000);
  expect(parseHttpDateSkew("not-a-date", nowMs)).toBeUndefined();

  let writeCalls = 0;
  remote.before = (call) => {
    if (call.method === "put" || call.method === "delete") writeCalls++;
  };

  const emptyReport = await probeTarget(remote, {
    nowMs,
    serverDateMs: nowMs + CLOCK_SKEW_WARN_MS + 60_000,
  });
  expect(emptyReport.target).toBe("empty");
  expect(emptyReport.clockSkewWarning).toBe(true);
  expect(emptyReport.capabilities).toMatchObject({
    list: "ok",
    head: "not-needed",
    putIfMatch: true,
    appendObject: false,
  });
  expect(emptyReport.warnings.length).toBeGreaterThan(0);
  expect(writeCalls).toBe(0);

  // Within tolerance: no clock skew warning
  remote.calls.length = 0;
  const okReport = await probeTarget(remote, {
    nowMs,
    serverDateMs: nowMs + 10_000,
  });
  expect(okReport.clockSkewWarning).toBe(false);
  expect(okReport.warnings).toEqual([]);
  expect(remote.calls.map((c) => c.method)).toEqual(["list"]);

  // Indirect hit reports head: "ok" and still performs zero writes/deletes
  await remote.put("wugan/other", new ArrayBuffer(1), "text/plain");
  await remote.put("wugan/vault.json", new ArrayBuffer(1), "application/json");
  remote.calls.length = 0;
  const existing = await probeTarget(remote, { nowMs });
  expect(existing.target).toBe("existing");
  expect(existing.capabilities.head).toBe("ok");
  expect(
    remote.calls.every((c) => c.method === "list" || c.method === "head")
  ).toBe(true);

  // Permission error on head propagates without silent fallback
  remote.before = (call) => {
    if (call.method === "head") throw new RemoteError(403, "AccessDenied");
  };
  await expect(probeTarget(remote, { nowMs })).rejects.toMatchObject({
    status: 403,
  });
});
