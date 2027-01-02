import {
  BLAME_ESTIMATE_MAX_DEPTH,
  BLAME_ESTIMATE_MAX_PLAIN_SIZE,
  BLAME_FLAG_CROSS_EPOCH,
  BLAME_FLAG_UNKNOWN,
  BLAME_MAX_LINES,
  BLAME_MAX_PLAIN_SIZE,
  type BlameEvidence,
  buildCommitBlame,
  type CommitBlame,
  type CompactFileBlame,
  decodeFileBlame,
  encodeFileBlame,
  extractFileBlame,
  fillZeroSeqSentinels,
  foldOrigins,
  isBlameTextPath,
  type LineOrigin,
  makeEditOrigin,
  makeResolvedOrigin,
  splitLines,
  UNKNOWN_ORIGIN,
} from "../core/blame";
import { normalizeSyncPath } from "../core/path";
import { diffBlame } from "../core/patience-diff";
import type { Commit, Op, OutboxEntry } from "../core/schema";
import { unpackFile } from "../crypto/blob";
import {
  type Bytes,
  decode,
  gunzip,
  gzip,
  sha256,
  utf8,
} from "../crypto/bytes";
import {
  BLAME_STAGED_MAX_BYTES,
  type BlameCurRecord,
  type BlameStagedRecord,
  type BlameTxOp,
  blameCurKey,
  blameStagedKey,
} from "../local/state-store";
import { checkAbort } from "../remote/store";
import type { MergedLineSource } from "./conflict-resolver";
import type { SyncEngine } from "./engine";
import { type HistoryVersion, pathHistory, readVersion } from "./history";
import { type CommitRef, effectiveContentCommit } from "./logical-reduce";
import { blobKey, commitKey, readCommit, required } from "./protocol";

const L1_MAX_ENTRIES = 128;
const L1_MAX_BYTES = 4 * 1024 * 1024;

type L1Entry = {
  origins: LineOrigin[];
  blobSha256?: string;
  contentCommit?: CommitRef;
  estimated?: boolean;
  size: number;
};

class BlameL1Cache {
  private map = new Map<string, L1Entry>();
  private totalBytes = 0;

  get(key: string): L1Entry | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    this.map.delete(key);
    this.map.set(key, hit);
    return hit;
  }

  set(key: string, entry: L1Entry): void {
    if (entry.size > L1_MAX_BYTES) return;
    const prev = this.map.get(key);
    if (prev) {
      this.totalBytes -= prev.size;
      this.map.delete(key);
    }
    this.map.set(key, entry);
    this.totalBytes += entry.size;
    while (this.map.size > L1_MAX_ENTRIES || this.totalBytes > L1_MAX_BYTES) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      const val = this.map.get(oldest);
      if (val) this.totalBytes -= val.size;
      this.map.delete(oldest);
    }
  }

  delete(key: string): void {
    const prev = this.map.get(key);
    if (!prev) return;
    this.totalBytes -= prev.size;
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }
}

const l1Caches = new WeakMap<SyncEngine, BlameL1Cache>();

function getL1Cache(engine: SyncEngine): BlameL1Cache {
  let cache = l1Caches.get(engine);
  if (!cache) {
    cache = new BlameL1Cache();
    l1Caches.set(engine, cache);
  }
  return cache;
}

export type FoldedContentOrigin = {
  blobSha256: string;
  contentCommit: CommitRef;
  blame?: CompactFileBlame;
};

// 6. Track original put commit and blame across rename chains so folded pulls keep exact contentCommit.
export function trackFoldedContentOrigins(
  ordered: readonly Commit[],
  initialFiles: ReadonlyMap<
    string,
    {
      blob: { plainSha256: string };
      lastCommit: CommitRef;
      contentCommit?: CommitRef;
    }
  >
): Map<string, FoldedContentOrigin> {
  const byPath = new Map<string, FoldedContentOrigin>();
  for (const [p, row] of initialFiles) {
    byPath.set(p, {
      blobSha256: row.blob.plainSha256,
      contentCommit: { ...effectiveContentCommit(row) },
    });
  }
  for (const c of ordered) {
    const commitRef: CommitRef = {
      deviceId: c.deviceId,
      seq: c.seq,
      ...(c.createdAtMs !== undefined ? { createdAtMs: c.createdAtMs } : {}),
    };
    for (const op of c.ops) {
      if (op.kind === "put") {
        const compact = c.blame
          ? resolveBlameFromCommit(c, op.path, op.blob.plainSha256, op.path)
          : undefined;
        byPath.set(op.path, {
          blobSha256: op.blob.plainSha256,
          contentCommit: { ...commitRef, path: op.path },
          ...(compact ? { blame: compact } : {}),
        });
      } else if (op.kind === "rename") {
        const prev = byPath.get(op.from);
        byPath.delete(op.from);
        if (prev) byPath.set(op.to, prev);
      } else {
        byPath.delete(op.path);
      }
    }
  }
  return byPath;
}

export function clearBlameL1(engine: SyncEngine): void {
  l1Caches.get(engine)?.clear();
}

export function invalidateBlameL1Cur(engine: SyncEngine, path: string): void {
  const epochKey = engine.session.epochId ?? "1";
  getL1Cache(engine).delete(`${epochKey}:cur:${normalizeSyncPath(path).path}`);
}

export function isRecordLineBlameEnabled(engine: SyncEngine): boolean {
  return engine.recordLineBlame !== false;
}

function estimateOriginsSize(origins: readonly LineOrigin[]): number {
  return origins.length * 96 + 64;
}

function epochKeyOf(engine: SyncEngine): string {
  return engine.session.epochId ?? "1";
}

function l1CurKey(engine: SyncEngine, path: string): string {
  return `${epochKeyOf(engine)}:cur:${normalizeSyncPath(path).path}`;
}

function l1HistKey(
  engine: SyncEngine,
  deviceId: string,
  seq: number,
  path: string,
  estimated = false
): string {
  return `${epochKeyOf(engine)}:hist:${deviceId}:${String(seq).padStart(12, "0")}:${normalizeSyncPath(path).path}${estimated ? ":est" : ""}`;
}

export type ResolvedBlameResult = {
  origins: LineOrigin[];
  estimated: boolean;
  evidence: BlameEvidence;
  dirty?: boolean;
};

export function toCrossEpochOrigin(
  origin: LineOrigin,
  fromEpochLabel: string
): LineOrigin {
  if (origin.flag === BLAME_FLAG_UNKNOWN) {
    return { ...UNKNOWN_ORIGIN };
  }
  if (origin.flag === BLAME_FLAG_CROSS_EPOCH) {
    return { ...origin };
  }
  return {
    ...origin,
    flag: BLAME_FLAG_CROSS_EPOCH,
    epoch: origin.epoch ?? fromEpochLabel,
  };
}

// 7. Build self-contained blameOps from a verified snapshot's optional blame payload.
export function buildSnapshotBlameCurOps(
  snapshot: {
    blame?: CommitBlame;
    files: readonly {
      path: string;
      blob: { plainSha256: string };
      lastCommit: CommitRef;
      contentCommit?: CommitRef;
    }[];
  },
  installedFiles: readonly {
    path: string;
    blob: { plainSha256: string };
    lastCommit: CommitRef;
    contentCommit?: CommitRef;
  }[],
  lineCountsByPath?: ReadonlyMap<string, number>
): BlameTxOp[] {
  if (!snapshot.blame) return [];
  const snapByPath = new Map(snapshot.files.map((f) => [f.path, f]));
  const ops: BlameTxOp[] = [];
  for (const row of installedFiles) {
    if (!isBlameTextPath(row.path)) continue;
    const snapRow = snapByPath.get(row.path);
    if (!snapRow) continue;
    if (snapRow.blob.plainSha256 !== row.blob.plainSha256) continue;
    if (
      snapRow.lastCommit.deviceId !== row.lastCommit.deviceId ||
      snapRow.lastCommit.seq !== row.lastCommit.seq
    ) {
      continue;
    }
    const compact = extractFileBlame(snapshot.blame, row.path);
    if (!compact) continue;
    const expectedLines = lineCountsByPath?.get(row.path);
    if (expectedLines !== undefined && compact.lineCount !== expectedLines) {
      continue;
    }
    const cc = effectiveContentCommit(row);
    ops.push({
      kind: "put",
      key: blameCurKey(row.path),
      value: {
        blobSha256: row.blob.plainSha256,
        contentCommit: { ...cc, ...(cc.path ? {} : { path: row.path }) },
        blame: compact,
      },
    });
  }
  return ops;
}

export function buildBlameCurOpsFromMap(
  blameMap: ReadonlyMap<string, BlameCurRecord>,
  installedFiles: readonly {
    path: string;
    blob: { plainSha256: string };
    lastCommit: CommitRef;
    contentCommit?: CommitRef;
  }[],
  lineCountsByPath?: ReadonlyMap<string, number>
): BlameTxOp[] {
  const ops: BlameTxOp[] = [];
  for (const row of installedFiles) {
    if (!isBlameTextPath(row.path)) continue;
    const entry = blameMap.get(row.path);
    if (!entry) continue;
    if (entry.blobSha256 !== row.blob.plainSha256) continue;
    const expectedLines = lineCountsByPath?.get(row.path);
    if (
      expectedLines !== undefined &&
      entry.blame.lineCount !== expectedLines
    ) {
      continue;
    }
    const cc = row.contentCommit ?? entry.contentCommit;
    ops.push({
      kind: "put",
      key: blameCurKey(row.path),
      value: {
        blobSha256: row.blob.plainSha256,
        contentCommit: { ...cc, ...(cc.path ? {} : { path: row.path }) },
        blame: entry.blame,
      },
    });
  }
  return ops;
}

export async function buildStagedBlameRecord(
  text: string,
  plainSha256: string,
  origins: readonly LineOrigin[],
  updatedAtMs = Date.now()
): Promise<BlameStagedRecord> {
  const compact = encodeFileBlame(origins, { allowZeroSeq: true });
  let textGz: Bytes | undefined;
  try {
    const gz = await gzip(utf8(text));
    const jsonSize = JSON.stringify(compact).length;
    if (jsonSize + gz.byteLength <= BLAME_STAGED_MAX_BYTES) {
      textGz = new Uint8Array(gz);
    }
  } catch {}
  return {
    plainSha256,
    blame: compact,
    ...(textGz ? { textGz } : {}),
    updatedAtMs,
  };
}

export async function stageFileBlame(
  engine: SyncEngine,
  path: string,
  text: string,
  plainSha256: string,
  origins: readonly LineOrigin[]
): Promise<void> {
  if (!isRecordLineBlameEnabled(engine)) return;
  if (!isBlameTextPath(path) || origins.length > BLAME_MAX_LINES) return;
  if (origins.length !== splitLines(text).length) return;
  try {
    const record = await buildStagedBlameRecord(text, plainSha256, origins);
    await engine.state.putBlameStaged(path, record);
  } catch {}
}

export async function stageResolutionBlame(
  engine: SyncEngine,
  path: string,
  actionKind: "keep-current" | "take-other" | "concat" | "custom",
  args: {
    nextText: string;
    nextSha256: string;
    currentText?: string;
    currentOrigins?: LineOrigin[];
    otherText?: string;
    otherOrigins?: LineOrigin[];
    nowMs: number;
  }
): Promise<void> {
  if (!isRecordLineBlameEnabled(engine)) return;
  if (!isBlameTextPath(path)) return;
  const resolvedOrigin = makeResolvedOrigin(
    engine.deviceId,
    0,
    args.nowMs,
    engine.deviceId
  );
  const nextLines = splitLines(args.nextText);
  if (nextLines.length > BLAME_MAX_LINES) return;
  let origins: LineOrigin[] | undefined;
  if (actionKind === "keep-current") {
    if (args.currentOrigins?.length === nextLines.length) {
      origins = args.currentOrigins;
    }
  } else if (actionKind === "take-other") {
    if (args.otherOrigins?.length === nextLines.length) {
      origins = args.otherOrigins;
    }
  } else if (actionKind === "concat") {
    const first = (args.currentText ?? "").replace(/\n+$/, "");
    const second = (args.otherText ?? "").replace(/^\n+/, "");
    const firstLines = first ? splitLines(first) : [];
    const secondLines = second ? splitLines(second) : [];
    const curBase =
      args.currentOrigins?.length === splitLines(args.currentText ?? "").length
        ? args.currentOrigins
        : undefined;
    const othBase =
      args.otherOrigins?.length === splitLines(args.otherText ?? "").length
        ? args.otherOrigins
        : undefined;
    if (curBase || othBase) {
      const out: LineOrigin[] = [];
      for (let i = 0; i < firstLines.length; i++) {
        out.push(curBase?.[i] ?? { ...UNKNOWN_ORIGIN });
      }
      if (first && second) out.push(resolvedOrigin);
      const secondTrimOffset =
        (args.otherText ?? "").length -
        (args.otherText ?? "").replace(/^\n+/, "").length;
      const offsetLines = secondTrimOffset
        ? splitLines((args.otherText ?? "").slice(0, secondTrimOffset)).length -
          1
        : 0;
      for (let i = 0; i < secondLines.length; i++) {
        out.push(othBase?.[offsetLines + i] ?? { ...UNKNOWN_ORIGIN });
      }
      if (out.length === nextLines.length) origins = out;
    }
  } else {
    const baseText = args.currentText ?? "";
    const baseOrigins = args.currentOrigins;
    if (baseOrigins && baseOrigins.length === splitLines(baseText).length) {
      origins = diffBlame(baseText, baseOrigins, args.nextText, resolvedOrigin);
    } else if (
      args.otherText !== undefined &&
      args.otherOrigins &&
      args.otherOrigins.length === splitLines(args.otherText).length
    ) {
      origins = diffBlame(
        args.otherText,
        args.otherOrigins,
        args.nextText,
        resolvedOrigin
      );
    } else {
      origins = nextLines.map(() => resolvedOrigin);
    }
  }
  if (origins && origins.length === nextLines.length) {
    await stageFileBlame(engine, path, args.nextText, args.nextSha256, origins);
  }
}

export function resolveMergedOrigins(args: {
  mergedText: string;
  sources: readonly MergedLineSource[];
  localOrigins?: readonly LineOrigin[];
  remoteOrigins?: readonly LineOrigin[];
  baseOrigins?: readonly LineOrigin[];
  mergeOrigin: LineOrigin;
  crossEpoch?: { localEpoch: string; baseEpoch?: string };
}): LineOrigin[] | undefined {
  const lineCount = splitLines(args.mergedText).length;
  if (args.sources.length !== lineCount) return undefined;
  if (
    !args.crossEpoch &&
    !args.localOrigins &&
    !args.remoteOrigins &&
    !args.baseOrigins
  ) {
    return undefined;
  }
  if (args.crossEpoch && !args.remoteOrigins && !args.localOrigins) {
    return undefined;
  }
  const wrapCrossEpoch = (
    origin: LineOrigin | undefined,
    epoch: string
  ): LineOrigin => {
    if (!origin || origin.flag === BLAME_FLAG_UNKNOWN) {
      return { ...UNKNOWN_ORIGIN };
    }
    if (origin.flag === BLAME_FLAG_CROSS_EPOCH) {
      return origin;
    }
    return {
      ...origin,
      flag: BLAME_FLAG_CROSS_EPOCH,
      epoch: origin.epoch ?? epoch,
    };
  };
  const out = new Array<LineOrigin>(lineCount);
  for (let i = 0; i < lineCount; i++) {
    const src = args.sources[i];
    if (src.kind === "merged") {
      out[i] = args.mergeOrigin;
    } else if (src.kind === "local") {
      const origin = args.localOrigins?.[src.line];
      out[i] = args.crossEpoch
        ? wrapCrossEpoch(origin, args.crossEpoch.localEpoch)
        : (origin ?? { ...UNKNOWN_ORIGIN });
    } else if (src.kind === "remote") {
      const origin = args.remoteOrigins?.[src.line];
      out[i] = origin ?? { ...UNKNOWN_ORIGIN };
    } else {
      const origin = args.baseOrigins?.[src.line];
      out[i] = args.crossEpoch
        ? wrapCrossEpoch(
            origin,
            args.crossEpoch.baseEpoch ?? args.crossEpoch.localEpoch
          )
        : (origin ?? { ...UNKNOWN_ORIGIN });
    }
  }
  return out;
}

async function fetchCommitWithOptionalTimeout(
  engine: SyncEngine,
  deviceId: string,
  seq: number,
  opts?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<Commit | undefined> {
  const key = commitKey(deviceId, seq, engine.session.epochId);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const controller =
    opts?.timeoutMs !== undefined ? new AbortController() : undefined;
  const onAbort = () => controller?.abort();
  if (controller && opts?.signal) {
    if (opts.signal.aborted) return undefined;
    opts.signal.addEventListener("abort", onAbort, { once: true });
  }
  const signal = controller ? controller.signal : opts?.signal;
  if (controller && opts?.timeoutMs !== undefined) {
    timeoutId = setTimeout(() => controller.abort(), opts.timeoutMs);
  }
  try {
    const bytes = await required(engine.remote, key, signal);
    return await readCommit(engine.session, bytes, deviceId, seq);
  } catch (err) {
    if (opts?.signal?.aborted) throw err;
    return undefined;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    if (controller && opts?.signal) {
      opts.signal.removeEventListener("abort", onAbort);
    }
  }
}

function resolveBlameEntryFromCommit(
  commit: { blame?: CommitBlame; ops?: readonly Op[] },
  lookupPath: string,
  expectedPlainSha256?: string,
  contentCommitPath?: string
): { compact: CompactFileBlame; resolvedPath: string } | undefined {
  if (!commit.blame) return undefined;
  const targetPutPath = contentCommitPath ?? lookupPath;
  if (commit.ops) {
    // 4. Legacy fallback without contentCommit.path: require a strictly unique matching put digest
    //    before accepting any path match so identical-digest multi-file commits cannot collide.
    if (contentCommitPath === undefined && expectedPlainSha256 !== undefined) {
      const matches = commit.ops.filter(
        (op): op is Extract<Op, { kind: "put" }> =>
          op.kind === "put" && op.blob.plainSha256 === expectedPlainSha256
      );
      if (matches.length !== 1) return undefined;
      const matched = matches[0];
      const compact = extractFileBlame(commit.blame, matched.path);
      return compact ? { compact, resolvedPath: matched.path } : undefined;
    }
    const directPut = commit.ops.find(
      (op): op is Extract<Op, { kind: "put" }> =>
        op.kind === "put" && op.path === targetPutPath
    );
    if (!directPut) return undefined;
    if (
      expectedPlainSha256 !== undefined &&
      directPut.blob.plainSha256 !== expectedPlainSha256
    ) {
      return undefined;
    }
    const compact = extractFileBlame(commit.blame, directPut.path);
    return compact ? { compact, resolvedPath: directPut.path } : undefined;
  }
  if (expectedPlainSha256 !== undefined) return undefined;
  const compact = extractFileBlame(commit.blame, targetPutPath);
  return compact ? { compact, resolvedPath: targetPutPath } : undefined;
}

export function resolveBlameFromCommit(
  commit: { blame?: CommitBlame; ops?: readonly Op[] },
  lookupPath: string,
  expectedPlainSha256?: string,
  contentCommitPath?: string
): CompactFileBlame | undefined {
  return resolveBlameEntryFromCommit(
    commit,
    lookupPath,
    expectedPlainSha256,
    contentCommitPath
  )?.compact;
}

export async function loadCommitBlame(
  engine: SyncEngine,
  deviceId: string,
  seq: number,
  path: string,
  opts?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    expectedPlainSha256?: string;
    contentCommitPath?: string;
    allowEstimated?: boolean;
    preloadedCommit?: { blame?: CommitBlame; ops?: readonly Op[] };
  }
): Promise<ResolvedBlameResult | undefined> {
  const normalizedLookup = normalizeSyncPath(path).path;
  const normalizedContentPath =
    opts?.contentCommitPath !== undefined
      ? normalizeSyncPath(opts.contentCommitPath).path
      : undefined;
  const cachePath = normalizedContentPath ?? normalizedLookup;
  const allowEstimated = opts?.allowEstimated === true;
  const epochKey = epochKeyOf(engine);
  const exactKey = l1HistKey(engine, deviceId, seq, cachePath, false);
  const estKey = l1HistKey(engine, deviceId, seq, cachePath, true);
  const l1Exact = getL1Cache(engine).get(exactKey);
  if (l1Exact && !l1Exact.estimated) {
    return { origins: l1Exact.origins, estimated: false, evidence: "exact" };
  }
  const cached = await engine.state.getBlameHist(
    epochKey,
    deviceId,
    seq,
    cachePath
  );
  if (cached && !cached.estimated) {
    const decoded = decodeFileBlame(cached.blame);
    if (decoded) {
      getL1Cache(engine).set(exactKey, {
        origins: decoded,
        estimated: false,
        size: estimateOriginsSize(decoded),
      });
      return { origins: decoded, estimated: false, evidence: "exact" };
    }
  }
  const commit = opts?.preloadedCommit
    ? opts.preloadedCommit
    : await fetchCommitWithOptionalTimeout(engine, deviceId, seq, opts);
  if (commit?.blame) {
    const resolved = resolveBlameEntryFromCommit(
      commit,
      normalizedLookup,
      opts?.expectedPlainSha256,
      normalizedContentPath
    );
    if (resolved) {
      const decoded = decodeFileBlame(resolved.compact);
      if (decoded) {
        const resolvedExactKey = l1HistKey(
          engine,
          deviceId,
          seq,
          resolved.resolvedPath,
          false
        );
        await engine.state
          .putBlameHist(
            epochKey,
            deviceId,
            seq,
            resolved.resolvedPath,
            resolved.compact,
            false
          )
          .catch(() => undefined);
        getL1Cache(engine).set(resolvedExactKey, {
          origins: decoded,
          estimated: false,
          size: estimateOriginsSize(decoded),
        });
        return { origins: decoded, estimated: false, evidence: "exact" };
      }
    }
  }
  if (allowEstimated) {
    const l1Est = getL1Cache(engine).get(estKey);
    if (l1Est?.estimated) {
      return {
        origins: l1Est.origins,
        estimated: true,
        evidence: "estimated",
      };
    }
    if (cached?.estimated) {
      const decoded = decodeFileBlame(cached.blame);
      if (decoded) {
        getL1Cache(engine).set(estKey, {
          origins: decoded,
          estimated: true,
          size: estimateOriginsSize(decoded),
        });
        return { origins: decoded, estimated: true, evidence: "estimated" };
      }
    }
  }
  return undefined;
}

export async function readCurrentBlame(
  engine: SyncEngine,
  path: string,
  opts?: {
    diskText?: string;
    diskSha256?: string;
    signal?: AbortSignal;
    offlineOnly?: boolean;
  }
): Promise<ResolvedBlameResult | undefined> {
  const normalized = normalizeSyncPath(path).path;
  if (!isBlameTextPath(normalized)) return undefined;
  const row = engine.state.files.get(normalized);
  const diskText = opts?.diskText;
  const diskSha =
    opts?.diskSha256 ??
    (diskText !== undefined ? await sha256(utf8(diskText)) : undefined);
  const diskLines = diskText !== undefined ? splitLines(diskText) : undefined;

  const staged = await engine.state.getBlameStaged(normalized);
  if (staged && diskSha && staged.plainSha256 === diskSha) {
    const origins = decodeFileBlame(staged.blame);
    if (origins && (!diskLines || origins.length === diskLines.length)) {
      return { origins, estimated: false, evidence: "exact", dirty: true };
    }
  }

  let curOrigins: LineOrigin[] | undefined;
  let curBlobSha: string | undefined;

  const curL1Key = l1CurKey(engine, normalized);
  const l1Hit = getL1Cache(engine).get(curL1Key);
  if (
    l1Hit &&
    !l1Hit.estimated &&
    (!row || l1Hit.blobSha256 === row.blob.plainSha256)
  ) {
    curOrigins = l1Hit.origins;
    curBlobSha = l1Hit.blobSha256;
  } else {
    const curRec = await engine.state.getBlameCur(normalized);
    if (curRec && (!row || curRec.blobSha256 === row.blob.plainSha256)) {
      const decoded = decodeFileBlame(curRec.blame);
      if (decoded) {
        curOrigins = decoded;
        curBlobSha = curRec.blobSha256;
        getL1Cache(engine).set(curL1Key, {
          origins: decoded,
          blobSha256: curRec.blobSha256,
          contentCommit: curRec.contentCommit,
          size: estimateOriginsSize(decoded),
        });
      }
    }
  }

  if (!curOrigins && row && !opts?.offlineOnly) {
    const cc = effectiveContentCommit(row);
    const loaded = await loadCommitBlame(
      engine,
      cc.deviceId,
      cc.seq,
      normalized,
      {
        signal: opts?.signal,
        expectedPlainSha256: row.blob.plainSha256,
        ...(cc.path !== undefined ? { contentCommitPath: cc.path } : {}),
        allowEstimated: false,
      }
    );
    if (loaded && !loaded.estimated) {
      curOrigins = loaded.origins;
      curBlobSha = row.blob.plainSha256;
      try {
        const compact = encodeFileBlame(loaded.origins, {
          allowZeroSeq: false,
        });
        await engine.state.putBlameCur(normalized, {
          blobSha256: row.blob.plainSha256,
          contentCommit: { ...cc },
          blame: compact,
        });
        getL1Cache(engine).set(curL1Key, {
          origins: loaded.origins,
          blobSha256: row.blob.plainSha256,
          contentCommit: { ...cc },
          size: estimateOriginsSize(loaded.origins),
        });
      } catch {}
    }
  }

  if (diskText !== undefined && diskLines) {
    const unsavedOrigin = makeEditOrigin(engine.deviceId, 0, Date.now());
    if (staged?.textGz && diskSha !== staged.plainSha256) {
      try {
        const stagedText = decode(await gunzip(staged.textGz));
        const stagedOrigins = decodeFileBlame(staged.blame);
        if (
          stagedOrigins &&
          stagedOrigins.length === splitLines(stagedText).length
        ) {
          return {
            origins: diffBlame(
              stagedText,
              stagedOrigins,
              diskText,
              unsavedOrigin
            ),
            estimated: false,
            evidence: "exact",
            dirty: true,
          };
        }
      } catch {}
    }
    if (curOrigins && curBlobSha && diskSha && diskSha === curBlobSha) {
      if (curOrigins.length === diskLines.length) {
        return {
          origins: curOrigins,
          estimated: false,
          evidence: "exact",
          dirty: false,
        };
      }
      return undefined;
    }
    if (
      curOrigins &&
      row &&
      row.blob.kind === "single" &&
      curBlobSha === row.blob.plainSha256
    ) {
      try {
        const baseText = await engine.state.readText(row.blob.blobId);
        if (
          baseText !== undefined &&
          curOrigins.length === splitLines(baseText).length
        ) {
          return {
            origins: diffBlame(baseText, curOrigins, diskText, unsavedOrigin),
            estimated: false,
            evidence: "exact",
            dirty: true,
          };
        }
      } catch {}
    }
    // Never return stale cur blame merely because lineCount matches when content hash differs and no baseline text exists.
    return undefined;
  }

  if (!curOrigins) return undefined;
  return {
    origins: curOrigins,
    estimated: false,
    evidence: "exact",
    dirty: false,
  };
}

export async function readVersionBlame(
  engine: SyncEngine,
  version: HistoryVersion,
  opts?: {
    signal?: AbortSignal;
    timeoutMs?: number;
    versions?: HistoryVersion[];
    allowEstimated?: boolean;
  }
): Promise<ResolvedBlameResult | undefined> {
  if (!isBlameTextPath(version.path)) return undefined;
  if (version.kind === "delete") return undefined;
  if (version.kind === "rename") {
    // 1. Follow history backwards from a rename event to the latest matching put version with 0 extra computation.
    const versions =
      opts?.versions ?? (await pathHistory(engine, version.path, opts?.signal));
    const idx = versions.findIndex(
      (v) =>
        v.deviceId === version.deviceId &&
        v.seq === version.seq &&
        v.path === version.path &&
        v.kind === "rename"
    );
    if (idx >= 0) {
      for (let i = idx + 1; i < versions.length; i++) {
        const prev = versions[i];
        if (prev.kind !== "put") continue;
        if (
          version.blob &&
          prev.blob &&
          prev.blob.plainSha256 !== version.blob.plainSha256
        ) {
          continue;
        }
        return loadCommitBlame(engine, prev.deviceId, prev.seq, prev.path, {
          signal: opts?.signal,
          timeoutMs: opts?.timeoutMs,
          expectedPlainSha256:
            version.blob?.plainSha256 ?? prev.blob?.plainSha256,
          contentCommitPath: prev.path,
          allowEstimated: opts?.allowEstimated,
        });
      }
    }
    return undefined;
  }
  return loadCommitBlame(engine, version.deviceId, version.seq, version.path, {
    signal: opts?.signal,
    timeoutMs: opts?.timeoutMs,
    expectedPlainSha256: version.blob?.plainSha256,
    contentCommitPath: version.path,
    allowEstimated: opts?.allowEstimated,
  });
}

export type ComputeCommitBlameResult = {
  blame?: CommitBlame;
  blameOps: BlameTxOp[];
  l1Updates: Array<{ path: string; record: BlameCurRecord }>;
};

export async function computeCommitBlame(
  engine: SyncEngine,
  row: OutboxEntry,
  ops: readonly Op[],
  sourcesMap?: ReadonlyMap<string, Bytes>,
  signal?: AbortSignal
): Promise<ComputeCommitBlameResult> {
  const empty: ComputeCommitBlameResult = {
    blameOps: [],
    l1Updates: [],
  };
  if (!isRecordLineBlameEnabled(engine)) {
    return empty;
  }
  const { state, deviceId, disk } = engine;
  const entries: Array<{ path: string; origins: LineOrigin[] }> = [];
  const putOpMap = new Map<string, Extract<Op, { kind: "put" }>>();

  for (const op of ops) {
    if (op.kind === "delete" || op.kind === "rename") {
      continue;
    }
    if (!isBlameTextPath(op.path) || op.blob.plainSize > BLAME_MAX_PLAIN_SIZE) {
      continue;
    }
    putOpMap.set(op.path, op);

    let sourceBytes: Bytes | undefined = sourcesMap?.get(op.path);
    let text: string | undefined;
    if (sourceBytes) {
      try {
        text = decode(sourceBytes);
      } catch {
        continue;
      }
    } else if (op.blob.kind === "single") {
      text = await state.readText(op.blob.blobId);
    }
    if (text === undefined && disk.read) {
      try {
        const diskRead = await disk.read(op.path);
        if (diskRead && (await sha256(diskRead.data)) === op.blob.plainSha256) {
          sourceBytes = diskRead.data;
          text = decode(sourceBytes);
        }
      } catch {}
    }
    if (text === undefined) {
      continue;
    }

    const lines = splitLines(text);
    if (lines.length > BLAME_MAX_LINES) {
      continue;
    }

    const currentOrigin = makeEditOrigin(deviceId, row.seq, row.createdAtMs);
    let origins: LineOrigin[] | undefined;

    const staged = await state.getBlameStaged(op.path);
    if (staged) {
      if (staged.plainSha256 === op.blob.plainSha256) {
        const decoded = decodeFileBlame(staged.blame);
        if (decoded && decoded.length === lines.length) {
          origins = decoded;
        }
      } else if (staged.textGz) {
        try {
          const stagedText = decode(await gunzip(staged.textGz));
          const decoded = decodeFileBlame(staged.blame);
          if (decoded && decoded.length === splitLines(stagedText).length) {
            origins = diffBlame(stagedText, decoded, text, currentOrigin);
          }
        } catch {}
      }
    }

    if (!origins && op.baseBlob) {
      const cur = await state.getBlameCur(op.path);
      let baseOrigins: LineOrigin[] | undefined;
      if (cur && cur.blobSha256 === op.baseBlob.plainSha256) {
        baseOrigins = decodeFileBlame(cur.blame);
      } else {
        const prior = state.files.get(op.path);
        if (prior && prior.blob.plainSha256 === op.baseBlob.plainSha256) {
          const cc = effectiveContentCommit(prior);
          const fetched = await loadCommitBlame(
            engine,
            cc.deviceId,
            cc.seq,
            op.path,
            {
              signal,
              timeoutMs: 2000,
              expectedPlainSha256: op.baseBlob.plainSha256,
              ...(cc.path !== undefined ? { contentCommitPath: cc.path } : {}),
              allowEstimated: false,
            }
          );
          if (fetched && !fetched.estimated) {
            baseOrigins = fetched.origins;
          }
        }
      }
      let baseText: string | undefined;
      if (op.baseBlob.kind === "single") {
        baseText = await state.readText(op.baseBlob.blobId);
      }
      // 8. When textBaseCache misses (e.g. right after joinEpoch clears E1 cache or LRU eviction),
      //    fetch op.baseBlob so exact old-epoch blame still diffs cleanly onto the new commit.
      if (
        baseText === undefined &&
        baseOrigins &&
        op.baseBlob.plainSize <= BLAME_MAX_PLAIN_SIZE
      ) {
        const timeoutCtrl = new AbortController();
        const onAbort = () => timeoutCtrl.abort();
        if (signal?.aborted) {
          timeoutCtrl.abort();
        } else {
          signal?.addEventListener("abort", onAbort, { once: true });
        }
        const timer = setTimeout(() => timeoutCtrl.abort(), 2000);
        try {
          const baseBytes = await unpackFile(
            engine.session.keys,
            engine.session.vaultId,
            op.baseBlob,
            (hash, chunk) =>
              required(
                engine.remote,
                blobKey(hash, engine.session.epochId),
                timeoutCtrl.signal,
                undefined,
                chunk
              ),
            engine.chunkWidth,
            engine.session.epochId
          );
          if ((await sha256(baseBytes)) === op.baseBlob.plainSha256) {
            baseText = decode(baseBytes);
            if (op.baseBlob.kind === "single") {
              try {
                await state.cacheText(op.path, op.baseBlob.blobId, baseText);
              } catch {}
            }
          }
        } catch {
        } finally {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
        }
      }
      if (baseText !== undefined) {
        const baseLinesLen = splitLines(baseText).length;
        if (baseOrigins && baseOrigins.length === baseLinesLen) {
          origins = diffBlame(baseText, baseOrigins, text, currentOrigin);
        } else if (!baseOrigins) {
          // 5. Bootstrap pre-blame notes cleanly: unchanged lines become unknown (flag=4), edits belong to current commit.
          const unknownBase = Array.from(
            { length: baseLinesLen },
            () => UNKNOWN_ORIGIN
          );
          origins = diffBlame(baseText, unknownBase, text, currentOrigin);
        }
      }
    } else if (!origins && !op.baseBlob) {
      origins = lines.map(() => currentOrigin);
    }

    if (!origins || origins.length !== lines.length) {
      continue;
    }

    const filled = fillZeroSeqSentinels(
      origins,
      deviceId,
      row.seq,
      row.createdAtMs
    );
    const folded = foldOrigins(filled);
    entries.push({ path: op.path, origins: folded });
  }

  const blame = buildCommitBlame(entries);
  const blameOps: BlameTxOp[] = [];
  const l1Updates: Array<{ path: string; record: BlameCurRecord }> = [];

  for (const op of ops) {
    if (op.kind === "delete") {
      blameOps.push(
        { kind: "delete", key: blameCurKey(op.path) },
        { kind: "delete", key: blameStagedKey(op.path) }
      );
      continue;
    }
    if (op.kind === "rename") {
      blameOps.push({ kind: "renameCur", from: op.from, to: op.to });
      continue;
    }
    blameOps.push({ kind: "delete", key: blameStagedKey(op.path) });
    const putOp = putOpMap.get(op.path);
    if (!putOp || !blame?.files[op.path]) {
      // 2. If skipped or trimmed by the 64 KiB budget, clear stale cur:<path> rather than leaving mismatched blame.
      blameOps.push({ kind: "delete", key: blameCurKey(op.path) });
      continue;
    }
    const compact = extractFileBlame(blame, op.path);
    if (!compact) {
      blameOps.push({ kind: "delete", key: blameCurKey(op.path) });
      continue;
    }
    const record: BlameCurRecord = {
      blobSha256: putOp.blob.plainSha256,
      contentCommit: {
        deviceId,
        seq: row.seq,
        createdAtMs: row.createdAtMs,
        path: op.path,
      },
      blame: compact,
    };
    blameOps.push({ kind: "put", key: blameCurKey(op.path), value: record });
    l1Updates.push({ path: op.path, record });
  }

  return {
    ...(blame ? { blame } : {}),
    blameOps,
    l1Updates,
  };
}

export function applyBlameOpsToL1(
  engine: SyncEngine,
  ops: readonly BlameTxOp[]
): void {
  if (!ops.length) return;
  const cache = getL1Cache(engine);
  const epochKey = epochKeyOf(engine);
  for (const op of ops) {
    if (op.kind === "delete") {
      if (op.key.startsWith("cur:")) {
        cache.delete(`${epochKey}:${op.key}`);
      }
    } else if (op.kind === "renameCur") {
      const fromKey = `${epochKey}:${blameCurKey(op.from)}`;
      const toKey = `${epochKey}:${blameCurKey(op.to)}`;
      if (fromKey === toKey) continue;
      const hit = cache.get(fromKey);
      cache.delete(fromKey);
      if (hit) cache.set(toKey, hit);
    } else if (op.kind === "put" && op.key.startsWith("cur:")) {
      const record = op.value as BlameCurRecord;
      const decoded = decodeFileBlame(record.blame);
      if (!decoded) continue;
      cache.set(`${epochKey}:${op.key}`, {
        origins: decoded,
        blobSha256: record.blobSha256,
        contentCommit: record.contentCommit,
        size: estimateOriginsSize(decoded),
      });
    }
  }
}

export async function resolveLocalOriginsForMerge(
  engine: SyncEngine,
  path: string,
  actualText: string,
  actualSha256: string,
  baseText: string | undefined,
  baseSha256: string | undefined
): Promise<LineOrigin[] | undefined> {
  const normalized = normalizeSyncPath(path).path;
  const actualLines = splitLines(actualText);
  const staged = await engine.state.getBlameStaged(normalized);
  if (staged && staged.plainSha256 === actualSha256) {
    const decoded = decodeFileBlame(staged.blame);
    if (decoded && decoded.length === actualLines.length) return decoded;
  }
  const cur = await engine.state.getBlameCur(normalized);
  if (cur) {
    const decoded = decodeFileBlame(cur.blame);
    if (decoded) {
      if (
        cur.blobSha256 === actualSha256 &&
        decoded.length === actualLines.length
      ) {
        return decoded;
      }
      if (
        baseText !== undefined &&
        baseSha256 !== undefined &&
        cur.blobSha256 === baseSha256 &&
        decoded.length === splitLines(baseText).length
      ) {
        const unsaved = makeEditOrigin(engine.deviceId, 0, Date.now());
        return diffBlame(baseText, decoded, actualText, unsaved);
      }
    }
  }
  return undefined;
}

// 3. Explicit on-demand estimation for pre-blame history: follow baseBlob lineage up to 15 steps.
export async function estimateVersionBlame(
  engine: SyncEngine,
  path: string,
  targetVersion: HistoryVersion,
  opts?: {
    signal?: AbortSignal;
    maxDepth?: number;
    versions?: HistoryVersion[];
    onProgress?: (done: number, total: number) => void;
  }
): Promise<ResolvedBlameResult | undefined> {
  const normalized = normalizeSyncPath(path).path;
  if (!isBlameTextPath(normalized)) return undefined;
  const maxDepth = Math.max(1, opts?.maxDepth ?? BLAME_ESTIMATE_MAX_DEPTH);
  const versions =
    opts?.versions ?? (await pathHistory(engine, normalized, opts?.signal));
  const putVersions = versions.filter(
    (v) =>
      v.kind === "put" &&
      v.blob !== undefined &&
      v.blob.plainSize <= BLAME_ESTIMATE_MAX_PLAIN_SIZE
  );
  const targetIdx = putVersions.findIndex(
    (v) =>
      v.deviceId === targetVersion.deviceId &&
      v.seq === targetVersion.seq &&
      v.path === targetVersion.path
  );
  if (targetIdx < 0) return undefined;

  const commitCache = new Map<string, Commit | undefined>();
  const getCommit = async (v: HistoryVersion): Promise<Commit | undefined> => {
    const ck = `${v.deviceId}:${v.seq}`;
    if (commitCache.has(ck)) return commitCache.get(ck);
    const c = await fetchCommitWithOptionalTimeout(engine, v.deviceId, v.seq, {
      signal: opts?.signal,
    });
    commitCache.set(ck, c);
    return c;
  };

  const chain: Array<{ version: HistoryVersion; commit?: Commit }> = [];
  let cursor = putVersions[targetIdx];
  let cursorIdx = targetIdx;
  let anchorOrigins: LineOrigin[] | undefined;

  for (let step = 0; step < maxDepth; step++) {
    checkAbort(opts?.signal);
    opts?.onProgress?.(step + 1, maxDepth);
    const commit = await getCommit(cursor);
    if (step > 0 && commit?.blame) {
      const compact = resolveBlameFromCommit(
        commit,
        cursor.path,
        cursor.blob?.plainSha256,
        cursor.path
      );
      if (compact) {
        const decoded = decodeFileBlame(compact);
        if (decoded) {
          anchorOrigins = decoded;
          chain.push({ version: cursor, commit });
          break;
        }
      }
    }
    chain.push({ version: cursor, commit });
    const putOp = commit?.ops.find(
      (op): op is Extract<Op, { kind: "put" }> =>
        op.kind === "put" && op.path === cursor.path
    );
    const baseSha = putOp?.baseBlob?.plainSha256;
    if (!baseSha) break;

    let parentIdx = -1;
    for (let i = cursorIdx + 1; i < putVersions.length; i++) {
      if (putVersions[i].blob?.plainSha256 === baseSha) {
        parentIdx = i;
        break;
      }
    }
    if (parentIdx < 0 && cursorIdx + 1 < putVersions.length) {
      parentIdx = cursorIdx + 1;
    }
    if (parentIdx < 0) break;
    cursorIdx = parentIdx;
    cursor = putVersions[parentIdx];
  }

  if (!chain.length) return undefined;
  const oldest = chain[chain.length - 1];
  const loadText = async (v: HistoryVersion): Promise<string | undefined> => {
    if (!v.blob) return undefined;
    try {
      const bytes = await readVersion(engine, v.blob, opts?.signal);
      return decode(bytes);
    } catch {
      return undefined;
    }
  };
  let prevText = await loadText(oldest.version);
  if (prevText === undefined) return undefined;
  let origins: LineOrigin[];
  if (anchorOrigins && anchorOrigins.length === splitLines(prevText).length) {
    origins = anchorOrigins;
  } else {
    const oldestOrigin = makeEditOrigin(
      oldest.version.deviceId,
      oldest.version.seq,
      oldest.version.createdAtMs
    );
    origins = splitLines(prevText).map(() => oldestOrigin);
  }

  for (let i = chain.length - 2; i >= 0; i--) {
    checkAbort(opts?.signal);
    const step = chain[i];
    const nextText = await loadText(step.version);
    if (nextText === undefined) return undefined;
    const stepOrigin = makeEditOrigin(
      step.version.deviceId,
      step.version.seq,
      step.version.createdAtMs
    );
    origins = diffBlame(prevText, origins, nextText, stepOrigin);
    prevText = nextText;
  }

  const compact = encodeFileBlame(origins, { allowZeroSeq: false });
  await engine.state
    .putBlameHist(
      epochKeyOf(engine),
      targetVersion.deviceId,
      targetVersion.seq,
      normalized,
      compact,
      true
    )
    .catch(() => undefined);
  getL1Cache(engine).set(
    l1HistKey(
      engine,
      targetVersion.deviceId,
      targetVersion.seq,
      normalized,
      true
    ),
    {
      origins,
      estimated: true,
      size: estimateOriginsSize(origins),
    }
  );
  return { origins, estimated: true, evidence: "estimated" };
}

export async function readVersionBytesForBlame(
  engine: SyncEngine,
  blob: {
    kind: "single" | "chunked";
    plainSha256: string;
    plainSize: number;
  } & Record<string, unknown>,
  signal?: AbortSignal
): Promise<Bytes | undefined> {
  if (blob.plainSize > BLAME_MAX_PLAIN_SIZE) return undefined;
  try {
    return await unpackFile(
      engine.session.keys,
      engine.session.vaultId,
      blob as never,
      (hash, chunk) =>
        required(
          engine.remote,
          blobKey(hash, engine.session.epochId),
          signal,
          undefined,
          chunk
        ),
      engine.chunkWidth,
      engine.session.epochId
    );
  } catch {
    return undefined;
  }
}
