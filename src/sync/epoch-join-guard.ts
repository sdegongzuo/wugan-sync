import type { BlobRef } from "../core/schema";
import type { Seen } from "../core/vector";
import type { StateStore } from "../local/state-store";

export const EPOCH_JOIN_BOX_META_KEY = "epochJoinTxBox";
export const EPOCH_JOIN_MARKER_META_KEY = "epochJoinMarker";
export const RETAINED_UNRECOVERED_META_KEY = "retainedUnrecoveredConflicts";
export const EPOCH_JOIN_RECEIPTS_META_KEY = "epochJoinReceipts";

export class EpochJoinInProgressError extends Error {
  constructor(
    message = "存在未完成的密钥纪元加入事务，须先完成 joinEpoch 恢复后才能进行普通同步"
  ) {
    super(message);
    this.name = "EpochJoinInProgressError";
  }
}

export class EpochJoinCorruptBoxError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EpochJoinCorruptBoxError";
  }
}

export type EpochJoinMarker = {
  txId: string;
  boxDataSha256: string;
  phase: "prepared" | "state-installed";
};

export type EpochJoinReceiptItem = {
  path: string;
  kind: "put" | "delete";
  plainSha256?: string;
};

export type EpochJoinReceipt = {
  txId: string;
  deviceId: string;
  seq: number;
  commitSha256: string;
  commitKey: string;
  items: EpochJoinReceiptItem[];
  recordedAtMs: number;
};

export type EpochJoinReceiptsMap = Record<
  string,
  Record<string, EpochJoinReceipt>
>;
export type RetainedUnrecoveredRecord = {
  path: string;
  txId: string;
  recordedAtMs: number;
  rawEntries: string[];
};

export function parseEpochJoinMarker(v: unknown): EpochJoinMarker | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "object")
    throw new EpochJoinCorruptBoxError("epochJoinMarker 结构损坏");
  const r = v as Record<string, unknown>;
  if (
    typeof r.txId !== "string" ||
    typeof r.boxDataSha256 !== "string" ||
    (r.phase !== "prepared" && r.phase !== "state-installed")
  )
    throw new EpochJoinCorruptBoxError("epochJoinMarker 字段无效");
  return { txId: r.txId, boxDataSha256: r.boxDataSha256, phase: r.phase };
}

export async function getEpochJoinMarker(
  state: StateStore
): Promise<EpochJoinMarker | null> {
  const raw = await state.getMeta<unknown>(EPOCH_JOIN_MARKER_META_KEY);
  if (raw === undefined || raw === null) return null;
  return parseEpochJoinMarker(raw);
}

export async function assertNoEpochJoinInProgress(
  state: StateStore
): Promise<void> {
  if ((await state.getMeta<unknown>(EPOCH_JOIN_MARKER_META_KEY)) != null)
    throw new EpochJoinInProgressError();
}

export function extractRetainedUnrecoveredPaths(v: unknown): Set<string> {
  const out = new Set<string>();
  if (Array.isArray(v)) {
    for (const item of v) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as { path?: unknown }).path === "string"
      )
        out.add((item as { path: string }).path);
    }
  }
  return out;
}

export async function getRetainedUnrecoveredPaths(
  state: StateStore
): Promise<Set<string>> {
  return extractRetainedUnrecoveredPaths(
    await state.getMeta<unknown>(RETAINED_UNRECOVERED_META_KEY)
  );
}

export type EpochJoinPermit = {
  txId: string;
  epochId: string;
  deviceId: string;
  fixedBaseBlobs?: Record<string, BlobRef | null>;
  fixedSeen?: Seen;
};
