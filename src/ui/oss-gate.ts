export const OSS_EXPERIMENTAL_LABEL = "阿里云 OSS（实验性）";

export const OSS_RISK_TITLE = "启用阿里云 OSS（实验性）";

export const OSS_RISK_DESCRIPTION =
  "阿里云 OSS 仅作为实验性后端提供，不计入严格可靠性验收。OSS 不支持 If-Match 条件覆盖，且桶版本控制开启或暂停时 x-oss-forbid-overwrite 防覆盖保护失效；请求超时后的迟到写入可能覆盖较新的设备 Head（依赖同步游标回退检测与自愈）；并发修改口令不安全，仅适合单设备操作；版本控制状态可能无法核实。推荐生产使用 S3 / Cloudflare R2 / WebDAV。确认后仅暂停/解除 OSS 写入，不会删除本地笔记、凭据或历史记录。";

export function ossReadOnlyReason(versioning: "enabled" | "suspended"): string {
  return `OSS 桶版本控制${versioning === "enabled" ? "已开启" : "已暂停"}，x-oss-forbid-overwrite 防覆盖保护无效；当前已解锁为只读模式，暂停一切云端写入（可查看、拉取与恢复本地副本）。请使用从未开启版本控制的桶，或迁移到 S3 / R2 / WebDAV`;
}

export const OSS_UNKNOWN_VERSIONING_TITLE = "无法核实 OSS 桶版本控制";

export const OSS_UNKNOWN_VERSIONING_DESCRIPTION =
  "无法确认该桶从未开启版本控制（可能缺少 oss:GetBucketVersioning 权限或接口异常）。在此状态下 x-oss-forbid-overwrite 防覆盖保护可能无效，已有仓库仅可在明确知晓风险后继续按实验性方式使用；该确认仅对当前目标生效，不会默认视为安全。推荐改用 S3 / Cloudflare R2 / WebDAV。";

export function ossTargetKey(settings: {
  provider: string;
  endpoint?: string;
  bucket?: string;
  region?: string;
  root?: string;
}): string {
  return JSON.stringify([
    settings.provider,
    (settings.endpoint ?? "").trim().toLowerCase(),
    (settings.bucket ?? "").trim(),
    (settings.region ?? "").trim(),
    (settings.root ?? "").trim().replace(/^\/+|\/+$/g, ""),
  ]);
}
