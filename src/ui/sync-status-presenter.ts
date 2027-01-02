import type { Settings } from "./settings";

export type IdleStatusInput = {
  conflictCount: number;
  heldCount: number;
  skippedCount: number;
  cloudOnlyCount: number;
  pendingCount: number;
  sweepRemaining?: number;
  lastSync?: { atMs: number; pushed: number; pulled: number };
  formatClock: (atMs: number) => string;
};

export type PresentedStatus = {
  text: string;
  title: string;
  tone: "ok" | "pending" | "syncing" | "warn" | "error" | "muted";
};

// 1. Pure status presenter guaranteeing honest status bar copy with zero DOM coupling.
export function presentIdleStatus(input: IdleStatusInput): PresentedStatus {
  const actionableConflicts = input.conflictCount + input.heldCount;
  if (actionableConflicts > 0) {
    return {
      text: `⚠ ${actionableConflicts} 个冲突`,
      title: "存在待处理冲突或待裁决保全，点击打开冲突收件箱",
      tone: "warn",
    };
  }
  if (input.pendingCount > 0) {
    return {
      text: `☁ 待同步 ${input.pendingCount}`,
      title: "有本地变更等待同步",
      tone: "pending",
    };
  }
  if (input.sweepRemaining !== undefined) {
    return {
      text:
        input.sweepRemaining > 0
          ? `⟳ 核验本地（剩余 ${input.sweepRemaining}）`
          : "⟳ 核验本地变更",
      title: "正在校验本地文件内容，完成后才会显示已同步",
      tone: "syncing",
    };
  }
  const last = input.lastSync;
  const idleLast = last && last.pushed === 0 && last.pulled === 0;
  const baseTitle = last
    ? idleLast
      ? `上次检查 ${input.formatClock(last.atMs)} · 已是最新`
      : `上次同步 ${input.formatClock(last.atMs)} · 推送 ${last.pushed} / 拉取 ${last.pulled}`
    : "点击查看同步状态与日志";
  if (input.skippedCount > 0) {
    return {
      text: `✓ 已同步 · 跳过 ${input.skippedCount}`,
      title: `${baseTitle}（有 ${input.skippedCount} 个文件因范围或体积上限被跳过，点击查看）`,
      tone: "ok",
    };
  }
  if (input.cloudOnlyCount > 0) {
    return {
      text: `✓ 已同步 · 仅云端 ${input.cloudOnlyCount}`,
      title: `${baseTitle}（有 ${input.cloudOnlyCount} 个附件仅存于云端，点击管理）`,
      tone: "ok",
    };
  }
  return {
    text: "✓ 已同步",
    title: baseTitle,
    tone: "ok",
  };
}

export type CloudPreset = {
  id: string;
  label: string;
  provider: Settings["provider"];
  endpoint: string;
  region: string;
  virtualHost?: boolean;
  hint: string;
};

// 2. Cost-oriented cloud storage presets (Cloudflare R2 recommended first for ¥0 egress).
export const CLOUD_PRESETS: readonly CloudPreset[] = [
  {
    id: "r2",
    label: "Cloudflare R2（个人首选 · 零流量费）",
    provider: "r2",
    endpoint: "https://<account-id>.r2.cloudflarestorage.com",
    region: "auto",
    virtualHost: false,
    hint: "10 GB 免费存储 + 0 流出流量费 + 原生 If-Match 条件写，个人日常月账单通常 ¥0。",
  },
  {
    id: "b2",
    label: "Backblaze B2（10 GB 免费 · 低成本）",
    provider: "s3",
    endpoint: "https://s3.us-west-004.backblazeb2.com",
    region: "us-west-004",
    virtualHost: false,
    hint: "10 GB 免费额度、极低存储单价与标准 S3 兼容（请把 region 改成你的桶所在区域）。",
  },
  {
    id: "oss",
    label: "阿里云 OSS（国内直连快 · 须关版控）",
    provider: "oss",
    endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
    region: "cn-hangzhou",
    virtualHost: true,
    hint: "按公网流出流量与请求次数计费，且必须关闭桶版本控制（开启即自动进入只读保护）。",
  },
  {
    id: "cos",
    label: "腾讯云 COS（国内直连 · S3 兼容）",
    provider: "s3",
    endpoint: "https://cos.ap-guangzhou.myqcloud.com",
    region: "ap-guangzhou",
    virtualHost: true,
    hint: "国内直连速度快，按存储与公网流出流量计费。",
  },
  {
    id: "minio",
    label: "MinIO / 自建 S3",
    provider: "s3",
    endpoint: "https://s3.example.com",
    region: "us-east-1",
    virtualHost: false,
    hint: "自建零云账单，需支持 HTTPS 与标准 S3 If-Match / If-None-Match。",
  },
  {
    id: "webdav",
    label: "坚果云 / WebDAV（仅只读兼容）",
    provider: "webdav",
    endpoint: "https://dav.jianguoyun.com/dav/",
    region: "",
    hint: "WebDAV 默认不支持原子条件写（If-Match），仅建议用于预置 v2 仓库的只读拉取/备份。",
  },
];

export type SyncCostStats = {
  month: string;
  reads: number;
  writes: number;
  notModified304: number;
  bytesUp: number;
  bytesDown: number;
};

export function currentMonthKey(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function emptySyncCostStats(now = new Date()): SyncCostStats {
  return {
    month: currentMonthKey(now),
    reads: 0,
    writes: 0,
    notModified304: 0,
    bytesUp: 0,
    bytesDown: 0,
  };
}

export function normalizeSyncCostStats(
  raw: unknown,
  now = new Date()
): SyncCostStats {
  const month = currentMonthKey(now);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return emptySyncCostStats(now);
  }
  const r = raw as Partial<SyncCostStats>;
  if (r.month !== month) return emptySyncCostStats(now);
  const num = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;
  return {
    month,
    reads: num(r.reads),
    writes: num(r.writes),
    notModified304: num(r.notModified304),
    bytesUp: num(r.bytesUp),
    bytesDown: num(r.bytesDown),
  };
}

export function formatCostStatsSummary(stats: SyncCostStats): string {
  const mb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${stats.month} · 读 ${stats.reads} / 写 ${stats.writes} / 304 省流 ${stats.notModified304} 次 · ↑ ${mb(stats.bytesUp)} / ↓ ${mb(stats.bytesDown)}`;
}

// 3. Safe network-awareness helper (defaults OFF; degrades gracefully on iOS without navigator.connection).
export function isDataSaverActive(opts: {
  manualEnabled?: boolean;
  autoOnCellular?: boolean;
  connection?: { saveData?: boolean; type?: string } | null;
}): boolean {
  if (opts.manualEnabled === true) return true;
  if (!opts.autoOnCellular) return false;
  const conn =
    opts.connection !== undefined
      ? opts.connection
      : typeof navigator !== "undefined"
        ? (
            navigator as unknown as {
              connection?: { saveData?: boolean; type?: string };
            }
          ).connection
        : undefined;
  if (!conn) return false;
  return conn.saveData === true || conn.type === "cellular";
}
