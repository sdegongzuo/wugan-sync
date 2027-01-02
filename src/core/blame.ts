import * as v from "valibot";

export const BLAME_FLAG_EDIT = 0;
export const BLAME_FLAG_MERGED = 1;
export const BLAME_FLAG_RESOLVED = 2;
export const BLAME_FLAG_CROSS_EPOCH = 3;
export const BLAME_FLAG_UNKNOWN = 4;

export type BlameFlag = 0 | 1 | 2 | 3 | 4;

export type BlameEvidence = "exact" | "estimated" | "unknown";

export const BLAME_MAX_PLAIN_SIZE = 1024 * 1024;
export const BLAME_MAX_LINES = 10000;
export const BLAME_MAX_ORIGINS = 1024;
export const BLAME_MAX_JSON_BYTES = 64 * 1024;
export const BLAME_ESTIMATE_MAX_DEPTH = 15;
export const BLAME_ESTIMATE_MAX_PLAIN_SIZE = 512 * 1024;

export type CompactOrigin =
  | [devIdx: number, seq: number, tsSec: number]
  | [devIdx: number, seq: number, tsSec: number, flag: BlameFlag]
  | [
      devIdx: number,
      seq: number,
      tsSec: number,
      flag: BlameFlag,
      mbDevIdx: number,
    ]
  | [
      devIdx: number,
      seq: number,
      tsSec: number,
      flag: BlameFlag,
      mbDevIdx: number,
      epochIdx: number,
    ];

export type LineOrigin = {
  deviceId: string;
  seq: number;
  tsSec: number;
  flag: BlameFlag;
  mergedBy?: string;
  epoch?: string;
};

export const UNKNOWN_ORIGIN: LineOrigin = {
  deviceId: "",
  seq: 0,
  tsSec: 0,
  flag: BLAME_FLAG_UNKNOWN,
};

const textEncoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return textEncoder.encode(text).length;
}

export function normalizeEol(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n/g, "\n") : text;
}

// 1. Unified line splitting shared across blame computation, schema lineCount, and CM6 doc.lines.
export function splitLines(text: string): string[] {
  return normalizeEol(text).split("\n");
}

export function isBlameTextPath(path: string): boolean {
  return path.toLowerCase().endsWith(".md");
}

const safeNonNeg = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const safeIndexOrUnknown = v.pipe(v.number(), v.safeInteger(), v.minValue(-1));
const flagSchema = v.union([
  v.literal(0),
  v.literal(1),
  v.literal(2),
  v.literal(3),
  v.literal(4),
]);

// 4. Order longest-first with strictTuple so Valibot never truncates 4/5/6-tuples to 3-tuples.
export const CompactOriginSchema = v.union([
  v.strictTuple([
    safeIndexOrUnknown,
    safeNonNeg,
    safeNonNeg,
    flagSchema,
    safeIndexOrUnknown,
    safeIndexOrUnknown,
  ]),
  v.strictTuple([
    safeIndexOrUnknown,
    safeNonNeg,
    safeNonNeg,
    flagSchema,
    safeIndexOrUnknown,
  ]),
  v.strictTuple([safeIndexOrUnknown, safeNonNeg, safeNonNeg, flagSchema]),
  v.strictTuple([safeIndexOrUnknown, safeNonNeg, safeNonNeg]),
]);

export const FileBlameRunsSchema = v.strictObject({
  lineCount: v.pipe(
    v.number(),
    v.safeInteger(),
    v.minValue(0),
    v.maxValue(BLAME_MAX_LINES)
  ),
  runs: v.array(safeNonNeg),
});
export type FileBlameRuns = v.InferOutput<typeof FileBlameRunsSchema>;

function validateOriginDict(
  origin: CompactOrigin,
  devCount: number,
  epochCount: number,
  allowZeroSeq: boolean
): boolean {
  const [devIdx, seq] = origin;
  const flag = origin[3] ?? BLAME_FLAG_EDIT;
  if (flag === BLAME_FLAG_UNKNOWN) {
    if (devIdx < -1 || devIdx >= devCount) return false;
  } else {
    if (devIdx < 0 || devIdx >= devCount) return false;
    if (!allowZeroSeq && seq < 1) return false;
  }
  if (origin.length >= 5) {
    const mbDevIdx = origin[4]!;
    if (mbDevIdx !== -1 && (mbDevIdx < 0 || mbDevIdx >= devCount)) return false;
  }
  if (flag === BLAME_FLAG_CROSS_EPOCH) {
    if (origin.length < 6) return false;
    const epochIdx = origin[5]!;
    if (epochIdx < 0 || epochIdx >= epochCount) return false;
  } else if (origin.length >= 6) {
    const epochIdx = origin[5]!;
    if (epochIdx !== -1 && (epochIdx < 0 || epochIdx >= epochCount))
      return false;
  }
  return true;
}

function validateFileRuns(entry: FileBlameRuns, originCount: number): boolean {
  const { lineCount, runs } = entry;
  if (runs.length % 2 !== 0) return false;
  let sum = 0;
  for (let i = 0; i < runs.length; i += 2) {
    const count = runs[i];
    const originIdx = runs[i + 1];
    if (count <= 0) return false;
    if (originIdx < 0 || originIdx >= originCount) return false;
    sum += count;
    if (sum > lineCount) return false;
  }
  return sum === lineCount;
}

export const CommitBlameSchema = v.pipe(
  v.strictObject({
    v: v.literal(1),
    devs: v.array(v.string()),
    epochs: v.optional(v.array(v.string())),
    origins: v.array(CompactOriginSchema),
    files: v.record(v.string(), FileBlameRunsSchema),
  }),
  v.check((blame) => {
    const devCount = blame.devs.length;
    const epochCount = blame.epochs?.length ?? 0;
    for (const origin of blame.origins) {
      if (!validateOriginDict(origin, devCount, epochCount, false))
        return false;
    }
    const originCount = blame.origins.length;
    for (const entry of Object.values(blame.files)) {
      if (!validateFileRuns(entry, originCount)) return false;
    }
    return true;
  })
);
export type CommitBlame = v.InferOutput<typeof CommitBlameSchema>;

export const CompactFileBlameSchema = v.pipe(
  v.strictObject({
    v: v.literal(1),
    devs: v.array(v.string()),
    epochs: v.optional(v.array(v.string())),
    origins: v.array(CompactOriginSchema),
    lineCount: v.pipe(
      v.number(),
      v.safeInteger(),
      v.minValue(0),
      v.maxValue(BLAME_MAX_LINES)
    ),
    runs: v.array(safeNonNeg),
  }),
  v.check((compact) => {
    const devCount = compact.devs.length;
    const epochCount = compact.epochs?.length ?? 0;
    for (const origin of compact.origins) {
      if (!validateOriginDict(origin, devCount, epochCount, true)) return false;
    }
    return validateFileRuns(
      { lineCount: compact.lineCount, runs: compact.runs },
      compact.origins.length
    );
  })
);
export type CompactFileBlame = v.InferOutput<typeof CompactFileBlameSchema>;

export function blamePathsMatchPutOps(
  ops: readonly { kind: string; path?: string }[],
  blame: CommitBlame
): boolean {
  const putPaths = new Set<string>();
  for (const op of ops) {
    if (op.kind === "put" && op.path !== undefined) putPaths.add(op.path);
  }
  for (const path of Object.keys(blame.files)) {
    if (!putPaths.has(path)) return false;
  }
  return true;
}

// 5. Shared read/write budget validation for both Commit.blame and Snapshot.blame payloads.
export function validateBlamePayload(
  raw: unknown,
  allowedPutPaths: ReadonlySet<string> | readonly string[],
  opts?: { maxJsonBytes?: number; maxOrigins?: number }
): { blame?: CommitBlame; warning?: string } {
  const parsed = v.safeParse(CommitBlameSchema, raw);
  if (!parsed.success) {
    return { warning: "Invalid blame schema or run invariants" };
  }
  const blame = parsed.output;
  const maxBytes = opts?.maxJsonBytes ?? BLAME_MAX_JSON_BYTES;
  const maxOrigins = opts?.maxOrigins ?? BLAME_MAX_ORIGINS;
  const allowed =
    allowedPutPaths instanceof Set ? allowedPutPaths : new Set(allowedPutPaths);
  for (const [path, entry] of Object.entries(blame.files)) {
    if (!allowed.has(path)) {
      return { warning: `Blame path not in allowed put paths: ${path}` };
    }
    const referenced = new Set<number>();
    for (let i = 1; i < entry.runs.length; i += 2) {
      referenced.add(entry.runs[i]);
    }
    if (referenced.size > maxOrigins) {
      return {
        warning: `Blame file exceeds max distinct origins (${referenced.size} > ${maxOrigins}): ${path}`,
      };
    }
  }
  const byteLen = utf8ByteLength(JSON.stringify(blame));
  if (byteLen > maxBytes) {
    return {
      warning: `Blame payload exceeds JSON byte budget (${byteLen} > ${maxBytes})`,
    };
  }
  return { blame };
}

export function isValidBlamePayload(
  raw: unknown,
  allowedPutPaths: ReadonlySet<string> | readonly string[],
  opts?: { maxJsonBytes?: number; maxOrigins?: number }
): boolean {
  return validateBlamePayload(raw, allowedPutPaths, opts).blame !== undefined;
}

export function sameOrigin(a: LineOrigin, b: LineOrigin): boolean {
  return (
    a.deviceId === b.deviceId &&
    a.seq === b.seq &&
    a.tsSec === b.tsSec &&
    a.flag === b.flag &&
    (a.mergedBy ?? "") === (b.mergedBy ?? "") &&
    (a.epoch ?? "") === (b.epoch ?? "")
  );
}

export function originKey(o: LineOrigin): string {
  return `${o.deviceId}\u0000${o.seq}\u0000${o.tsSec}\u0000${o.flag}\u0000${o.mergedBy ?? ""}\u0000${o.epoch ?? ""}`;
}

export function makeEditOrigin(
  deviceId: string,
  seq: number,
  createdAtMs: number
): LineOrigin {
  return {
    deviceId,
    seq,
    tsSec: Math.max(0, Math.floor(createdAtMs / 1000)),
    flag: BLAME_FLAG_EDIT,
  };
}

export function makeMergedOrigin(
  deviceId: string,
  seq: number,
  createdAtMs: number,
  mergedBy = deviceId
): LineOrigin {
  return {
    deviceId,
    seq,
    tsSec: Math.max(0, Math.floor(createdAtMs / 1000)),
    flag: BLAME_FLAG_MERGED,
    mergedBy,
  };
}

export function makeResolvedOrigin(
  deviceId: string,
  seq: number,
  createdAtMs: number,
  mergedBy = deviceId
): LineOrigin {
  return {
    deviceId,
    seq,
    tsSec: Math.max(0, Math.floor(createdAtMs / 1000)),
    flag: BLAME_FLAG_RESOLVED,
    mergedBy,
  };
}

export function fillZeroSeqSentinels(
  origins: readonly LineOrigin[],
  selfDeviceId: string,
  seq: number,
  createdAtMs: number
): LineOrigin[] {
  const tsSec = Math.max(0, Math.floor(createdAtMs / 1000));
  return origins.map((o) => {
    if (o.flag === BLAME_FLAG_UNKNOWN) return o;
    if (o.seq === 0 && o.deviceId === selfDeviceId) {
      return {
        ...o,
        seq,
        tsSec: o.tsSec > 0 ? o.tsSec : tsSec,
      };
    }
    return o;
  });
}

// 2. When a long-lived note exceeds 1024 distinct origins, fold the oldest batch into a single flag=4 entry.
export function foldOrigins(
  origins: readonly LineOrigin[],
  maxOrigins = BLAME_MAX_ORIGINS
): LineOrigin[] {
  const limit = Math.max(2, maxOrigins);
  const unique = new Map<string, LineOrigin>();
  for (const o of origins) {
    const key = originKey(o);
    if (!unique.has(key)) unique.set(key, o);
  }
  if (unique.size <= limit) return [...origins];
  const entries = [...unique.entries()].map(([key, o]) => ({
    key,
    o,
    unsaved: o.flag !== BLAME_FLAG_UNKNOWN && o.seq === 0,
    unknown: o.flag === BLAME_FLAG_UNKNOWN,
  }));
  const realEntries = entries.filter((e) => !e.unknown);
  realEntries.sort((a, b) => {
    if (a.unsaved !== b.unsaved) return a.unsaved ? -1 : 1;
    if (a.o.tsSec !== b.o.tsSec) return b.o.tsSec - a.o.tsSec;
    if (a.o.seq !== b.o.seq) return b.o.seq - a.o.seq;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  const keepCount = Math.max(0, limit - 1);
  const keepKeys = new Set(realEntries.slice(0, keepCount).map((e) => e.key));
  return origins.map((o) =>
    keepKeys.has(originKey(o)) ? o : { ...UNKNOWN_ORIGIN }
  );
}

class DictBuilder {
  readonly devs: string[] = [];
  readonly epochs: string[] = [];
  readonly origins: CompactOrigin[] = [];
  private devMap = new Map<string, number>();
  private epochMap = new Map<string, number>();
  private originMap = new Map<string, number>();

  devIdx(deviceId: string): number {
    if (!deviceId) return -1;
    let idx = this.devMap.get(deviceId);
    if (idx === undefined) {
      idx = this.devs.length;
      this.devs.push(deviceId);
      this.devMap.set(deviceId, idx);
    }
    return idx;
  }

  epochIdx(epoch: string | undefined): number {
    if (!epoch) return -1;
    let idx = this.epochMap.get(epoch);
    if (idx === undefined) {
      idx = this.epochs.length;
      this.epochs.push(epoch);
      this.epochMap.set(epoch, idx);
    }
    return idx;
  }

  originIdx(o: LineOrigin): number {
    const key = originKey(o);
    let idx = this.originMap.get(key);
    if (idx !== undefined) return idx;
    const dIdx =
      o.flag === BLAME_FLAG_UNKNOWN && !o.deviceId
        ? -1
        : this.devIdx(o.deviceId);
    const tsSec = Math.max(0, Math.floor(o.tsSec));
    const seq = Math.max(0, Math.floor(o.seq));
    let tuple: CompactOrigin;
    if (o.flag === BLAME_FLAG_CROSS_EPOCH) {
      const mbIdx = o.mergedBy ? this.devIdx(o.mergedBy) : -1;
      const eIdx = this.epochIdx(o.epoch ?? "1");
      tuple = [dIdx, seq, tsSec, o.flag, mbIdx, eIdx];
    } else if (o.mergedBy) {
      const mbIdx = this.devIdx(o.mergedBy);
      tuple = [dIdx, seq, tsSec, o.flag, mbIdx];
    } else if (o.flag !== BLAME_FLAG_EDIT) {
      tuple = [dIdx, seq, tsSec, o.flag];
    } else {
      tuple = [dIdx, seq, tsSec];
    }
    idx = this.origins.length;
    this.origins.push(tuple);
    this.originMap.set(key, idx);
    return idx;
  }

  encodeRuns(origins: readonly LineOrigin[]): FileBlameRuns {
    const runs: number[] = [];
    for (const o of origins) {
      const idx = this.originIdx(o);
      if (runs.length >= 2 && runs[runs.length - 1] === idx) {
        runs[runs.length - 2] += 1;
      } else {
        runs.push(1, idx);
      }
    }
    return { lineCount: origins.length, runs };
  }
}

export function encodeFileBlame(
  origins: readonly LineOrigin[],
  opts?: { allowZeroSeq?: boolean; maxOrigins?: number }
): CompactFileBlame {
  const folded = foldOrigins(origins, opts?.maxOrigins ?? BLAME_MAX_ORIGINS);
  const allowZero = opts?.allowZeroSeq === true;
  if (!allowZero) {
    for (const o of folded) {
      if (o.flag !== BLAME_FLAG_UNKNOWN && o.seq < 1) {
        throw new Error("Persisted blame origin cannot have seq === 0");
      }
    }
  }
  const dict = new DictBuilder();
  const entry = dict.encodeRuns(folded);
  return {
    v: 1,
    devs: dict.devs,
    ...(dict.epochs.length ? { epochs: dict.epochs } : {}),
    origins: dict.origins,
    lineCount: entry.lineCount,
    runs: entry.runs,
  };
}

function decodeOriginTuple(
  tuple: CompactOrigin,
  devs: readonly string[],
  epochs: readonly string[] | undefined
): LineOrigin | undefined {
  const [devIdx, seq, tsSec] = tuple;
  const flag = (tuple[3] ?? BLAME_FLAG_EDIT) as BlameFlag;
  let deviceId = "";
  if (devIdx === -1) {
    if (flag !== BLAME_FLAG_UNKNOWN) return undefined;
  } else if (devIdx >= 0 && devIdx < devs.length) {
    deviceId = devs[devIdx];
  } else {
    return undefined;
  }
  const out: LineOrigin = { deviceId, seq, tsSec, flag };
  if (tuple.length >= 5) {
    const mbIdx = tuple[4]!;
    if (mbIdx >= 0) {
      if (mbIdx >= devs.length) return undefined;
      out.mergedBy = devs[mbIdx];
    } else if (mbIdx !== -1) {
      return undefined;
    }
  }
  if (flag === BLAME_FLAG_CROSS_EPOCH) {
    if (tuple.length < 6 || !epochs) return undefined;
    const eIdx = tuple[5]!;
    if (eIdx < 0 || eIdx >= epochs.length) return undefined;
    out.epoch = epochs[eIdx];
  } else if (tuple.length >= 6) {
    const eIdx = tuple[5]!;
    if (eIdx >= 0) {
      if (!epochs || eIdx >= epochs.length) return undefined;
      out.epoch = epochs[eIdx];
    } else if (eIdx !== -1) {
      return undefined;
    }
  }
  return out;
}

export function decodeRuns(
  entry: FileBlameRuns,
  dict: {
    devs: readonly string[];
    epochs?: readonly string[];
    origins: readonly CompactOrigin[];
  }
): LineOrigin[] | undefined {
  if (entry.runs.length % 2 !== 0) return undefined;
  const decodedOrigins: LineOrigin[] = [];
  for (const tuple of dict.origins) {
    const parsed = decodeOriginTuple(tuple, dict.devs, dict.epochs);
    if (!parsed) return undefined;
    decodedOrigins.push(parsed);
  }
  const out: LineOrigin[] = [];
  for (let i = 0; i < entry.runs.length; i += 2) {
    const count = entry.runs[i];
    const idx = entry.runs[i + 1];
    if (count <= 0 || idx < 0 || idx >= decodedOrigins.length) return undefined;
    const origin = decodedOrigins[idx];
    for (let k = 0; k < count; k++) out.push(origin);
    if (out.length > entry.lineCount) return undefined;
  }
  if (out.length !== entry.lineCount) return undefined;
  return out;
}

export function decodeFileBlame(
  compact: CompactFileBlame
): LineOrigin[] | undefined {
  return decodeRuns(
    { lineCount: compact.lineCount, runs: compact.runs },
    compact
  );
}

export function extractFileBlame(
  commitBlame: CommitBlame,
  path: string
): CompactFileBlame | undefined {
  const entry = commitBlame.files[path];
  if (!entry) return undefined;
  const decoded = decodeRuns(entry, commitBlame);
  if (!decoded) return undefined;
  return encodeFileBlame(decoded, { allowZeroSeq: false });
}

function packCommitBlame(
  items: ReadonlyArray<{ path: string; origins: readonly LineOrigin[] }>
): CommitBlame {
  const dict = new DictBuilder();
  const files: Record<string, FileBlameRuns> = {};
  for (const item of items) {
    files[item.path] = dict.encodeRuns(item.origins);
  }
  return {
    v: 1,
    devs: dict.devs,
    ...(dict.epochs.length ? { epochs: dict.epochs } : {}),
    origins: dict.origins,
    files,
  };
}

// 3. Build Commit.blame with per-file origin folding and 64 KiB JSON budget trimming (most fragmented first).
export function buildCommitBlame(
  entries: ReadonlyArray<{ path: string; origins: readonly LineOrigin[] }>,
  opts?: { maxJsonBytes?: number; maxOrigins?: number }
): CommitBlame | undefined {
  const maxBytes = opts?.maxJsonBytes ?? BLAME_MAX_JSON_BYTES;
  const maxOrigins = opts?.maxOrigins ?? BLAME_MAX_ORIGINS;
  const active: Array<{
    path: string;
    origins: LineOrigin[];
    runCount: number;
  }> = [];
  for (const entry of entries) {
    if (entry.origins.length > BLAME_MAX_LINES) continue;
    const folded = foldOrigins(entry.origins, maxOrigins);
    if (folded.some((o) => o.flag !== BLAME_FLAG_UNKNOWN && o.seq < 1)) {
      continue;
    }
    let runCount = 0;
    let prevKey = "";
    for (const o of folded) {
      const k = originKey(o);
      if (runCount === 0 || k !== prevKey) {
        runCount++;
        prevKey = k;
      }
    }
    active.push({ path: entry.path, origins: folded, runCount });
  }
  if (!active.length) return undefined;
  while (active.length > 0) {
    const packed = packCommitBlame(active);
    if (utf8ByteLength(JSON.stringify(packed)) <= maxBytes) return packed;
    let dropIdx = 0;
    let worstScore = -1;
    for (let i = 0; i < active.length; i++) {
      const score = active[i].runCount;
      if (score > worstScore) {
        worstScore = score;
        dropIdx = i;
      }
    }
    active.splice(dropIdx, 1);
  }
  return undefined;
}
