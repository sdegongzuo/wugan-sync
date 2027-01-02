import { normalizeSyncPath } from "../core/path";
import type {
  Commit,
  ConflictEntry,
  ConflictVersion,
  Op,
} from "../core/schema";
import type { Seen } from "../core/vector";
import { unpackFile } from "../crypto/blob";
import { type Bytes, randomUUID, sha256 } from "../crypto/bytes";
import {
  type CaseAliases,
  type ConflictInlineBytes,
  PULL_CURSOR,
  PULL_PLAN,
  type StateStore,
} from "../local/state-store";
import { checkAbort } from "../remote/store";
import type { AdmissionState } from "./admission";
import { conflictId, decodeBytesBase64 } from "./conflicts";
import type { Disk, SyncEngine } from "./engine";
import {
  assertDurableHeldPaths,
  isDurableHeldConflict,
  RETAINED_UNRECOVERED_META_KEY as RETAINED,
  type RetainedUnrecoveredRecord,
} from "./epoch-join-guard";
import { materializationOrigin } from "./epoch-materialization";
import { blobKey, paths, required } from "./protocol";

type Batch = Parameters<StateStore["commit"]>[0];
type PendingItem = NonNullable<Batch["pending"]>[number];
type Local = { data: Bytes; mtimeMs: number };
type Edge = { path: string; before: string | null; target: string | null };
type Step = { op: Op; edges: Edge[]; merged?: Bytes };
type Plan = {
  id: string;
  vaultId: string;
  epochId?: string;
  root?: string;
  frontier: Seen;
  deviceId: string;
  seq: number;
  before: Seen;
  batch: Batch;
  steps: Step[];
};
type Cursor = {
  id: string;
  next: number;
  started: boolean;
  protected: string[];
};
type FileRowInput = NonNullable<Batch["files"]>[number];
export type PullPlanAdvancePrior = {
  path: string;
  plainSha256: string;
  blob: FileRowInput["blob"];
  mtimeMs: number;
  lastCommit: FileRowInput["lastCommit"];
};
export type PullPlanCleanAlign = {
  expectedLocalSha256: string | null;
  targetSha256: string;
};
export type PullPlanTakeover = {
  planId: string;
  conflicts: ConflictEntry[];
  conflictInlineBytes: Record<string, ConflictInlineBytes>;
  pending: PendingItem[];
  caseAliases?: CaseAliases;
  heldPaths: Set<string>;
  retained: RetainedUnrecoveredRecord[];
  advancePrior: Map<string, PullPlanAdvancePrior | null>;
  cleanAlignToTarget: Map<string, PullPlanCleanAlign>;
};
const digest = async (f?: Local | null) => (f ? sha256(f.data) : null);
const covers = (a: Seen, b: Seen) =>
  Object.entries(b).every(([d, n]) => (a[d] ?? 0) >= n);

// 25-1 先在覆盖层规划整个提交，包含改名两端、冲突副本、文本合并的实际输出。普通远端内容只持久化 BlobRef。
export class PullWrites {
  private readonly staged = new Map<string, Local | null>();
  private readonly folded = new Map<
    string,
    { path: string; value: Local | null }
  >();
  private readonly steps: Step[] = [];
  readonly disk: Disk;
  constructor(
    private readonly engine: SyncEngine,
    private readonly frontier: Seen,
    private readonly trigger: Commit
  ) {
    const base = engine.disk;
    const foldKey = (p: string) => normalizeSyncPath(p).foldPath;
    const setStaged = (p: string, value: Local | null) => {
      this.staged.set(p, value);
      this.folded.set(foldKey(p), { path: p, value });
    };
    const read = async (p: string) => {
      if (this.staged.has(p)) return this.staged.get(p) ?? null;
      const folded = this.folded.get(foldKey(p));
      if (folded) return folded.value;
      return (await base.read?.(p)) ?? null;
    };
    this.disk = {
      read,
      ignored: base.ignored?.bind(base),
      exceedsLimit: base.exceedsLimit?.bind(base),
      size: base.size
        ? async (p) =>
            this.staged.has(p) || this.folded.has(foldKey(p))
              ? ((await read(p))?.data.length ?? null)
              : await base.size!(p)
        : undefined,
      apply: async (op, data, expected) => {
        if (!base.read) throw Error("拉取物化需要可靠的磁盘读取");
        const path = paths(op)[0],
          local = await read(path),
          before = await digest(local);
        if (expected !== undefined && expected !== before)
          throw Error("Local file changed");
        if (op.kind === "rename") {
          const sameFold = foldKey(op.from) === foldKey(op.to);
          const dst = await read(op.to);
          if (!local || (dst && !sameFold)) throw Error("重命名前像已变化");
          this.steps.push({
            op,
            edges: [
              { path, before, target: null },
              { path: op.to, before: null, target: before },
            ],
          });
          if (!sameFold) {
            this.staged.set(path, null);
            this.folded.set(foldKey(path), { path, value: null });
          } else this.staged.set(path, null);
          setStaged(op.to, local);
        } else {
          if (op.kind === "put" && !data) throw Error("缺少物化内容");
          const target = data ? await sha256(data) : null;
          this.steps.push({
            op,
            edges: [{ path, before, target }],
            ...(op.kind === "put" && target !== op.blob.plainSha256
              ? { merged: data }
              : {}),
          });
          setStaged(
            path,
            op.kind === "put" && data ? { data, mtimeMs: op.mtimeMs } : null
          );
        }
      },
    };
  }
  async commit(batch: Batch, signal?: AbortSignal) {
    const { state, session } = this.engine;
    this.engine.assertWriteLeaseActive?.(signal);
    if (!this.steps.length) return state.commit(batch);
    if (await state.getMeta(PULL_PLAN)) throw Error("未完成的拉取物化尚未恢复");
    const plan: Plan = {
      id: randomUUID(),
      vaultId: session.vaultId,
      epochId: session.epochId,
      root: session.rootRecordSha256,
      frontier: this.frontier,
      deviceId: this.trigger.deviceId,
      seq: this.trigger.seq,
      before: (await state.getSeen()) ?? {},
      steps: this.steps,
      batch,
    };
    const cursor: Cursor = {
      id: plan.id,
      next: 0,
      started: false,
      protected: [],
    };
    const records = state.getRetainedUnrecovered();
    for (const path of this.staged.keys())
      records.push({
        path,
        txId: plan.id,
        recordedAtMs: Date.now(),
        sourceKind: "pull-write-v1",
        rawEntries: [
          JSON.stringify({
            epoch: plan.epochId,
            deviceId: plan.deviceId,
            seq: plan.seq,
            edges: plan.steps.flatMap((s) =>
              s.edges.filter((e) => e.path === path)
            ),
          }),
        ],
      });
    await state.commit({
      metaPut: {
        [PULL_PLAN]: plan,
        [PULL_CURSOR]: cursor,
        [RETAINED]: records,
      },
    });
    await execute(this.engine, plan, cursor, signal, this.staged);
  }
}

export async function recoverPull(
  engine: SyncEngine,
  admission: Pick<AdmissionState, "admittedSeq">,
  signal?: AbortSignal
) {
  const { state, session } = engine;
  const plan = await state.getMeta<Plan>(PULL_PLAN);
  if (!plan) return;
  const cursor = await state.getMeta<Cursor>(PULL_CURSOR);
  const seen = (await state.getSeen()) ?? {};
  if (
    !cursor ||
    cursor.id !== plan.id ||
    cursor.next > plan.steps.length ||
    session.vaultId !== plan.vaultId ||
    session.epochId !== plan.epochId ||
    session.rootRecordSha256 !== plan.root ||
    !covers(admission.admittedSeq, plan.frontier) ||
    !covers(seen, plan.before) ||
    !covers(plan.before, seen)
  )
    throw Error("原拉取物化计划与已认证前沿不匹配，保留现场");
  await execute(engine, plan, cursor, signal);
}

// 25-2 重放只接受原前像或已证明的目标。阶段不明、用户编辑或缺盘时保全关联路径，不再次授权。
async function execute(
  engine: SyncEngine,
  plan: Plan,
  cursor: Cursor,
  signal?: AbortSignal,
  cache?: Map<string, Local | null>
) {
  const { state, disk, session } = engine;
  if (!disk.read) throw Error("无法核验拉取物化");
  const held = new Set(cursor.protected);
  const save = async () => {
    cursor.protected = [...held];
    await state.commit({ metaPut: { [PULL_CURSOR]: cursor } });
  };
  const actual = async (p: string) =>
    disk.ignored?.(p) ? undefined : await digest(await disk.read!(p));
  const expected = new Map<string, string | null>();
  for (const [i, step] of plan.steps.entries()) {
    const { op, edges } = step;
    for (const edge of edges) {
      if (edge.target !== null) {
        const fold = normalizeSyncPath(edge.path).foldPath;
        for (const [prevPath, prevTarget] of expected) {
          if (
            !held.has(prevPath) &&
            prevPath !== edge.path &&
            normalizeSyncPath(prevPath).foldPath === fold &&
            prevTarget === null
          )
            expected.delete(prevPath);
        }
      }
      expected.set(edge.path, edge.target);
    }
    if (i < cursor.next) continue;
    checkAbort(signal);
    const observations = await Promise.all(edges.map((e) => actual(e.path)));
    const match = (field: "before" | "target") =>
      edges.every((e, k) => observations[k] === e[field]);
    const protect = () => {
      for (const e of edges) held.add(e.path);
    };
    const finished = cursor.started && match("target");
    if (edges.some((e) => held.has(e.path))) protect();
    else if (
      !finished &&
      (!match("before") ||
        (cursor.started && op.kind === "put" && edges[0].before === null))
    )
      protect();
    else if (!finished) {
      let data: Bytes | undefined;
      if (op.kind === "put") {
        const cached = cache?.get(op.path);
        data =
          step.merged ??
          (cached && (await sha256(cached.data)) === edges[0].target
            ? cached.data
            : await unpackFile(
                session.keys,
                session.vaultId,
                op.blob,
                (hash, chunk) =>
                  required(
                    engine.remote,
                    blobKey(hash, session.epochId),
                    signal,
                    undefined,
                    chunk
                  ),
                engine.chunkWidth,
                session.epochId
              ));
        if ((await sha256(data)) !== edges[0].target)
          throw Error("物化目标摘要不匹配");
      }
      cursor.started = true;
      await save();
      checkAbort(signal);
      await disk.apply(op, data, edges[0].before);
      for (const edge of edges)
        if ((await actual(edge.path)) !== edge.target) protect();
    }
    cursor.started = false;
    cursor.next = i + 1;
    await save();
  }
  const batch = plan.batch;
  const existing = state.getRetainedUnrecovered();
  const records: RetainedUnrecoveredRecord[] = existing.filter(
    (r) => r.txId !== plan.id
  );
  for (const [path, target] of expected) {
    const ignored = disk.ignored?.(path);
    const local = ignored ? null : await disk.read(path);
    const hash = await digest(local);
    if (
      !held.has(path) &&
      !ignored &&
      materializationOrigin(null, target, hash, true) === "target"
    )
      continue;
    held.add(path);
    const record = existing.find((r) => r.path === path && r.txId === plan.id);
    if (!record) throw Error("物化写前记录丢失");
    records.push({
      ...record,
      sourceKind: "uncertain-materialization",
      deleted: !ignored && !local,
      ...(local ? { inlineBytes: local.data } : {}),
    });
    const seenMerged = new Set<string>();
    for (const [stepIndex, step] of plan.steps.entries()) {
      if (!step.merged || !step.edges.some((e) => e.path === path)) continue;
      const bytes = toBytes(step.merged);
      if (!bytes) throw Error("拉取物化合并字节损坏");
      const mSha = await sha256(bytes);
      const remoteSha =
        step.op.kind === "put" ? step.op.blob.plainSha256 : null;
      if (mSha === hash || mSha === remoteSha || seenMerged.has(mSha)) continue;
      seenMerged.add(mSha);
      records.push({
        path,
        txId: plan.id,
        recordedAtMs: Date.now(),
        sourceKind: "pull-write-merged",
        inlineBytes: bytes,
        unrecovered: false,
        rawEntries: [
          JSON.stringify({
            planId: plan.id,
            epoch: plan.epochId ?? null,
            deviceId: plan.deviceId,
            seq: plan.seq,
            stepIndex,
            plainSha256: mSha,
            plainSize: bytes.byteLength,
          }),
        ],
      });
    }
    const row = batch.files?.find((f) => f.path === path);
    if (
      row &&
      local &&
      hash &&
      hash !== target &&
      !batch.conflicts?.some((c) => c.path === path && c.mode === "local-held")
    ) {
      batch.conflicts ??= [];
      batch.conflicts.push({
        id: conflictId(path, row.lastCommit.deviceId, "edit"),
        path,
        kind: "edit",
        mode: "local-held",
        current: {
          deviceId: engine.deviceId,
          createdAtMs: local.mtimeMs,
          plainSha256: hash,
          plainSize: local.data.length,
        },
        other: {
          ...row.lastCommit,
          createdAtMs: row.lastCommit.createdAtMs ?? row.mtimeMs,
          blob: row.blob,
          plainSha256: row.blob.plainSha256,
          plainSize: row.blob.plainSize,
        },
        detectedAtMs: Date.now(),
      });
    }
  }
  if (held.size && batch.pending?.length) {
    const kept: PendingItem[] = [];
    for (const p of batch.pending) {
      const touched = [
        ...new Set(paths(p.op).map((x) => normalizeSyncPath(x).path)),
      ];
      if (touched.some((x) => held.has(x))) {
        const raw = JSON.stringify(p);
        for (const tp of touched) {
          const alreadyExpected = expected.has(tp);
          const tpIgnored = !alreadyExpected && disk.ignored?.(tp) === true;
          const tpLocal =
            !alreadyExpected && !tpIgnored ? await disk.read(tp) : null;
          records.push({
            path: tp,
            txId: plan.id,
            recordedAtMs: Date.now(),
            sourceKind: "pull-write-pending",
            ...(!alreadyExpected
              ? {
                  deleted: !tpIgnored && !tpLocal,
                  ...(tpLocal ? { inlineBytes: tpLocal.data } : {}),
                }
              : {}),
            unrecovered: false,
            rawEntries: [raw],
          });
        }
      } else kept.push(p);
    }
    batch.pending = kept;
  }
  // 27-2 同纪元清除 PULL_PLAN/PULL_CURSOR 前强制校验逐路径终态不变量，禁止空壳 held 丢失。
  assertDurableHeldPaths({
    heldPaths: held,
    retained: records,
    conflicts: [...state.getConflicts(), ...(batch.conflicts ?? [])],
    extraDurablePaths: (batch.pending ?? []).flatMap((p) => paths(p.op)),
    context: "拉取物化提交违反终态不变量",
  });
  checkAbort(signal);
  engine.assertWriteLeaseActive?.(signal);
  await state.commit({
    ...batch,
    metaPut: { ...batch.metaPut, [RETAINED]: records },
    metaDelete: [PULL_PLAN, PULL_CURSOR],
  });
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function toBytes(v: unknown): Bytes | null {
  if (v instanceof Uint8Array) return v as Bytes;
  if (ArrayBuffer.isView(v))
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength) as Bytes;
  return null;
}

function isValidHashOrNull(v: unknown): v is string | null {
  return v === null || (typeof v === "string" && /^[0-9a-f]{64}$/.test(v));
}

function conflictSignature(entry: ConflictEntry, path: string): string {
  return JSON.stringify([
    path,
    entry.kind,
    entry.mode,
    entry.current.deviceId,
    entry.current.seq ?? null,
    entry.current.plainSha256,
    entry.current.inlineBase64 ?? "",
    entry.other.deviceId,
    entry.other.seq ?? null,
    entry.other.plainSha256,
    entry.other.inlineBase64 ?? "",
    entry.baseBlob?.epochId ?? null,
    entry.baseBlob?.plainSha256 ?? null,
    entry.baseVersion?.deviceId ?? "",
    entry.baseVersion?.seq ?? null,
    entry.baseVersion?.plainSha256 ?? "",
    entry.baseVersion?.inlineBase64 ?? "",
  ]);
}

function validatePullPlanAndCursor(
  rawPlan: unknown,
  rawCursor: unknown,
  vaultId: string,
  source?: {
    vaultId: string;
    epochId: string | null;
    rootRecordSha256: string | null;
  }
): { plan: Plan; cursor: Cursor } {
  if (!isPlainObject(rawPlan) || !isPlainObject(rawCursor))
    throw Error("未完成的拉取物化计划或游标损坏，已保留现场");
  const plan = rawPlan as unknown as Plan;
  const cursor = rawCursor as unknown as Cursor;
  if (
    typeof plan.id !== "string" ||
    !plan.id ||
    plan.vaultId !== vaultId ||
    !isPlainObject(plan.batch) ||
    !isPlainObject(plan.before) ||
    !isPlainObject(plan.frontier) ||
    !Array.isArray(plan.steps)
  )
    throw Error("未完成的拉取物化计划结构或仓库标识无效，已保留现场");
  if (
    cursor.id !== plan.id ||
    typeof cursor.next !== "number" ||
    !Number.isSafeInteger(cursor.next) ||
    cursor.next < 0 ||
    cursor.next > plan.steps.length ||
    typeof cursor.started !== "boolean" ||
    !Array.isArray(cursor.protected) ||
    cursor.protected.some((p) => typeof p !== "string")
  )
    throw Error("未完成的拉取物化游标与计划不匹配，已保留现场");
  if (source) {
    if (
      plan.vaultId !== source.vaultId ||
      (plan.epochId ?? null) !== source.epochId ||
      (plan.root !== undefined &&
        source.rootRecordSha256 !== null &&
        plan.root !== source.rootRecordSha256)
    )
      throw Error("未完成的拉取物化计划与本机来源纪元不匹配，已保留现场");
  }
  if (
    plan.batch.conflicts !== undefined &&
    !Array.isArray(plan.batch.conflicts)
  )
    throw Error("拉取物化计划冲突清单损坏，已保留现场");
  if (plan.batch.pending !== undefined && !Array.isArray(plan.batch.pending))
    throw Error("拉取物化计划待办清单损坏，已保留现场");
  for (const step of plan.steps) {
    if (
      !isPlainObject(step) ||
      !isPlainObject(step.op) ||
      !Array.isArray(step.edges)
    )
      throw Error("拉取物化计划步骤损坏，已保留现场");
    for (const edge of step.edges) {
      if (
        !isPlainObject(edge) ||
        typeof edge.path !== "string" ||
        !edge.path ||
        !isValidHashOrNull(edge.before) ||
        !isValidHashOrNull(edge.target)
      )
        throw Error("拉取物化计划路径边损坏，已保留现场");
    }
  }
  return { plan, cursor };
}

// 26-1 跨纪元接管未完成的拉取物化计划：清除旧计划前必须验证并完整接管全部唯一材料。
export async function takeoverPullPlanForJoin(args: {
  state: StateStore;
  disk: Pick<Disk, "read" | "ignored">;
  vaultId: string;
  source?: {
    vaultId: string;
    epochId: string | null;
    rootRecordSha256: string | null;
  };
  rRows: Record<string, { blob: { plainSha256: string } }>;
  existingConflicts: ConflictEntry[];
  nowMs?: number;
}): Promise<PullPlanTakeover | null> {
  const { state, disk, vaultId, source, rRows, existingConflicts } = args;
  const rawPlan = await state.getMeta<unknown>(PULL_PLAN);
  const rawCursor = await state.getMeta<unknown>(PULL_CURSOR);
  if (rawPlan == null && rawCursor == null) return null;
  if (rawPlan == null || rawCursor == null)
    throw Error("未完成的拉取物化计划与游标缺一，已保留现场");
  const { plan, cursor } = validatePullPlanAndCursor(
    rawPlan,
    rawCursor,
    vaultId,
    source
  );
  const nowMs = args.nowMs ?? Date.now();
  const heldPaths = new Set<string>();
  const retained: RetainedUnrecoveredRecord[] = [];
  const conflicts: ConflictEntry[] = [];
  const pending: PendingItem[] = [];
  const advancePrior = new Map<string, PullPlanAdvancePrior | null>();
  const cleanAlignToTarget = new Map<string, PullPlanCleanAlign>();

  type PathSummary = {
    firstBefore: string | null;
    finalTarget: string | null;
    lastStepIndex: number;
    edges: Edge[];
  };
  const summary = new Map<string, PathSummary>();
  for (const [i, step] of plan.steps.entries()) {
    for (const edge of step.edges) {
      const path = normalizeSyncPath(edge.path).path;
      const cur = summary.get(path);
      if (cur) {
        cur.finalTarget = edge.target;
        cur.lastStepIndex = i;
        cur.edges.push(edge);
      } else {
        summary.set(path, {
          firstBefore: edge.before,
          finalTarget: edge.target,
          lastStepIndex: i,
          edges: [edge],
        });
      }
    }
  }
  const protectedPaths = new Set(
    cursor.protected.map((p) => normalizeSyncPath(p).path)
  );
  const pathObs = new Map<
    string,
    {
      applied: boolean;
      ignored: boolean;
      local: Local | null;
      curSha: string | null;
      origin: ReturnType<typeof materializationOrigin>;
      isProtected: boolean;
    }
  >();
  for (const [path, info] of summary) {
    const applied =
      info.lastStepIndex < cursor.next ||
      (info.lastStepIndex === cursor.next && cursor.started);
    const ignored = disk.ignored?.(path) === true;
    const local = ignored ? null : ((await disk.read?.(path)) ?? null);
    const curSha = local ? await sha256(local.data) : null;
    const origin = ignored
      ? "unknown"
      : materializationOrigin(
          info.firstBefore,
          info.finalTarget,
          curSha,
          applied
        );
    pathObs.set(path, {
      applied,
      ignored,
      local,
      curSha,
      origin,
      isProtected: protectedPaths.has(path),
    });
  }

  const existingById = new Map<string, ConflictEntry>();
  for (const c of existingConflicts) existingById.set(c.id, c);
  const reusedConflicts: ConflictEntry[] = [];
  const conflictInlineBytes: Record<string, ConflictInlineBytes> = {};

  // 26-2 接管 plan.batch.conflicts 中所有冲突及其内联字节（如 rename-target 唯一未上传 L）。
  // 27-4 仅 local-held 冲突或含内联字节落盘 retained 的冲突才进入 heldPaths；普通无内联 converged 交由终态分类（受守卫对齐或持久保全）。
  for (const [idx, entry] of (plan.batch.conflicts ?? []).entries()) {
    if (!isPlainObject(entry) || typeof entry.path !== "string")
      throw Error("拉取物化计划包含损坏的冲突记录，已保留现场");
    const path = normalizeSyncPath(entry.path).path;
    let emittedRetained = false;
    const entryBytes: ConflictInlineBytes = {};
    const versions: [
      "current" | "other" | "base",
      ConflictVersion | undefined,
    ][] = [
      ["current", entry.current],
      ["other", entry.other],
      ["base", entry.baseVersion],
    ];
    for (const [role, ver] of versions) {
      if (!ver) continue;
      const directBytes = plan.batch.conflictInlineBytes?.[entry.id]?.[role];
      let bytes: Bytes | undefined;
      if (directBytes !== undefined) {
        bytes = toBytes(directBytes) ?? undefined;
        if (!bytes) throw Error("拉取物化计划冲突内联字节损坏，已保留现场");
      } else if (ver.inlineBase64 !== undefined) {
        try {
          bytes = decodeBytesBase64(ver.inlineBase64);
        } catch {
          throw Error("拉取物化计划冲突内联字节损坏，已保留现场");
        }
      } else {
        continue;
      }
      if ((await sha256(bytes)) !== ver.plainSha256)
        throw Error("拉取物化计划冲突内联字节哈希不符，已保留现场");
      entryBytes[role] = bytes;
      emittedRetained = true;
      retained.push({
        path,
        txId: plan.id,
        recordedAtMs: nowMs,
        sourceKind: "pull-write-conflict",
        inlineBytes: bytes,
        unrecovered: false,
        rawEntries: [
          JSON.stringify({
            planId: plan.id,
            epoch: plan.epochId ?? null,
            deviceId: plan.deviceId,
            seq: plan.seq,
            conflictId: entry.id,
            kind: entry.kind,
            mode: entry.mode,
            role,
            plainSha256: ver.plainSha256,
            plainSize: ver.plainSize,
            versionDeviceId: ver.deviceId,
            ...(ver.seq !== undefined ? { versionSeq: ver.seq } : {}),
          }),
        ],
      });
    }
    if (isDurableHeldConflict(entry) || emittedRetained) {
      heldPaths.add(path);
    } else {
      const info = summary.get(path);
      const obs = pathObs.get(path);
      const rSha = rRows[path]?.blob.plainSha256 ?? null;
      if (
        info &&
        obs &&
        !obs.isProtected &&
        !obs.ignored &&
        obs.origin === "before" &&
        !obs.applied &&
        info.finalTarget !== null &&
        info.finalTarget === rSha
      ) {
        cleanAlignToTarget.set(path, {
          expectedLocalSha256: obs.curSha,
          targetSha256: info.finalTarget,
        });
      }
    }
    const prev = existingById.get(entry.id);
    if (
      prev &&
      conflictSignature(prev, normalizeSyncPath(prev.path).path) ===
        conflictSignature(entry, path)
    ) {
      // 29-1 复用已有同身份同摘要冲突时保留其所有权证明，禁止仅凭增量数组误拒合法跨纪元恢复。
      reusedConflicts.push(prev);
      continue;
    }
    let resolvedId = entry.id;
    let suffix = 0;
    while (existingById.has(resolvedId)) {
      suffix++;
      resolvedId = `${entry.id}-pw-${plan.id.slice(0, 8)}-${idx}${suffix > 1 ? `-${suffix}` : ""}`;
    }
    const normalizedEntry: ConflictEntry = { ...entry, path, id: resolvedId };
    existingById.set(resolvedId, normalizedEntry);
    if (Object.keys(entryBytes).length)
      conflictInlineBytes[resolvedId] = entryBytes;
    conflicts.push(normalizedEntry);
  }

  // 26-4 接管 plan.batch.pending（例如大小写碰撞生成的待办重命名）。
  const planAliases = plan.batch.caseAliases ?? {};
  for (const item of plan.batch.pending ?? []) {
    if (!isPlainObject(item) || !isPlainObject(item.op))
      throw Error("拉取物化计划待办操作损坏，已保留现场");
    const isAliasedCaseRename =
      item.op.kind === "rename" &&
      planAliases[normalizeSyncPath(item.op.from).path]?.localPath ===
        normalizeSyncPath(item.op.to).path;
    if (!isAliasedCaseRename)
      for (const p of paths(item.op)) heldPaths.add(normalizeSyncPath(p).path);
    pending.push(item);
  }

  // 26-3 接管 step.merged（尚未上传的完整文本合并输出），核验摘要并与新纪元 R 比对，禁止空壳 held。
  for (const [stepIndex, step] of plan.steps.entries()) {
    if (step.merged === undefined) continue;
    const bytes = toBytes(step.merged);
    if (!bytes) throw Error("拉取物化计划合并字节损坏，已保留现场");
    const firstEdge = step.edges[0];
    if (!firstEdge) throw Error("拉取物化计划合并步骤缺少路径边，已保留现场");
    const mSha = await sha256(bytes);
    if (mSha !== firstEdge.target)
      throw Error("拉取物化计划合并字节哈希不符，已保留现场");
    const path = normalizeSyncPath(firstEdge.path).path;
    const rSha = rRows[path]?.blob.plainSha256 ?? null;
    if (mSha !== rSha) {
      heldPaths.add(path);
      retained.push({
        path,
        txId: plan.id,
        recordedAtMs: nowMs,
        sourceKind: "pull-write-merged",
        inlineBytes: bytes,
        unrecovered: false,
        rawEntries: [
          JSON.stringify({
            planId: plan.id,
            epoch: plan.epochId ?? null,
            deviceId: plan.deviceId,
            seq: plan.seq,
            stepIndex,
            plainSha256: mSha,
            plainSize: bytes.byteLength,
            baseBlob:
              step.op.kind === "put" ? (step.op.baseBlob ?? null) : null,
            remoteBlob: step.op.kind === "put" ? step.op.blob : null,
          }),
        ],
      });
      continue;
    }
    // 26-10 M == R 时严禁空壳 held：盘面已为 M 则收敛；仍为未开始原前像则守卫对齐 M；其余由下方转持久保全。
    const info = summary.get(path);
    const obs = pathObs.get(path);
    if (
      !info ||
      !obs ||
      heldPaths.has(path) ||
      obs.isProtected ||
      obs.ignored ||
      info.finalTarget !== mSha
    )
      continue;
    if (obs.origin === "target") continue;
    if (obs.origin === "before" && !obs.applied) {
      cleanAlignToTarget.set(path, {
        expectedLocalSha256: obs.curSha,
        targetSha256: mSha,
      });
    }
  }

  // 26-5 按每条路径的起止边、游标进度与当前盘面统一分类。
  const batchFilesByPath = new Map<string, FileRowInput>();
  for (const row of plan.batch.files ?? [])
    batchFilesByPath.set(normalizeSyncPath(row.path).path, row);

  for (const [path, info] of summary) {
    const obs = pathObs.get(path)!;
    const { ignored, local, curSha, origin, isProtected } = obs;
    const alreadyHeld = heldPaths.has(path);
    const batchRow = batchFilesByPath.get(path);
    const rowMatchesTarget =
      info.finalTarget !== null &&
      !!batchRow &&
      batchRow.blob.plainSha256 === info.finalTarget;
    const uncertainEntry = (): RetainedUnrecoveredRecord => ({
      path,
      txId: plan.id,
      recordedAtMs: nowMs,
      sourceKind: "uncertain-materialization",
      deleted: !ignored && !local,
      ...(local ? { inlineBytes: local.data } : {}),
      unrecovered: false,
      rawEntries: [
        JSON.stringify({
          planId: plan.id,
          epoch: plan.epochId ?? null,
          deviceId: plan.deviceId,
          seq: plan.seq,
          origin,
          protected: isProtected,
          local: curSha,
          target: info.finalTarget,
          edges: info.edges,
        }),
      ],
    });
    if (origin === "target" && !isProtected && !ignored) {
      if (rowMatchesTarget && !alreadyHeld && batchRow) {
        advancePrior.set(path, {
          path,
          plainSha256: info.finalTarget as string,
          blob: batchRow.blob,
          mtimeMs: batchRow.mtimeMs,
          lastCommit: { ...batchRow.lastCommit },
        });
      } else if (info.finalTarget === null && !alreadyHeld) {
        advancePrior.set(path, null);
      } else if (
        info.finalTarget !== null &&
        !rowMatchesTarget &&
        local &&
        info.finalTarget !== (rRows[path]?.blob.plainSha256 ?? null)
      ) {
        // 26-6 目标盘面与认证行及新纪元 R 均不一致（如本地修改后的重命名源被移至目标），必须保全当前真实字节。
        heldPaths.add(path);
        retained.push(uncertainEntry());
      }
      continue;
    }
    if (origin === "before" && !isProtected && !ignored) {
      continue;
    }
    heldPaths.add(path);
    retained.push(uncertainEntry());
  }

  // 26-13 冲突路径盘面发生用户编辑/删除时，同时保全当前盘面字节或删除意图。
  const summaryPaths = new Set(summary.keys());
  const pendingPaths = new Set(
    pending.flatMap((item) =>
      paths(item.op).map((x) => normalizeSyncPath(x).path)
    )
  );
  const conflictHashes = new Map<string, Set<string>>();
  for (const entry of [...existingConflicts, ...conflicts]) {
    const path = normalizeSyncPath(entry.path).path;
    let hashes = conflictHashes.get(path);
    if (!hashes) {
      hashes = new Set<string>();
      conflictHashes.set(path, hashes);
    }
    for (const v of [entry.current, entry.other, entry.baseVersion])
      if (v?.plainSha256) hashes.add(v.plainSha256);
  }
  for (const path of heldPaths) {
    if (summaryPaths.has(path) || pendingPaths.has(path)) continue;
    const hashes = conflictHashes.get(path);
    if (!hashes) continue;
    if (
      retained.some(
        (r) => r.path === path && r.sourceKind === "uncertain-materialization"
      )
    )
      continue;
    const ignored = disk.ignored?.(path) === true;
    const local = ignored ? null : ((await disk.read?.(path)) ?? null);
    const curSha = local ? await sha256(local.data) : null;
    if (!ignored && curSha && hashes.has(curSha)) continue;
    retained.push({
      path,
      txId: plan.id,
      recordedAtMs: nowMs,
      sourceKind: "uncertain-materialization",
      deleted: !ignored && !local,
      ...(local ? { inlineBytes: local.data } : {}),
      unrecovered: false,
      rawEntries: [
        JSON.stringify({
          planId: plan.id,
          epoch: plan.epochId ?? null,
          deviceId: plan.deviceId,
          seq: plan.seq,
          origin: "conflict-path-disk",
          local: curSha,
        }),
      ],
    });
  }

  for (const path of protectedPaths) {
    if (summary.has(path)) continue;
    heldPaths.add(path);
    const ignored = disk.ignored?.(path) === true;
    const local = ignored ? null : ((await disk.read?.(path)) ?? null);
    retained.push({
      path,
      txId: plan.id,
      recordedAtMs: nowMs,
      sourceKind: "uncertain-materialization",
      deleted: !ignored && !local,
      ...(local ? { inlineBytes: local.data } : {}),
      unrecovered: false,
      rawEntries: [
        JSON.stringify({
          planId: plan.id,
          epoch: plan.epochId ?? null,
          deviceId: plan.deviceId,
          seq: plan.seq,
          origin: "protected",
        }),
      ],
    });
  }

  // 26-11 终态不变量：所有接管后的 held 路径必须由合并后生效冲突、持久保全或待办操作支撑。
  assertDurableHeldPaths({
    heldPaths,
    retained,
    conflicts: [...reusedConflicts, ...conflicts],
    extraDurablePaths: pending.flatMap((item) => paths(item.op)),
    context: "拉取物化接管违反终态不变量",
  });

  return {
    planId: plan.id,
    conflicts,
    conflictInlineBytes,
    pending,
    ...(plan.batch.caseAliases ? { caseAliases: plan.batch.caseAliases } : {}),
    heldPaths,
    retained,
    advancePrior,
    cleanAlignToTarget,
  };
}
