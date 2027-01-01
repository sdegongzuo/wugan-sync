export const OSS_ENVIRONMENT_HINT =
  "阿里云 OSS 通过 AppendObject 追加 Head 日志与改密日志实现可靠同步；桶必须从未开启版本控制（需具备 oss:GetBucketVersioning 权限；开启或暂停时 x-oss-forbid-overwrite 防覆盖保护失效，仅可只读），且不支持 WORM / 冷归档等限制写入语义的桶配置。";

export function ossReadOnlyReason(versioning: "enabled" | "suspended"): string {
  return `OSS 桶版本控制${versioning === "enabled" ? "已开启" : "已暂停"}，x-oss-forbid-overwrite 防覆盖保护无效；当前已解锁为只读模式，暂停一切云端写入（可查看、拉取与恢复本地副本）。请使用从未开启版本控制的桶，或迁移到 S3 / R2 / WebDAV`;
}

export const OSS_UNKNOWN_VERSIONING_TITLE = "无法核实 OSS 桶版本控制";

export const OSS_UNKNOWN_VERSIONING_DESCRIPTION =
  "无法确认该桶从未开启版本控制（可能缺少 oss:GetBucketVersioning 权限或接口异常）。在此状态下 x-oss-forbid-overwrite 防覆盖保护可能无效，已有仓库仅可在明确知晓风险后继续使用；该确认仅对当前目标生效，不会默认视为安全。推荐改用 S3 / Cloudflare R2 / WebDAV。";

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
