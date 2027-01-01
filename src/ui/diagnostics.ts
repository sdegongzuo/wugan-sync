export type DiagnosticRow = {
  path: string;
  reason: string;
  allow: boolean;
  local: boolean;
  overwrite: boolean;
  download?: boolean;
};

export type DiagnosticInput = {
  files: Map<string, number>;
  pendingPush: string[];
  waitUpload: string[];
  waitCommit: string[];
  waitLocal: string[];
  skippedPaths: string[];
  attachmentStates?: ReadonlyMap<string, "not-downloaded" | "evicted">;
  isolations: Record<string, string>;
  ignoredByDisk: (path: string) => boolean;
  policy: {
    rule(path: string): string | undefined;
    protectedPath(path: string): boolean;
    exceedsLimit(size: number, path?: string): boolean;
    effectiveLimit(path: string): number;
  };
  trackedSize(path: string): number | undefined;
  hiddenTrusted: boolean;
};

export function composeDiagnostics(input: DiagnosticInput): DiagnosticRow[] {
  const { policy } = input;
  const rows = new Map<string, DiagnosticRow>();
  const canOverwrite = (path: string, reason: string) => {
    if (reason !== "本地待推送" && reason !== "云端变更待重新检查")
      return false;
    const remote = input.trackedSize(path);
    if (remote === undefined) return false;
    if (policy.rule(path) || input.ignoredByDisk(path)) return false;
    return !policy.exceedsLimit(remote, path);
  };
  const add = (
    path: string,
    reason: string,
    allow = false,
    download = false
  ) => {
    rows.set(path, {
      path,
      reason,
      allow,
      local: input.files.has(path),
      overwrite: download ? false : canOverwrite(path, reason),
      ...(download ? { download: true } : {}),
    });
  };
  for (const path of input.pendingPush) add(path, "本地待推送");
  for (const path of input.waitUpload) add(path, "等待上传完成");
  for (const path of input.waitCommit) add(path, "等待提交确认");
  for (const path of input.waitLocal) add(path, "等待写入本地");
  for (const path of input.skippedPaths) add(path, "云端变更待重新检查");
  const candidates = new Set([
    ...input.files.keys(),
    ...input.skippedPaths,
    ...(input.attachmentStates ? input.attachmentStates.keys() : []),
  ]);
  for (const path of candidates) {
    const size = input.files.get(path);
    const remote = input.trackedSize(path);
    const attState = input.attachmentStates?.get(path);
    const reason = policy.rule(path);
    if (attState === "evicted" && size === undefined) {
      add(path, "已释放本地空间（保留云端，不会误删）", false, true);
      continue;
    }
    if (attState === "not-downloaded" && size === undefined) {
      add(
        path,
        `尚未下载（超过移动端上限 · ${policy.effectiveLimit(path) / 1024} KiB，点击可按需下载）`,
        false,
        true
      );
      continue;
    }
    if (reason) add(path, reason, !policy.protectedPath(path));
    else if (input.ignoredByDisk(path)) add(path, "隔离保护");
    else if (policy.exceedsLimit(Math.max(size ?? 0, remote ?? 0), path))
      add(
        path,
        size === undefined && remote !== undefined
          ? `尚未下载（超过大小上限 · ${policy.effectiveLimit(path) / 1024} KiB，点击可按需下载）`
          : `超过大小上限 · ${policy.effectiveLimit(path) / 1024} KiB`,
        false,
        size === undefined && remote !== undefined
      );
    else if (size !== undefined && remote === undefined && !rows.has(path))
      add(path, "尚未建立同步记录");
  }
  for (const [path, source] of Object.entries(input.isolations))
    add(path, `隔离保护 · 原路径 ${source}`);
  const result = [...rows.values()];
  if (!input.hiddenTrusted)
    result.unshift({
      path: "隐藏文件扫描状态",
      reason:
        "隐藏文件扫描未完成或不完整，以下隐藏路径可能缺失或不是最新（.git、插件自身目录等永久保护子树不遍历）",
      allow: false,
      local: false,
      overwrite: false,
    });
  return result;
}
