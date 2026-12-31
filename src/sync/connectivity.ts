import {
  type BucketVersioning,
  RemoteError,
  type RemoteStore,
} from "../remote/store";

const vaultMeta = "wugan/vault.json";
const vaultV2Genesis = "wugan/vault-v2.json";
export const CLOCK_SKEW_WARN_MS = 5 * 60_000;
export type TargetState = "empty" | "existing" | "unrelated";
export type ProbeCapabilityState = "ok" | "not-needed" | "denied" | "error";
export type TargetProbeReport = {
  target: TargetState;
  versioning?: BucketVersioning;
  clockSkewMs?: number;
  clockSkewWarning: boolean;
  capabilities: {
    list: "ok" | "denied" | "error";
    head: ProbeCapabilityState;
    putIfMatch: boolean;
    appendObject: boolean;
  };
  warnings: string[];
};

export function parseHttpDateSkew(
  dateHeader: string | null | undefined,
  nowMs = Date.now()
): number | undefined {
  if (!dateHeader) return undefined;
  const parsed = Date.parse(dateHeader);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.trunc(parsed - nowMs);
}

export function captureDateHeader(
  headers: Record<string, string> | undefined
): string | undefined {
  if (!headers) return undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "date" && typeof v === "string" && v.trim())
      return v.trim();
  }
  return undefined;
}

export async function inspectTarget(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<TargetState> {
  const objects = await remote.list("wugan/", { signal, maxKeys: 1 });
  if (!objects.length) return "empty";
  if (
    objects.some(
      (object) => object.key === vaultMeta || object.key === vaultV2Genesis
    )
  )
    return "existing";
  if (await remote.head(vaultMeta, signal)) return "existing";
  return (await remote.head(vaultV2Genesis, signal)) ? "existing" : "unrelated";
}

// 1. 只读预检：绝不执行 PUT / AppendObject / DELETE 探测写入
export async function probeTarget(
  remote: RemoteStore,
  options: {
    signal?: AbortSignal;
    serverDateMs?: number;
    nowMs?: number;
  } = {}
): Promise<TargetProbeReport> {
  const { signal, serverDateMs, nowMs = Date.now() } = options;
  const objects = await remote.list("wugan/", { signal, maxKeys: 1 });
  let target: TargetState;
  let head: ProbeCapabilityState = "not-needed";
  if (!objects.length) {
    target = "empty";
  } else if (
    objects.some(
      (object) => object.key === vaultMeta || object.key === vaultV2Genesis
    )
  ) {
    target = "existing";
  } else {
    try {
      if (await remote.head(vaultMeta, signal)) {
        target = "existing";
        head = "ok";
      } else {
        target = (await remote.head(vaultV2Genesis, signal))
          ? "existing"
          : "unrelated";
        head = "ok";
      }
    } catch (err) {
      head =
        err instanceof RemoteError && (err.status === 401 || err.status === 403)
          ? "denied"
          : "error";
      throw err;
    }
  }
  const versioning = remote.bucketVersioning
    ? await remote.bucketVersioning(signal)
    : undefined;
  const clockSkewMs =
    serverDateMs !== undefined && Number.isFinite(serverDateMs)
      ? Math.trunc(serverDateMs - nowMs)
      : undefined;
  const clockSkewWarning =
    clockSkewMs !== undefined && Math.abs(clockSkewMs) > CLOCK_SKEW_WARN_MS;
  const warnings: string[] = [];
  if (clockSkewWarning && clockSkewMs !== undefined) {
    const mins = Math.round(Math.abs(clockSkewMs) / 60_000);
    warnings.push(
      `本机时间与服务器偏差约 ${mins} 分钟，可能影响 S3 签名与冲突排序，请校准系统时间。`
    );
  }
  if (versioning === "unknown") {
    warnings.push("未能核实 OSS 版本控制状态，请在控制台核实。");
  }
  return {
    target,
    ...(versioning !== undefined ? { versioning } : {}),
    ...(clockSkewMs !== undefined ? { clockSkewMs } : {}),
    clockSkewWarning,
    capabilities: {
      list: "ok",
      head,
      putIfMatch: remote.supportsPutIfMatch !== false,
      appendObject: Boolean(remote.supportsAppendObject),
    },
    warnings,
  };
}
