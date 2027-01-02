import { Notice } from "obsidian";
import {
  ACTIVITY_LOG_LIMIT,
  type ActivityEntry,
  type ActivityLevel,
  type SyncActivityAction,
  type SyncActivityChange,
  type SyncActivityDirection,
  trimActivityEntry,
} from "../core/activity";
import { isTransientNetworkMessage } from "../remote/store";

export type {
  ActivityEntry,
  ActivityLevel,
  SyncActivityAction,
  SyncActivityChange,
  SyncActivityDirection,
};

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

function codeOf(err: unknown) {
  const value = (err as { code?: unknown } | null)?.code;
  return typeof value === "string" ? value : "";
}

export function connectionError(err: unknown) {
  const raw = message(err);
  const status = statusOf(err);
  const code = codeOf(err);
  if (
    raw.includes("不支持原子创建保护") ||
    status === 501 ||
    ["NotImplemented", "UnsupportedHeader", "NotSupported"].includes(code)
  )
    return "当前存储服务不支持原子创建保护（If-None-Match / x-oss-forbid-overwrite），存在初始化脑裂风险，请更换支持条件写的 S3/OSS/R2/WebDAV 后端";
  if (raw === "Invalid storage configuration")
    return "配置不完整或格式不正确：检查服务地址（需 https://、不含桶名和路径）、区域、存储桶与 Access Key";
  if (code === "InvalidAccessKeyId") return "AccessKey ID 无效或已被禁用";
  if (code === "SignatureDoesNotMatch")
    return "AccessKey Secret 不正确，或区域与 Endpoint 不匹配";
  if (code === "AccessDenied")
    return "Access Key 权限不足，请检查存储桶的列表、读取与写入权限";
  if (code === "RequestTimeTooSkewed")
    return "本机时间与服务器偏差过大，请校准系统时间";
  if (code === "NoSuchBucket")
    return "存储桶不存在，或服务地址与存储桶所在地域不匹配";
  if (code === "InvalidBucketName")
    return "存储桶名称无效，请检查桶名与服务地址是否分开填写";
  if (code === "SecondLevelDomainForbidden")
    return "OSS 拒绝当前域名，请核对桶所在地域的服务地址与访问域名配置";
  if (code === "SecurityTokenExpired")
    return "临时安全令牌已过期，请更新存储服务凭据";
  if (code === "FileAlreadyExists")
    return "远端对象已存在，请刷新远端状态后重试";
  if (code === "AuthorizationHeaderMalformed" || code === "PermanentRedirect")
    return "服务地址或签名区域不匹配，请核对存储桶所在地域的 Endpoint 和区域";
  if (status === 401 || status === 403)
    return `认证或权限失败${code ? `（${code}）` : ""}，请检查 Access Key、存储桶权限与区域配置`;
  if (status === 404)
    return `远端地址不可用${code ? `（${code}）` : ""}，请检查服务地址、存储桶与前缀`;
  if (status === 409 || status === 412) return "远端状态冲突，请稍后重试";
  if (
    /Failed to fetch|network|timeout|ERR_|Load failed|ECONN|ENOTFOUND/i.test(
      raw
    )
  )
    return "无法连接服务地址，请检查网络与服务地址是否为可访问的 https:// 地址";
  return `连接检查失败：${raw}`;
}

export const EPOCH_SWEEP_KEPT_SUMMARY =
  "仍保留：不可变创世 vault-v2.json 与历史 key-wrap 包裹行（旧秘密可解出旧数据主密钥本身，但桶内已没有旧主密钥可解的旧文件内容密文）、准入/围栏审计日志（wugan/admission.ndjson 与各退役纪元 admission.ndjson，无密文内容）以及各退役纪元 root.json 审计清单（无密文内容，只含哈希与序号）。";

export const EPOCH_SWEEP_TRUST_BOUNDARY =
  "被撤销者事先外拷的副本、桶 AK/SK 泄露者、或其仍持桶 AK/SK 写权限重传的垃圾不在此承诺内；建议清扫后同步在对象存储控制台轮换桶 AccessKey/SecretKey。";

export type EpochSweepCopyStatus =
  | { kind: "preparing" }
  | {
      kind: "prepared";
      retiredEpoch: number;
      deletedCount: number;
      totalCount: number;
      planSha256: string;
    }
  | {
      kind: "active";
      retiredEpoch: number;
      deletedCount: number;
      totalCount: number;
      planSha256: string;
    }
  | {
      kind: "completed";
      retiredEpoch: number;
      deletedCount: number;
      planSha256: string;
    };

export function epochSweepStatusText(s: EpochSweepCopyStatus): string {
  if (s.kind === "preparing")
    return "状态：准备中。尚未开始删除；仅可清扫已被后续认证纪元取代的已激活退役旧纪元固定前缀，绝不删除任何未激活候选前缀。删除前将进行全量分片与全部现存 commit 复核，并在每批删除前强制核对桶版本控制为 disabled。";
  if (s.kind === "prepared") {
    const progress =
      s.deletedCount > 0
        ? `（原计划已删除 ${s.deletedCount}/${s.totalCount} 项，剩余项须重新确认后继续）`
        : `（共 ${s.totalCount} 个候选对象，待确认后才开始删除）`;
    return `状态：待确认（未授权删除）。退役第 ${s.retiredEpoch} 纪元${progress}，计划指纹 ${s.planSha256.slice(0, 16)}。请核对白名单与计划指纹并显式确认后才会执行删除。`;
  }
  if (s.kind === "active")
    return `状态：已激活（清扫计划进行中，可中断恢复）。退役第 ${s.retiredEpoch} 纪元，已删除 ${s.deletedCount}/${s.totalCount} 个候选对象，计划指纹 ${s.planSha256.slice(0, 16)}。恢复时会重新全量复核且只删除原计划清单内项目。`;
  return `已完成本次计划对第 ${s.retiredEpoch} 旧纪元固定前缀的清扫：已删除本计划核验的 ${s.deletedCount} 个对象（计划指纹 ${s.planSha256.slice(0, 16)}，限桶 disabled 版控范围）。这不代表外部旧客户端后续迟到写入已被清除；若检出迟到新增残留，须重新生成并确认新的 planSha256 后再清扫。${EPOCH_SWEEP_KEPT_SUMMARY}${EPOCH_SWEEP_TRUST_BOUNDARY}`;
}

export function classifyError(err: unknown): ClassifiedError {
  const raw = message(err);
  const errName = err instanceof Error ? err.name : "";
  if (errName === "CredentialPersistError") {
    return {
      kind: "fatal",
      code: "credential-persist",
      userMessage: raw,
      action: "open-settings",
      notifyInBackground: true,
    };
  }
  if (errName === "EpochFrozenError") {
    const st = (err as { status?: string }).status;
    return {
      kind: "busy",
      code: "epoch-frozen",
      userMessage:
        st === "COMMITTING"
          ? "仓库正在提交密钥纪元撤销（COMMITTING），普通写入已暂停；请在本页「密钥纪元安全」中继续完成撤销或在新设备导入恢复卡。"
          : "仓库正在进行密钥撤销冻结（FROZEN），普通写入暂时冻结；若长时间未恢复，可在设置页使用恢复卡恢复或继续切钥流程。",
      action: "open-settings",
      notifyInBackground: false,
    };
  }
  if (errName === "EpochJoinInProgressError") {
    return {
      kind: "busy",
      code: "epoch-join-in-progress",
      userMessage:
        "本机正在执行新纪元数据对账（join），普通同步已由对账流程接管；请稍候或在设置页「纪元加入对账」查看进度。",
      action: "open-settings",
      notifyInBackground: false,
    };
  }
  if (raw.startsWith("批量变更已暂停"))
    return {
      kind: "busy",
      code: "bulk-paused",
      userMessage: raw,
      action: "retry",
      notifyInBackground: false,
    };
  const name = err instanceof Error ? err.name : "";
  const status = statusOf(err);
  if (name === "V2PinConcurrentUpdateError")
    return {
      kind: "busy",
      code: "pin-concurrent-update",
      userMessage: "密钥钉扎状态正在并发更新，稍后自动重试",
      action: "retry",
      notifyInBackground: false,
    };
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
  if (raw.includes("同步游标回退"))
    return {
      kind: "busy",
      code: "head-rollback",
      userMessage: raw,
      action: "retry",
      notifyInBackground: true,
    };
  if (status === 401 || status === 403)
    return {
      kind: "auth",
      code: "remote-auth",
      userMessage: connectionError(err),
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
    isTransientNetworkMessage(raw) ||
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
  if (raw.includes("不支持原子创建保护"))
    return {
      kind: "fatal",
      code: "no-conditional-create",
      userMessage: connectionError(err),
      action: "open-settings",
      notifyInBackground: true,
    };
  if (raw.includes("检测到其他设备刚修改了口令"))
    return {
      kind: "fatal",
      code: "password-conflict",
      userMessage: raw,
      action: "unlock",
      notifyInBackground: true,
    };
  if (
    raw.includes("原请求最终结果未知") ||
    raw.includes("无法确认远端改密结果")
  )
    return {
      kind: "fatal",
      code: "password-uncertain",
      userMessage: raw,
      action: "unlock",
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

export class ActivityLog {
  private items: ActivityEntry[] = [];
  constructor(private limit = ACTIVITY_LOG_LIMIT) {}
  load(entries: ActivityEntry[]) {
    const merged = [
      ...entries.map((entry) => trimActivityEntry(entry)),
      ...this.items,
    ];
    this.items =
      merged.length > this.limit
        ? merged.slice(merged.length - this.limit)
        : merged;
  }
  add(entry: Omit<ActivityEntry, "atMs"> & { atMs?: number }) {
    this.items.push(
      trimActivityEntry({ ...entry, atMs: entry.atMs ?? Date.now() })
    );
    if (this.items.length > this.limit)
      this.items.splice(0, this.items.length - this.limit);
  }
  list() {
    return [...this.items].reverse();
  }
  snapshot() {
    return [...this.items];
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

export function formatLogTime(ms: number, now = Date.now()) {
  const d = new Date(ms);
  const cur = new Date(now);
  if (
    d.getFullYear() === cur.getFullYear() &&
    d.getMonth() === cur.getMonth() &&
    d.getDate() === cur.getDate()
  )
    return formatClock(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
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
