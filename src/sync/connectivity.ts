import {
  type DiagnosticCapabilities,
  sanitizeErrorCode,
} from "../core/diagnostics";
import {
  type BucketVersioning,
  type BucketVersioningFailure,
  probeRemoteBucketVersioning,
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
  versioningFailure?: BucketVersioningFailure;
  clockSkewMs?: number;
  clockSkewWarning: boolean;
  capabilities: DiagnosticCapabilities;
  warnings: string[];
};
export type TargetDiagnosticReport = {
  status: "ok" | "error";
  durationMs: number;
  target?: TargetState;
  versioning?: BucketVersioning;
  versioningFailure?: BucketVersioningFailure;
  serverDateMs?: number;
  clockSkewMs?: number;
  clockSkewWarning: boolean;
  capabilities: DiagnosticCapabilities;
  errorCode?: string;
  httpStatus?: number;
  warnings: string[];
  advice: string[];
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

function captureDateMsFromError(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const headers = (err as { headers?: Record<string, string> }).headers;
  const dateHeader = captureDateHeader(headers);
  if (!dateHeader) return undefined;
  const parsed = Date.parse(dateHeader);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function clockSkewFrom(serverDateMs: number | undefined, nowMs: number) {
  const clockSkewMs =
    serverDateMs !== undefined && Number.isFinite(serverDateMs)
      ? Math.trunc(serverDateMs - nowMs)
      : undefined;
  const clockSkewWarning =
    clockSkewMs !== undefined && Math.abs(clockSkewMs) > CLOCK_SKEW_WARN_MS;
  return { clockSkewMs, clockSkewWarning };
}

function clockSkewWarningText(clockSkewMs: number): string {
  const mins = Math.max(1, Math.round(Math.abs(clockSkewMs) / 60_000));
  return `本机时间与服务器偏差约 ${mins} 分钟，可能影响 S3 签名与冲突排序，请校准系统时间。`;
}

function classifyProbeError(err: unknown): {
  code: string;
  httpStatus?: number;
  remoteCode?: string;
} {
  if (err instanceof Error && err.name === "AbortError")
    return { code: "timeout" };
  if (err instanceof RemoteError) {
    const httpStatus =
      Number.isInteger(err.status) && err.status >= 100 && err.status <= 599
        ? err.status
        : undefined;
    const remoteCode = err.code || undefined;
    if (err.code === "RequestTimeTooSkewed")
      return { code: "clock-skew", httpStatus, remoteCode };
    if (err.status === 401 || err.status === 403)
      return { code: "remote-auth", httpStatus, remoteCode };
    if (err.status === 404 || err.code === "NoSuchBucket")
      return { code: "not-found", httpStatus, remoteCode };
    if (err.status === 408) return { code: "timeout", httpStatus, remoteCode };
    if (err.status === 412 || err.status === 409)
      return { code: "conflict", httpStatus, remoteCode };
    if (
      err.status === 429 ||
      err.status === 500 ||
      err.status === 502 ||
      err.status === 503 ||
      err.status === 504
    )
      return { code: "network", httpStatus, remoteCode };
    if (err.status === 501)
      return { code: "no-conditional-create", httpStatus, remoteCode };
    return { code: "remote-error", httpStatus, remoteCode };
  }
  const raw = err instanceof Error ? err.message : "";
  if (/timeout|timed?\s*out/i.test(raw)) return { code: "timeout" };
  if (/Failed to fetch|network|ERR_|Load failed|ECONN|ENOTFOUND/i.test(raw))
    return { code: "network" };
  if (/Invalid storage configuration/i.test(raw))
    return { code: "invalid-config" };
  return { code: sanitizeErrorCode("unknown") ?? "unknown" };
}

function versioningFailureWarning(
  failure: BucketVersioningFailure | undefined,
  httpStatus?: number
): string | undefined {
  if (failure === "missing-credentials")
    return "未读取到存储凭据，请在设置中重新填写或解锁。";
  if (failure === "auth-error")
    return "云存储凭据认证失败，请检查 AccessKey、签名区域与凭据权限。";
  if (failure === "permission-denied")
    return "已连接 OSS，但缺少 oss:GetBucketVersioning 权限，请在控制台核实未开启版本控制。";
  if (failure === "clock-skew")
    return "本机时间与服务器偏差过大，请校准系统时间后重试。";
  if (failure === "network-error")
    return "网络异常或服务暂不可用，暂无法核实 OSS 版本控制状态。";
  if (failure === "parse-error")
    return "OSS 版本控制响应格式异常，请检查服务地址或控制台状态。";
  if (failure === "unknown")
    return `OSS 版本控制状态未知${httpStatus ? `（状态码 ${httpStatus}）` : ""}，请先在控制台核实或检查网络权限。`;
  return undefined;
}
function buildProbeAdvice(input: {
  capabilities: DiagnosticCapabilities;
  versioning?: BucketVersioning;
  versioningFailure?: BucketVersioningFailure;
  versioningErrorCode?: string;
  versioningHttpStatus?: number;
  clockSkewWarning: boolean;
  errorCode?: string;
  remoteCode?: string;
  httpStatus?: number;
}): string[] {
  const advice: string[] = [];
  if (
    input.clockSkewWarning ||
    input.remoteCode === "RequestTimeTooSkewed" ||
    input.versioningErrorCode === "RequestTimeTooSkewed"
  ) {
    advice.push("请校准本机系统时间与时区（开启自动对时）后再重试。");
  }
  if (input.remoteCode === "InvalidAccessKeyId") {
    advice.push("检查 AccessKey ID 是否正确且未被禁用。");
  } else if (input.remoteCode === "SignatureDoesNotMatch") {
    advice.push("检查 AccessKey Secret、区域（Region）与服务地址是否匹配。");
  } else if (
    input.remoteCode === "AuthorizationHeaderMalformed" ||
    input.remoteCode === "PermanentRedirect"
  ) {
    advice.push("核对存储桶所在地域的 Endpoint 与签名区域配置是否一致。");
  } else if (input.remoteCode === "NoSuchBucket") {
    advice.push("确认存储桶名称拼写正确且与所填地域匹配。");
  } else if (input.remoteCode === "SecurityTokenExpired") {
    advice.push("临时安全令牌已过期，请更新云存储凭据。");
  }
  if (input.capabilities.list === "denied") {
    advice.push("需要为当前凭据授予列表权限（ListBucket / PROPFIND）。");
  }
  if (input.capabilities.head === "denied") {
    advice.push(
      "列表成功但读取对象元数据被拒绝，请授予读取/HEAD 权限（GetObject / HeadObject）。"
    );
  }
  if (input.capabilities.versioning === "denied") {
    advice.push(
      "未能读取 OSS 版本控制状态（权限不足），请授予 oss:GetBucketVersioning 或在控制台核实未开启。"
    );
  } else if (input.versioning === "enabled") {
    advice.push(
      "请在 OSS 控制台确认并处理版本控制开启状态，切勿直接覆盖现有仓库。"
    );
  } else if (input.versioning === "suspended") {
    advice.push(
      "OSS 版本控制处于已暂停状态，防覆盖保护仍无效，请勿写入新数据。"
    );
  } else if (
    input.capabilities.versioning === "error" ||
    input.versioning === "unknown"
  ) {
    const warning = versioningFailureWarning(
      input.versioningFailure,
      input.versioningHttpStatus
    );
    if (warning) advice.push(warning);
    else {
      const suffix = input.versioningHttpStatus
        ? `（状态码 ${input.versioningHttpStatus}）`
        : "";
      advice.push(
        `OSS 版本控制状态未知${suffix}，请先在控制台核实或检查网络权限。`
      );
    }
  }
  if (input.errorCode === "timeout") {
    advice.push("连接超时，请检查网络连通性、代理设置与服务地址。");
  } else if (
    input.errorCode === "network" &&
    input.httpStatus !== 429 &&
    input.httpStatus !== 503
  ) {
    advice.push("网络请求失败，请确认使用可访问的 https:// 服务地址。");
  } else if (input.httpStatus === 429 || input.httpStatus === 503) {
    advice.push("存储服务限流或暂时不可用，请稍后重试。");
  }
  if (!input.capabilities.putIfMatch && !input.capabilities.appendObject) {
    advice.push(
      "当前后端未声明条件写（If-Match）或 AppendObject 能力，请确认支持原子创建保护。"
    );
  }
  return advice;
}

export async function inspectTarget(
  remote: RemoteStore,
  signal?: AbortSignal
): Promise<TargetState> {
  const objects = await remote.list("wugan/", {
    signal,
    maxKeys: 1,
    unordered: true,
  });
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
  const objects = await remote.list("wugan/", {
    signal,
    maxKeys: 1,
    unordered: true,
  });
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
  const probe = await probeRemoteBucketVersioning(remote, signal);
  const versioning = probe?.state;
  const versioningFailure = probe?.failure;
  const { clockSkewMs, clockSkewWarning } = clockSkewFrom(serverDateMs, nowMs);
  const warnings: string[] = [];
  if (clockSkewWarning && clockSkewMs !== undefined) {
    warnings.push(clockSkewWarningText(clockSkewMs));
  }
  if (versioning === "unknown") {
    warnings.push(
      versioningFailureWarning(versioningFailure, probe?.httpStatus) ??
        "未能核实 OSS 版本控制状态，请在控制台核实。"
    );
  }
  const versioningCap: DiagnosticCapabilities["versioning"] =
    versioning === undefined
      ? "not-applicable"
      : versioning === "unknown"
        ? versioningFailure === "permission-denied"
          ? "denied"
          : "error"
        : "ok";
  return {
    target,
    ...(versioning !== undefined ? { versioning } : {}),
    ...(versioningFailure !== undefined ? { versioningFailure } : {}),
    ...(clockSkewMs !== undefined ? { clockSkewMs } : {}),
    clockSkewWarning,
    capabilities: {
      list: "ok",
      head,
      putIfMatch: remote.supportsPutIfMatch !== false,
      appendObject: Boolean(remote.supportsAppendObject),
      versioning: versioningCap,
    },
    warnings,
  };
}

// 2. 非抛出深度只读诊断：保留部分能力结果、错误响应 Date 时钟偏差与修复建议，严格零写入/零删除
export async function diagnoseTarget(
  remote: RemoteStore,
  options: {
    signal?: AbortSignal;
    serverDateMs?: number;
    nowMs?: number;
  } = {}
): Promise<TargetDiagnosticReport> {
  const { signal, nowMs = Date.now() } = options;
  const startedAt = Date.now();
  let serverDateMs = options.serverDateMs;
  const capabilities: DiagnosticCapabilities = {
    list: "error",
    head: "not-needed",
    putIfMatch: remote.supportsPutIfMatch !== false,
    appendObject: Boolean(remote.supportsAppendObject),
    versioning: "not-applicable",
  };
  const warnings: string[] = [];
  let target: TargetState | undefined;
  let versioning: BucketVersioning | undefined;
  let versioningFailure: BucketVersioningFailure | undefined;
  let versioningErrorCode: string | undefined;
  let versioningHttpStatus: number | undefined;
  let fatalError: unknown;

  try {
    const objects = await remote.list("wugan/", {
      signal,
      maxKeys: 1,
      unordered: true,
    });
    capabilities.list = "ok";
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
          capabilities.head = "ok";
        } else {
          target = (await remote.head(vaultV2Genesis, signal))
            ? "existing"
            : "unrelated";
          capabilities.head = "ok";
        }
      } catch (err) {
        capabilities.head =
          err instanceof RemoteError &&
          (err.status === 401 || err.status === 403)
            ? "denied"
            : "error";
        fatalError = err;
      }
    }
  } catch (err) {
    capabilities.list =
      err instanceof RemoteError && (err.status === 401 || err.status === 403)
        ? "denied"
        : "error";
    fatalError = err;
  }

  if (fatalError !== undefined && serverDateMs === undefined) {
    serverDateMs = captureDateMsFromError(fatalError);
  }

  if (
    fatalError === undefined &&
    (remote.probeBucketVersioning || remote.bucketVersioning)
  ) {
    const probe = await probeRemoteBucketVersioning(remote, signal);
    if (probe) {
      versioning = probe.state;
      versioningFailure = probe.failure;
      versioningErrorCode = probe.errorCode;
      versioningHttpStatus = probe.httpStatus;
      if (probe.state === "unknown") {
        capabilities.versioning =
          probe.failure === "permission-denied" ? "denied" : "error";
      } else {
        capabilities.versioning = "ok";
      }
    }
  }

  const { clockSkewMs, clockSkewWarning } = clockSkewFrom(serverDateMs, nowMs);
  if (clockSkewWarning && clockSkewMs !== undefined) {
    warnings.push(clockSkewWarningText(clockSkewMs));
  }
  if (versioning === "unknown") {
    warnings.push(
      versioningFailureWarning(versioningFailure, versioningHttpStatus) ??
        "未能核实 OSS 版本控制状态，请在控制台核实。"
    );
  }
  if (versioning === "enabled" || versioning === "suspended") {
    warnings.push(
      `OSS 桶版本控制${versioning === "enabled" ? "已开启" : "已暂停"}，防覆盖保护无效。`
    );
  }

  const classified =
    fatalError !== undefined ? classifyProbeError(fatalError) : undefined;
  const advice = buildProbeAdvice({
    capabilities,
    versioning,
    versioningFailure,
    versioningErrorCode,
    versioningHttpStatus,
    clockSkewWarning,
    errorCode: classified?.code,
    remoteCode: classified?.remoteCode,
    httpStatus: classified?.httpStatus,
  });

  return {
    status: fatalError === undefined ? "ok" : "error",
    durationMs: Math.max(0, Date.now() - startedAt),
    ...(target !== undefined ? { target } : {}),
    ...(versioning !== undefined ? { versioning } : {}),
    ...(versioningFailure !== undefined ? { versioningFailure } : {}),
    ...(serverDateMs !== undefined ? { serverDateMs } : {}),
    ...(clockSkewMs !== undefined ? { clockSkewMs } : {}),
    clockSkewWarning,
    capabilities,
    ...(classified?.code ? { errorCode: classified.code } : {}),
    ...(classified?.httpStatus !== undefined
      ? { httpStatus: classified.httpStatus }
      : {}),
    warnings,
    advice,
  };
}
