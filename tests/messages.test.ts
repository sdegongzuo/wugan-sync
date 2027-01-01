import { expect, test, vi } from "vitest";
import { RemoteError } from "../src/remote/store";

type MockNotice = {
  messages: string[];
  hidden: boolean;
  timeout?: number;
};
const { notices } = vi.hoisted(() => ({ notices: [] as MockNotice[] }));
vi.mock("obsidian", () => {
  class Notice {
    messages: string[] = [];
    hidden = false;
    timeout?: number;
    constructor(message: string, timeout?: number) {
      this.messages.push(message);
      this.timeout = timeout;
      notices.push(this);
    }
    setMessage(message: string) {
      this.messages.push(message);
      return this;
    }
    hide() {
      this.hidden = true;
    }
  }
  return { Notice };
});

import { compactActivityChanges } from "../src/core/activity";
import {
  ActivityLog,
  classifyError,
  connectionError,
  formatClock,
  formatLogTime,
  formatRelative,
  NoticeDeduper,
  ProgressNotice,
} from "../src/ui/messages";

test("classifyError maps silent retry and busy states", () => {
  for (const raw of ["Editor busy", "Local file changed"]) {
    const c = classifyError(new Error(raw));
    expect(c).toMatchObject({
      kind: "silent-retry",
      code: "editor-busy",
      notifyInBackground: false,
    });
  }
  for (const raw of ["Vault busy", "Sync already running", "操作进行中"]) {
    const c = classifyError(new Error(raw));
    expect(c).toMatchObject({
      kind: "busy",
      code: "vault-busy",
      notifyInBackground: false,
    });
  }
  const aborted = classifyError(new DOMException("Aborted", "AbortError"));
  expect(aborted).toMatchObject({
    kind: "silent-retry",
    code: "aborted",
    notifyInBackground: false,
  });
});

test("classifyError maps auth, network and fatal errors", () => {
  for (const status of [401, 403]) {
    expect(classifyError(new RemoteError(status))).toMatchObject({
      kind: "auth",
      code: "remote-auth",
      action: "open-settings",
      notifyInBackground: true,
    });
  }
  for (const raw of ["口令错误或主密钥损坏", "请输入口令", "未加密的仓库"]) {
    expect(classifyError(new Error(raw))).toMatchObject({
      kind: "auth",
      code: "bad-password",
      action: "unlock",
      notifyInBackground: true,
    });
  }
  for (const err of [
    new RemoteError(429),
    new RemoteError(500),
    new RemoteError(502),
    new RemoteError(503),
    new RemoteError(504),
    new Error("Failed to fetch"),
    new Error("network timeout"),
    new Error("ERR_CONNECTION_REFUSED"),
    new Error("Request Failed. IOException Stream closed"),
    new Error("Request Failed. SocketTimeoutException"),
    new Error("Request Failed. UnknownHostException"),
    new Error("java.io.EOFException: Unexpected end of stream"),
    new Error("Broken pipe"),
  ]) {
    const c = classifyError(err);
    expect(c).toMatchObject({
      kind: "offline",
      code: "network",
      notifyInBackground: false,
    });
    expect(c.userMessage).toContain("网络");
  }
  expect(
    classifyError(new Error("Request Failed. 403 Forbidden")).kind
  ).not.toBe("offline");
  expect(classifyError(new Error("仓库标识不一致"))).toMatchObject({
    kind: "fatal",
    code: "vault-mismatch",
    action: "open-settings",
    notifyInBackground: true,
  });
  expect(
    classifyError(new Error("需要一台已有完整数据的设备在线生成快照"))
  ).toMatchObject({ kind: "fatal", code: "missing-snapshot" });
  for (const raw of [
    "Remote commit hash mismatch",
    "Corrupt manifest",
    "Invalid frozen commit",
  ]) {
    expect(classifyError(new Error(raw))).toMatchObject({
      kind: "fatal",
      code: "data-corrupt",
      notifyInBackground: true,
    });
  }
  expect(classifyError(new Error("boom"))).toMatchObject({
    kind: "unknown",
    code: "unknown",
    userMessage: "同步失败：boom",
    notifyInBackground: false,
  });
  expect(classifyError(undefined)).toMatchObject({
    kind: "unknown",
    userMessage: "同步失败：操作失败",
  });
});

test("connectionError gives actionable causes for remote failures", () => {
  expect(
    connectionError(new RemoteError(403, "SecondLevelDomainForbidden"))
  ).toContain("域名");
  expect(
    connectionError(new RemoteError(403, "SecurityTokenExpired"))
  ).toContain("过期");
  expect(connectionError(new RemoteError(409, "FileAlreadyExists"))).toContain(
    "已存在"
  );
  expect(connectionError(new RemoteError(400, "InvalidBucketName"))).toContain(
    "桶名"
  );
  expect(
    connectionError(new RemoteError(403, "AuthorizationHeaderMalformed"))
  ).toContain("区域");
  expect(connectionError(new Error("Invalid storage configuration"))).toContain(
    "服务地址"
  );
  expect(
    connectionError(new RemoteError(403, "SignatureDoesNotMatch"))
  ).toContain("Secret");
  expect(connectionError(new RemoteError(403, "InvalidAccessKeyId"))).toContain(
    "AccessKey ID"
  );
  expect(connectionError(new RemoteError(403, "AccessDenied"))).toContain(
    "权限不足"
  );
  expect(
    connectionError(new RemoteError(403, "RequestTimeTooSkewed"))
  ).toContain("时间");
  expect(connectionError(new RemoteError(404, "NoSuchBucket"))).toContain(
    "存储桶不存在"
  );
  expect(connectionError(new RemoteError(403, "UnknownCode"))).toContain(
    "UnknownCode"
  );
  expect(connectionError(new Error("ERR_CONNECTION_REFUSED"))).toContain(
    "无法连接"
  );
  expect(
    classifyError(new RemoteError(403, "SignatureDoesNotMatch")).userMessage
  ).toContain("Secret");
});

test("NoticeDeduper suppresses repeats within cooldown and resets on success", () => {
  const deduper = new NoticeDeduper(60_000);
  expect(deduper.shouldNotify("network", 1000)).toBe(true);
  expect(deduper.shouldNotify("network", 1000 + 59_999)).toBe(false);
  expect(deduper.shouldNotify("network", 1000 + 60_000)).toBe(true);
  expect(deduper.shouldNotify("remote-auth", 1000 + 60_001)).toBe(true);
  expect(deduper.shouldNotify("network", 1000 + 60_002)).toBe(false);
  deduper.reset();
  expect(deduper.shouldNotify("network", 1000 + 60_003)).toBe(true);
});

test("ActivityLog keeps newest entries within limit", () => {
  const log = new ActivityLog(3);
  for (let i = 1; i <= 5; i++)
    log.add({ atMs: i * 1000, level: "info", summary: `e${i}` });
  const entries = log.list();
  expect(entries.map((e) => e.summary)).toEqual(["e5", "e4", "e3"]);
  expect(entries[0].atMs).toBe(5000);
  log.add({ level: "warn", summary: "later" });
  expect(log.list()[0].summary).toBe("later");
  expect(log.list()).toHaveLength(3);
});

test("ProgressNotice updates in place and hides after timeout", () => {
  vi.useFakeTimers();
  try {
    notices.length = 0;
    const progress = new ProgressNotice("正在同步…");
    expect(notices).toHaveLength(1);
    expect(notices[0].timeout).toBe(0);
    progress.update("正在上传 1/2…");
    expect(notices).toHaveLength(1);
    progress.done("完成");
    expect(notices[0].messages).toEqual(["正在同步…", "正在上传 1/2…", "完成"]);
    vi.advanceTimersByTime(2999);
    expect(notices[0].hidden).toBe(false);
    vi.advanceTimersByTime(1);
    expect(notices[0].hidden).toBe(true);

    const failed = new ProgressNotice("x");
    failed.fail("失败");
    vi.advanceTimersByTime(4999);
    expect(notices[1].hidden).toBe(false);
    vi.advanceTimersByTime(1);
    expect(notices[1].hidden).toBe(true);

    const closed = new ProgressNotice("y");
    closed.close();
    expect(notices[2].hidden).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

test("formatClock and formatRelative", () => {
  const at = new Date(2026, 0, 2, 3, 4, 5).getTime();
  expect(formatClock(at)).toBe("03:04:05");
  expect(formatLogTime(at, new Date(2026, 0, 2, 18, 0, 0).getTime())).toBe(
    "03:04:05"
  );
  expect(formatLogTime(at, new Date(2026, 0, 3, 8, 0, 0).getTime())).toBe(
    "01-02 03:04"
  );
  expect(formatRelative(at, at + 10_000)).toBe("刚刚");
  expect(formatRelative(at, at + 5 * 60_000)).toBe("5 分钟前");
  expect(formatRelative(at, at + 3 * 3600_000)).toBe("3 小时前");
  expect(formatRelative(at, at + 2 * 86400_000)).toBe("2 天前");
});

test("ActivityLog loads persisted history before in-memory entries and compacts changes", () => {
  const log = new ActivityLog(4);
  log.add({ atMs: 400, level: "warn", summary: "early" });
  log.load([
    { atMs: 100, level: "info", summary: "old-1" },
    { atMs: 200, level: "info", summary: "old-2" },
    { atMs: 300, level: "info", summary: "old-3" },
    { atMs: 350, level: "info", summary: "old-4" },
  ]);
  expect(log.snapshot().map((e) => e.summary)).toEqual([
    "old-2",
    "old-3",
    "old-4",
    "early",
  ]);
  expect(log.list().map((e) => e.summary)).toEqual([
    "early",
    "old-4",
    "old-3",
    "old-2",
  ]);
  expect(
    compactActivityChanges([
      { direction: "pull", action: "create", path: "a.md" },
      { direction: "pull", action: "update", path: "a.md" },
      { direction: "pull", action: "update", path: "b.md" },
      { direction: "pull", action: "update", path: "b.md" },
      { direction: "pull", action: "create", path: "c.md" },
      { direction: "pull", action: "delete", path: "c.md" },
      { direction: "push", action: "update", path: "a.md" },
    ])
  ).toEqual([
    { direction: "pull", action: "create", path: "a.md" },
    { direction: "pull", action: "update", path: "b.md" },
    { direction: "pull", action: "delete", path: "c.md" },
    { direction: "push", action: "update", path: "a.md" },
  ]);
});
