import { Notice } from "obsidian";

export type ErrorKind =
  "silent-retry" | "offline" | "busy" | "auth" | "fatal" | "unknown";

export interface ClassifiedError {
  kind: ErrorKind;
  code: string;
  userMessage: string;
  action?: "open-settings" | "unlock" | "retry";
  notifyInBackground: boolean;
}

export function message(err: unknown) {
  return err instanceof Error ? err.message : "操作失败";
}

function statusOf(err: unknown) {
  const value = (err as { status?: unknown } | null)?.status;
  return typeof value === "number" ? value : undefined;
}

export function classifyError(err: unknown): ClassifiedError {
  const raw = message(err);
  const name = err instanceof Error ? err.name : "";
  const status = statusOf(err);
  if (raw === "Editor busy" || raw === "Local file changed")
    return {
      kind: "silent-retry",
      code: "editor-busy",
      userMessage: "正在编辑，停笔后自动继续同步",
      notifyInBackground: false,
    };
  if (
    raw === "Vault busy" ||
    raw === "Sync already running" ||
    raw.includes("操作进行中")
  )
    return {
      kind: "busy",
      code: "vault-busy",
      userMessage: "另一同步任务进行中，稍后自动继续",
      notifyInBackground: false,
    };
  if (name === "AbortError" || /abort/i.test(raw))
    return {
      kind: "silent-retry",
      code: "aborted",
      userMessage: "同步已暂停",
      notifyInBackground: false,
    };
  if (status === 401 || status === 403)
    return {
      kind: "auth",
      code: "remote-auth",
      userMessage: "云存储认证失败，请检查 Access Key 与存储桶权限",
      action: "open-settings",
      notifyInBackground: true,
    };
  if (
    /口令错误|主密钥损坏|请输入口令|未加密的仓库|密钥校验失败|本地密钥与远端不匹配/.test(
      raw
    )
  )
    return {
      kind: "auth",
      code: "bad-password",
      userMessage: "同步口令不正确，请重新输入",
      action: "unlock",
      notifyInBackground: true,
    };
  if (
    (status !== undefined && [408, 429, 500, 502, 503, 504].includes(status)) ||
    /Failed to fetch|network|timeout|ERR_|Load failed|ECONN|ENOTFOUND/i.test(
      raw
    )
  )
    return {
      kind: "offline",
      code: "network",
      userMessage: "网络暂时不可用，恢复后将自动续传",
      notifyInBackground: false,
    };
  if (/仓库标识不一致|Vault mismatch/.test(raw))
    return {
      kind: "fatal",
      code: "vault-mismatch",
      userMessage: "远端仓库与本库不匹配，已暂停同步以防误覆盖",
      action: "open-settings",
      notifyInBackground: true,
    };
  if (raw.includes("需要一台已有完整数据的设备在线生成快照"))
    return {
      kind: "fatal",
      code: "missing-snapshot",
      userMessage:
        "离线时间超过保留窗口，需先在已有完整数据的设备上同步一次生成快照",
      notifyInBackground: true,
    };
  if (
    /Remote commit hash mismatch|Corrupt manifest|Invalid frozen commit/.test(
      raw
    )
  )
    return {
      kind: "fatal",
      code: "data-corrupt",
      userMessage: "检测到远端数据校验异常，已暂停同步以保护本地笔记",
      notifyInBackground: true,
    };
  return {
    kind: "unknown",
    code: "unknown",
    userMessage: `同步失败：${raw}`,
    notifyInBackground: false,
  };
}

export class NoticeDeduper {
  private seen = new Map<string, number>();
  constructor(private cooldownMs = 60_000) {}
  shouldNotify(code: string, now = Date.now()) {
    const last = this.seen.get(code);
    if (last !== undefined && now - last < this.cooldownMs) return false;
    this.seen.set(code, now);
    return true;
  }
  reset() {
    this.seen.clear();
  }
}

export type ActivityLevel = "info" | "warn" | "error";

export interface ActivityEntry {
  atMs: number;
  level: ActivityLevel;
  summary: string;
  detail?: string;
  paths?: string[];
}

export class ActivityLog {
  private items: ActivityEntry[] = [];
  constructor(private limit = 30) {}
  add(entry: Omit<ActivityEntry, "atMs"> & { atMs?: number }) {
    this.items.push({ ...entry, atMs: entry.atMs ?? Date.now() });
    if (this.items.length > this.limit)
      this.items.splice(0, this.items.length - this.limit);
  }
  list() {
    return [...this.items].reverse();
  }
  clear() {
    this.items = [];
  }
}

export class ProgressNotice {
  private notice: Notice;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(text: string) {
    this.notice = new Notice(text, 0);
  }
  update(text: string) {
    this.notice.setMessage(text);
  }
  done(text: string, ms = 3000) {
    this.update(text);
    this.hideAfter(ms);
  }
  fail(text: string, ms = 5000) {
    this.update(text);
    this.hideAfter(ms);
  }
  close() {
    window.clearTimeout(this.timer);
    this.notice.hide();
  }
  private hideAfter(ms: number) {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.notice.hide(), ms);
  }
}

export function formatClock(ms: number) {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function formatRelative(ms: number, now = Date.now()) {
  const diff = Math.max(0, now - ms);
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return "刚刚";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}
