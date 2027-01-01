import type { Commit, Op } from "../core/schema";
import type { Seen } from "../core/vector";
import { unpackFile } from "../crypto/blob";
import { type Bytes, randomUUID, sha256 } from "../crypto/bytes";
import { PULL_CURSOR, PULL_PLAN, type StateStore } from "../local/state-store";
import { checkAbort } from "../remote/store";
import type { AdmissionState } from "./admission";
import { conflictId, encodeBytesBase64 } from "./conflicts";
import type { Disk, SyncEngine } from "./engine";
import {
  RETAINED_UNRECOVERED_META_KEY as RETAINED,
  type RetainedUnrecoveredRecord,
} from "./epoch-join-guard";
import { materializationOrigin } from "./epoch-materialization";
import { blobKey, paths, required } from "./protocol";

type Batch = Parameters<StateStore["commit"]>[0];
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
const digest = async (f?: Local | null) => (f ? sha256(f.data) : null);
const covers = (a: Seen, b: Seen) =>
  Object.entries(b).every(([d, n]) => (a[d] ?? 0) >= n);

// 25-1 先在覆盖层规划整个提交，包含改名两端、冲突副本、文本合并的实际输出。普通远端内容只持久化 BlobRef。
export class PullWrites {
  private readonly staged = new Map<string, Local | null>();
  private readonly steps: Step[] = [];
  readonly disk: Disk;
  constructor(
    private readonly engine: SyncEngine,
    private readonly frontier: Seen,
    private readonly trigger: Commit
  ) {
    const base = engine.disk;
    const read = async (p: string) =>
      this.staged.has(p)
        ? (this.staged.get(p) ?? null)
        : ((await base.read?.(p)) ?? null);
    this.disk = {
      read,
      ignored: base.ignored?.bind(base),
      exceedsLimit: base.exceedsLimit?.bind(base),
      size: base.size
        ? async (p) =>
            this.staged.has(p)
              ? (this.staged.get(p)?.data.length ?? null)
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
          if (!local || (await read(op.to))) throw Error("重命名前像已变化");
          this.steps.push({
            op,
            edges: [
              { path, before, target: null },
              { path: op.to, before: null, target: before },
            ],
          });
          this.staged.set(path, null);
          this.staged.set(op.to, local);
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
          this.staged.set(
            path,
            op.kind === "put" && data ? { data, mtimeMs: op.mtimeMs } : null
          );
        }
      },
    };
  }
  async commit(batch: Batch, signal?: AbortSignal) {
    const { state, session } = this.engine;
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
  admission: AdmissionState,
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
    for (const edge of edges) expected.set(edge.path, edge.target);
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
                (hash) =>
                  required(
                    engine.remote,
                    blobKey(hash, session.epochId),
                    signal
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
      ...(local ? { inlineBytesBase64: encodeBytesBase64(local.data) } : {}),
    });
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
  if (held.size)
    batch.pending = batch.pending?.filter(
      (p) => !paths(p.op).some((x) => held.has(x))
    );
  checkAbort(signal);
  await state.commit({
    ...batch,
    metaPut: { ...batch.metaPut, [RETAINED]: records },
    metaDelete: [PULL_PLAN, PULL_CURSOR],
  });
}
