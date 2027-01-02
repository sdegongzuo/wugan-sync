import { expect, test } from "vitest";
import {
  DIAGNOSTIC_LOG_LIMIT,
  DiagnosticLog,
  exportDiagnosticSummary,
  findDiagnosticLeaks,
  formatDiagnosticText,
  parseDiagnosticLog,
  sanitizeAppVersion,
  sanitizeDiagnosticEvent,
} from "../src/core/diagnostics";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { S3Store } from "../src/remote/s3-store";
import { RemoteError } from "../src/remote/store";
import { WebDavStore } from "../src/remote/webdav-store";
import {
  CLOCK_SKEW_WARN_MS,
  captureDateHeader,
  diagnoseTarget,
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
    stage: "push",
    provider: "oss",
    platform: "desktop",
    vaultMode: "v2",
    errorCode: "network",
    httpStatus: 503,
    capabilities: {
      list: "ok",
      head: "denied",
      putIfMatch: false,
      appendObject: true,
      versioning: "denied",
      extraSecret: secretKey,
    },
    path: secretPath,
    paths: [secretPath],
    pathHash: secretHash,
    detail: `failed PUT ${secretEndpoint} with ${secretKey}`,
    endpoint: secretEndpoint,
    accessKeyId: secretKey,
    deviceId: "dev-123",
    vaultId: "vault-456",
    __proto__: { polluted: true },
  };

  const clean = sanitizeDiagnosticEvent(dirty);
  expect(clean).toEqual({
    atMs: 1_700_000_000_123,
    kind: "sync-fail",
    stage: "push",
    provider: "oss",
    platform: "desktop",
    vaultMode: "v2",
    errorCode: "network",
    httpStatus: 503,
    capabilities: {
      list: "ok",
      head: "denied",
      putIfMatch: false,
      appendObject: true,
      versioning: "denied",
    },
  });
  expect(
    (clean as unknown as Record<string, unknown>).polluted
  ).toBeUndefined();

  // Drop error codes that look like URLs/http strings or contain control chars
  expect(
    sanitizeDiagnosticEvent({
      atMs: 1000,
      kind: "sync-fail",
      errorCode: "http-err",
    })?.errorCode
  ).toBeUndefined();
  expect(
    sanitizeDiagnosticEvent({
      atMs: 1000,
      kind: "sync-fail",
      errorCode: "bad\ncode",
    })?.errorCode
  ).toBeUndefined();
  expect(sanitizeAppVersion("0.4.0")).toBe("0.4.0");
  expect(sanitizeAppVersion("https://evil.example/v1")).toBeUndefined();
  expect(sanitizeAppVersion("../secret")).toBeUndefined();

  const log = new DiagnosticLog();
  for (let i = 0; i < DIAGNOSTIC_LOG_LIMIT + 35; i++) {
    log.add({
      atMs: i,
      kind: i % 5 === 0 ? "sync-fail" : "sync-ok",
      stage: "sync",
      provider: "s3",
      platform: "desktop",
      durationMs: 100,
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

    // Ensure the expected IndexedDB object stores exist (5 core + on-demand blame table)
    const db = (state as unknown as { db: IDBDatabase }).db;
    expect(Array.from(db.objectStoreNames).sort()).toEqual([
      "blame",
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
        appVersion: "0.4.0",
        vaultMode: "v2",
        nowMs: 1_700_000_005_000,
      }
    );
    const json = JSON.stringify(exported);
    const plain = formatDiagnosticText(exported);
    expect(exported.schema).toBe("wugan-diag-v1");
    expect(exported.appVersion).toBe("0.4.0");
    expect(exported.vaultMode).toBe("v2");
    expect(exported.counts.total).toBe(DIAGNOSTIC_LOG_LIMIT);
    expect(exported.summary.consecutiveFailures).toBe(1);
    expect(exported.summary.avgDurationMs).toBe(100);
    expect(exported.summary.latestErrorCode).toBe("network");
    expect(exported.summary.latestErrorStatus).toBe(503);
    expect(exported.summary.latestCapabilities).toBeUndefined();
    expect(findDiagnosticLeaks(json)).toEqual([]);
    expect(findDiagnosticLeaks(plain)).toEqual([]);
    expect(json).not.toContain(secretPath);
    expect(json).not.toContain(secretHash);
    expect(json).not.toContain(secretEndpoint);
    expect(json).not.toContain(secretKey);
    expect(json).not.toContain("dev-123");
    expect(json).not.toContain("vault-456");
    expect(plain).toContain("wugan-diag-v1");
    expect(plain).toContain("0.4.0");
    expect(plain).toContain("v2");
    expect(plain).toContain("错误码分布");
  } finally {
    state.close();
  }

  // Leak detector catches common accidental secrets
  expect(findDiagnosticLeaks(secretEndpoint)).toContain("url");
  expect(findDiagnosticLeaks(secretHash)).toContain("sha256-hex");
  expect(findDiagnosticLeaks(secretKey)).toContain("access-key");
  expect(findDiagnosticLeaks("Bearer eyJhbGciOiJIUzI1NiJ9.abc")).toContain(
    "auth-header"
  );
  expect(findDiagnosticLeaks("C:\\Users\\alice\\note.md")).toContain(
    "windows-path"
  );
  expect(findDiagnosticLeaks('{"vaultId":"v-123"}')).toContain("sensitive-key");

  // latestProbeStatus tracks probe pass/fail cleanly
  const withProbeFail = exportDiagnosticSummary(
    [
      {
        atMs: 200,
        kind: "probe",
        stage: "probe",
        errorCode: "remote-auth",
        httpStatus: 403,
      },
    ],
    { platform: "mobile", provider: "oss", nowMs: 300 }
  );
  expect(withProbeFail.summary.latestProbeStatus).toBe("error");
  const probeFailText = formatDiagnosticText(withProbeFail);
  expect(probeFailText).toContain("结果=异常");
  expect(probeFailText).toContain("最近错误: remote-auth (HTTP 403)");
  expect(
    exportDiagnosticSummary(
      [{ atMs: 250, kind: "probe", stage: "probe", remoteState: "existing" }],
      { platform: "mobile", provider: "oss", nowMs: 300 }
    ).summary.latestProbeStatus
  ).toBe("ok");
});

test("parseDiagnosticLog resists malformed, non-array and corrupted inputs", () => {
  expect(parseDiagnosticLog(null)).toEqual([]);
  expect(parseDiagnosticLog("corrupt")).toEqual([]);
  expect(
    parseDiagnosticLog([
      null,
      42,
      {},
      { atMs: Number.NaN, kind: "sync-ok" },
      { atMs: 100, kind: "bad-kind" },
      {
        atMs: 100,
        kind: "sync-ok",
        httpStatus: 999,
        pushed: -1,
        durationMs: 1.5,
      },
    ])
  ).toEqual([{ atMs: 100, kind: "sync-ok" }]);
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
    versioning: "not-applicable",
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

test("diagnoseTarget captures partial capabilities, error Date clock skew and OSS versioning 403 read-only", async () => {
  const nowMs = Date.parse("2026-06-01T12:00:00Z");
  const skewedDate = new Date(nowMs + 15 * 60_000).toUTCString();
  const remote = new FakeRemoteStore();
  let writeOrDeleteCalls = 0;
  remote.before = (call) => {
    if (
      call.method === "put" ||
      call.method === "delete" ||
      call.method === "appendObject"
    )
      writeOrDeleteCalls++;
  };

  // 1. list 403 RequestTimeTooSkewed with Date header still diagnoses clock skew!
  remote.before = (call) => {
    if (call.method === "list")
      throw new RemoteError(403, "RequestTimeTooSkewed", { date: skewedDate });
  };
  const skewReport = await diagnoseTarget(remote, { nowMs });
  expect(skewReport.status).toBe("error");
  expect(skewReport.errorCode).toBe("clock-skew");
  expect(skewReport.httpStatus).toBe(403);
  expect(skewReport.capabilities.list).toBe("denied");
  expect(skewReport.clockSkewWarning).toBe(true);
  expect(skewReport.clockSkewMs).toBe(15 * 60_000);
  expect(skewReport.advice.some((a) => a.includes("系统时间"))).toBe(true);
  expect(skewReport.advice.some((a) => a.includes("ListBucket"))).toBe(true);

  // 2. list ok, head 403 preserves partial capability list="ok" + head="denied"
  remote.before = undefined;
  await remote.put("wugan/unrelated-object", new ArrayBuffer(1), "text/plain");
  remote.before = (call) => {
    if (call.method === "head") throw new RemoteError(403, "AccessDenied");
  };
  const headDenied = await diagnoseTarget(remote, { nowMs });
  expect(headDenied.status).toBe("error");
  expect(headDenied.capabilities.list).toBe("ok");
  expect(headDenied.capabilities.head).toBe("denied");
  expect(headDenied.advice.some((a) => a.includes("HeadObject"))).toBe(true);

  // 3. OSS probeBucketVersioning 403 reports versioning="denied" with RAM advice
  const ossStore = new S3Store(
    {
      provider: "oss",
      endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
      region: "cn-hangzhou",
      bucket: "demo",
      root: "",
      accessKeyId: "ak",
      secretAccessKey: "sk",
    },
    async (req) => {
      if (req.url.includes("versioning")) {
        return {
          status: 403,
          headers: { date: new Date(nowMs).toUTCString() },
          arrayBuffer: new TextEncoder().encode(
            "<Error><Code>AccessDenied</Code></Error>"
          ).buffer,
        };
      }
      return {
        status: 200,
        headers: { date: new Date(nowMs).toUTCString() },
        arrayBuffer: new TextEncoder().encode(
          "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"
        ).buffer,
      };
    }
  );
  const ossReport = await diagnoseTarget(ossStore, { nowMs });
  expect(ossReport.status).toBe("ok");
  expect(ossReport.target).toBe("empty");
  expect(ossReport.versioning).toBe("unknown");
  expect(ossReport.capabilities.versioning).toBe("denied");
  expect(ossReport.capabilities.appendObject).toBe(true);
  expect(ossReport.capabilities.putIfMatch).toBe(false);
  expect(
    ossReport.advice.some((a) => a.includes("oss:GetBucketVersioning"))
  ).toBe(true);

  // 4. WebDAV forwards Date header on 403 errors so clock skew still works
  const davStore = new WebDavStore(
    {
      endpoint: "https://dav.example/files/",
      root: "vault",
      accessKeyId: "user",
      secretAccessKey: "pw",
    },
    async () => ({
      status: 403,
      headers: { date: skewedDate },
      arrayBuffer: new ArrayBuffer(0),
    })
  );
  const davReport = await diagnoseTarget(davStore, { nowMs });
  expect(davReport.status).toBe("error");
  expect(davReport.httpStatus).toBe(403);
  expect(davReport.clockSkewWarning).toBe(true);
  expect(davReport.clockSkewMs).toBe(15 * 60_000);

  // 5. OSS versioning RequestTimeTooSkewed suggests time calibration
  const ossSkewStore = new S3Store(
    {
      provider: "oss",
      endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
      region: "cn-hangzhou",
      bucket: "demo",
      root: "",
      accessKeyId: "ak",
      secretAccessKey: "sk",
    },
    async (req) => {
      if (req.url.includes("versioning")) {
        return {
          status: 403,
          headers: { date: skewedDate },
          arrayBuffer: new TextEncoder().encode(
            "<Error><Code>RequestTimeTooSkewed</Code></Error>"
          ).buffer,
        };
      }
      return {
        status: 200,
        headers: { date: skewedDate },
        arrayBuffer: new TextEncoder().encode(
          "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"
        ).buffer,
      };
    }
  );
  const ossSkewReport = await diagnoseTarget(ossSkewStore, { nowMs });
  expect(ossSkewReport.versioningFailure).toBe("clock-skew");
  expect(ossSkewReport.capabilities.versioning).toBe("error");
  expect(ossSkewReport.advice.some((a) => a.includes("系统时间"))).toBe(true);
  expect(writeOrDeleteCalls).toBe(0);
});
