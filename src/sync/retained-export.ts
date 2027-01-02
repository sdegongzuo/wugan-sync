import { type Bytes, sha256 } from "../crypto/bytes";
import { base64, from64 } from "../crypto/keys";
import {
  type RetainedRecordConfirmation,
  type RetainedUnrecoveredRecord,
  retainedBytesFingerprint,
  retainedConfirmationFor,
  retainedFingerprint,
  retainedRecordKind,
} from "./epoch-join-guard";

export function base64ByteLength(b64?: string) {
  if (b64 === undefined) return null;
  if (b64.length === 0) return 0;
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((b64.length * 3) / 4) - padding);
}

export function decodeUtf8Strict(bytes?: Bytes): string | null {
  if (!bytes) return null;
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function decodeInlineFull(b64?: string): string | null {
  if (b64 === undefined) return null;
  try {
    return decodeUtf8Strict(from64(b64));
  } catch {
    return null;
  }
}

export type RetainedExportIntegrityIssue = {
  recordIndex: number;
  path: string;
  role: "inline" | "copy";
  reason:
    | "missing-sidecar"
    | "length-mismatch"
    | "digest-mismatch"
    | "decode-error";
  detail: string;
};

export type RetainedExportRecord = {
  path: string;
  txId: string;
  sourceKind: string | null;
  recordedAtMs: number;
  deleted: boolean;
  unrecovered: boolean;
  copyPath: string | null;
  kind: "held" | "archive";
  confirmation: RetainedRecordConfirmation;
  inlineBytesBase64: string | null;
  inlineSha256: string | null;
  inlineByteLength: number | null;
  inlineText: string | null;
  copyInlineBase64: string | null;
  copySha256: string | null;
  copyByteLength: number | null;
  copyText: string | null;
  rawEntries: string[];
};

export type RetainedExportBundle = {
  path: string;
  exportedAtMs: number;
  complete: boolean;
  integrityIssues: RetainedExportIntegrityIssue[];
  records: RetainedExportRecord[];
};

// 1. 同步预览载荷（完整备份导出走 buildRetainedExportBundle 无损二进制 + 完整性校验）
export function retainedMaterialPayloadSync(
  r: RetainedUnrecoveredRecord
): RetainedExportRecord {
  const inlineB64 =
    r.inlineBytes !== undefined
      ? base64(r.inlineBytes)
      : (r.inlineBytesBase64 ?? null);
  const copyB64 =
    r.copyInlineBytes !== undefined
      ? base64(r.copyInlineBytes)
      : (r.copyInlineBase64 ?? null);
  return {
    path: r.path,
    txId: r.txId,
    sourceKind: r.sourceKind ?? null,
    recordedAtMs: r.recordedAtMs,
    deleted: r.deleted === true,
    unrecovered: r.unrecovered === true,
    copyPath: r.copyPath ?? null,
    kind: retainedRecordKind(r),
    confirmation: retainedConfirmationFor(r),
    inlineBytesBase64: inlineB64,
    inlineSha256: null,
    inlineByteLength:
      r.inlineBytes !== undefined
        ? r.inlineBytes.length
        : (r.inlineByteLength ?? base64ByteLength(r.inlineBytesBase64)),
    inlineText:
      r.inlineBytes !== undefined
        ? decodeUtf8Strict(r.inlineBytes)
        : decodeInlineFull(r.inlineBytesBase64),
    copyInlineBase64: copyB64,
    copySha256: null,
    copyByteLength:
      r.copyInlineBytes !== undefined
        ? r.copyInlineBytes.length
        : (r.copyByteLength ?? base64ByteLength(r.copyInlineBase64)),
    copyText:
      r.copyInlineBytes !== undefined
        ? decodeUtf8Strict(r.copyInlineBytes)
        : decodeInlineFull(r.copyInlineBase64),
    rawEntries: r.rawEntries ?? [],
  };
}

async function resolveRetainedSlot(args: {
  record: RetainedUnrecoveredRecord;
  recordIndex: number;
  role: "inline" | "copy";
  loadBytes?: (
    record: RetainedUnrecoveredRecord,
    role: "inline" | "copy"
  ) => Promise<Bytes | undefined>;
  issues: RetainedExportIntegrityIssue[];
}): Promise<{
  b64: string | null;
  digestSha256: string | null;
  byteLength: number | null;
  text: string | null;
}> {
  const { record, recordIndex, role, loadBytes, issues } = args;
  const rawBytesField =
    role === "inline" ? record.inlineBytes : record.copyInlineBytes;
  const b64Field =
    role === "inline" ? record.inlineBytesBase64 : record.copyInlineBase64;
  const bytesKey =
    role === "inline" ? record.inlineBytesKey : record.copyInlineBytesKey;
  const expectedLen =
    role === "inline" ? record.inlineByteLength : record.copyByteLength;
  const expectedDigest =
    role === "inline" ? record.inlineDigest : record.copyDigest;
  const declared =
    rawBytesField !== undefined ||
    b64Field !== undefined ||
    typeof bytesKey === "string";
  if (!declared) {
    return { b64: null, digestSha256: null, byteLength: null, text: null };
  }
  let raw: Bytes | undefined;
  let b64: string | undefined;
  if (rawBytesField !== undefined) {
    raw = rawBytesField;
    b64 = base64(raw);
  } else if (b64Field !== undefined) {
    try {
      raw = from64(b64Field);
      b64 = b64Field;
    } catch {
      issues.push({
        recordIndex,
        path: record.path,
        role,
        reason: "decode-error",
        detail: `记录 #${recordIndex + 1} (${role}) 的 base64 载荷损坏`,
      });
      return { b64: null, digestSha256: null, byteLength: null, text: null };
    }
  } else if (bytesKey) {
    raw = loadBytes ? await loadBytes(record, role) : undefined;
    if (raw === undefined) {
      issues.push({
        recordIndex,
        path: record.path,
        role,
        reason: "missing-sidecar",
        detail: `记录 #${recordIndex + 1} (${role}) 缺失本地旁键字节：${bytesKey}`,
      });
      return {
        b64: null,
        digestSha256: null,
        byteLength: expectedLen ?? null,
        text: null,
      };
    }
    b64 = base64(raw);
  }
  if (raw === undefined || b64 === undefined) {
    return { b64: null, digestSha256: null, byteLength: null, text: null };
  }
  if (expectedLen !== undefined && raw.length !== expectedLen) {
    issues.push({
      recordIndex,
      path: record.path,
      role,
      reason: "length-mismatch",
      detail: `记录 #${recordIndex + 1} (${role}) 长度不匹配：期望 ${expectedLen} 字节，实际 ${raw.length} 字节`,
    });
  }
  if (expectedDigest !== undefined) {
    const bytesFp = retainedBytesFingerprint(raw);
    const b64Fp = retainedFingerprint(b64);
    if (bytesFp !== expectedDigest && b64Fp !== expectedDigest) {
      issues.push({
        recordIndex,
        path: record.path,
        role,
        reason: "digest-mismatch",
        detail: `记录 #${recordIndex + 1} (${role}) 内容摘要不匹配`,
      });
    }
  }
  return {
    b64,
    digestSha256: await sha256(raw),
    byteLength: raw.length,
    text: decodeUtf8Strict(raw),
  };
}

export async function buildRetainedExportBundle(
  path: string,
  records: RetainedUnrecoveredRecord[],
  loadBytes?: (
    record: RetainedUnrecoveredRecord,
    role: "inline" | "copy"
  ) => Promise<Bytes | undefined>
): Promise<RetainedExportBundle> {
  const issues: RetainedExportIntegrityIssue[] = [];
  const out: RetainedExportRecord[] = [];
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    const base = retainedMaterialPayloadSync(r);
    const inlineSlot = await resolveRetainedSlot({
      record: r,
      recordIndex: i,
      role: "inline",
      loadBytes,
      issues,
    });
    const copySlot = await resolveRetainedSlot({
      record: r,
      recordIndex: i,
      role: "copy",
      loadBytes,
      issues,
    });
    out.push({
      ...base,
      inlineBytesBase64: inlineSlot.b64,
      inlineSha256: inlineSlot.digestSha256,
      inlineByteLength: inlineSlot.byteLength,
      inlineText: inlineSlot.text,
      copyInlineBase64: copySlot.b64,
      copySha256: copySlot.digestSha256,
      copyByteLength: copySlot.byteLength,
      copyText: copySlot.text,
    });
  }
  return {
    path,
    exportedAtMs: Date.now(),
    complete: issues.length === 0,
    integrityIssues: issues,
    records: out,
  };
}
