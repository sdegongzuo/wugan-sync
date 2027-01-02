import { absenceReason } from "../core/attachments";
import { unpackFile } from "../crypto/blob";
import { randomUUID, sha256 } from "../crypto/bytes";
import type { SyncEngine } from "./engine";
import {
  EPOCH_FRESH_INIT_MARKER_META_KEY,
  EPOCH_READY_FOR_SYNC_META_KEY,
  type EpochFreshInitMarker,
  getEpochFreshInitMarker,
  getEpochJoinMarker,
  hasLocalEpochStateEvidence,
} from "./epoch-join-guard";
import {
  FRESH_MATERIALIZATION_KEY,
  freshJournal,
  journalDisk,
  newJournal,
} from "./epoch-materialization";
import { ensureEpochRootApplied, verifyAndDecodeEpochRoot } from "./epoch-root";
import { blobKey, required } from "./protocol";
import { readAdmissionBoundEffectiveV2 } from "./vault-v2";

export class EpochFreshInitRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EpochFreshInitRefusedError";
  }
}

// P0-3 严格 fresh 空库分阶段初始化：
// 持久化 marker（含认证根 rootSeen）→ 按 rootSeen 装载根到磁盘并核对 → 消费后续 admitted commit → 原子清 marker 写 ready
export async function initFreshEpochDevice(args: {
  engine: SyncEngine;
  verifyLocalDiskEmpty: () => Promise<boolean>;
  signal?: AbortSignal;
}): Promise<{ ready: true; resumed: boolean }> {
  const { engine, verifyLocalDiskEmpty, signal } = args;
  const { state, session } = engine;
  const epoch = session.epoch ?? 0;
  if (!session.epochId || epoch < 2 || !session.rootRecordSha256)
    throw new EpochFreshInitRefusedError(
      "fresh 初始化只适用于已认证的 E2+ 新纪元会话"
    );
  if (!engine.disk.read || !engine.disk.apply)
    throw new EpochFreshInitRefusedError(
      "fresh 初始化需要可信磁盘读写以完成基线对账"
    );

  const eff = await readAdmissionBoundEffectiveV2({
    remote: engine.remote,
    state,
    ...(signal ? { signal } : {}),
  });
  if (
    !eff ||
    (eff.epoch ?? 1) !== epoch ||
    eff.epochId !== session.epochId ||
    eff.rootRecordSha256 !== session.rootRecordSha256
  )
    throw new EpochFreshInitRefusedError(
      "远端有效密钥纪元/root 已变化，拒绝按过期会话初始化，请重新认证后加入"
    );

  const existingMarker = await getEpochFreshInitMarker(state);
  let resumed = false;
  if (existingMarker) {
    if (
      existingMarker.vaultId !== session.vaultId ||
      existingMarker.epoch !== epoch ||
      existingMarker.epochId !== session.epochId ||
      existingMarker.rootRecordSha256 !== session.rootRecordSha256
    )
      throw new EpochFreshInitRefusedError(
        "存在属于其他纪元的未完成 fresh 初始化 marker，须按原事务恢复，不能覆盖"
      );
    resumed = true;
  } else {
    if (await getEpochJoinMarker(state))
      throw new EpochFreshInitRefusedError(
        "已存在 epochJoinMarker，必须执行 join"
      );
    if (await hasLocalEpochStateEvidence(state))
      throw new EpochFreshInitRefusedError(
        "IDB 存在旧历史状态证据，必须执行 join"
      );
    if (!(await verifyLocalDiskEmpty()))
      throw new EpochFreshInitRefusedError(
        "本地磁盘非可信空库（存在待同步文件或扫描状态未知），必须执行 join"
      );
  }

  const vr = await verifyAndDecodeEpochRoot({
    remote: engine.remote,
    metaKey: session.keys.metaKey,
    ...(session.authKey ? { authKey: session.authKey } : {}),
    vaultId: session.vaultId,
    epoch,
    epochId: session.epochId,
    rootRecordSha256: session.rootRecordSha256,
    ...(session.rootRecordKey ? { rootRecordKey: session.rootRecordKey } : {}),
    signal,
  });

  if (!resumed) {
    const marker: EpochFreshInitMarker = {
      txId: randomUUID(),
      vaultId: session.vaultId,
      epoch,
      epochId: session.epochId,
      rootRecordSha256: session.rootRecordSha256,
      rootSeen: { ...vr.snapshot.seen },
      phase: "prepared",
    };
    await state.commit({
      metaPut: {
        [EPOCH_FRESH_INIT_MARKER_META_KEY]: marker,
        [FRESH_MATERIALIZATION_KEY]: newJournal(marker),
      },
    });
  }

  if (existingMarker && !(await state.getMeta(FRESH_MATERIALIZATION_KEY))) {
    if (
      existingMarker.txId ||
      state.files.size ||
      !(await verifyLocalDiskEmpty())
    )
      throw new EpochFreshInitRefusedError(
        "旧 fresh 标记缺少物化记录，保留现场"
      );
    const marker = { ...existingMarker, txId: randomUUID() };
    await state.commit({
      metaPut: {
        [EPOCH_FRESH_INIT_MARKER_META_KEY]: marker,
        [FRESH_MATERIALIZATION_KEY]: newJournal(marker),
      },
    });
  }
  const journal = await freshJournal(state);
  for (const write of journal?.writes ?? []) {
    if (engine.disk.ignored?.(write.path))
      throw new EpochFreshInitRefusedError(
        "fresh 已写入路径被忽略，须执行 join"
      );
    const current = await engine.disk.read(write.path);
    const actual = current ? await sha256(current.data) : null;
    if (actual !== write.target && (write.done || actual !== write.before))
      throw new EpochFreshInitRefusedError("fresh 物化后有新编辑，须执行 join");
  }
  const reconcileDiskToStateFiles = async () => {
    const skipped = await state.getScopeSkipped();
    const attachments = await state.getAttachmentState();
    let changed = false;
    for (const [p, row] of state.files) {
      const reason = absenceReason(
        row.blob,
        skipped[p],
        attachments.entries[p],
        !!engine.disk.ignored?.(p),
        !!engine.disk.exceedsLimit?.(row.blob.plainSize, p)
      );
      if (reason === "ignored") continue;
      const d = await engine.disk.read?.(p);
      if (!d && reason) continue;
      const liveSkip =
        skipped[p]?.kind === "put" || skipped[p]?.kind === "rename-target";
      if (
        !d &&
        liveSkip &&
        !engine.disk.exceedsLimit?.(row.blob.plainSize, p)
      ) {
        const bytes = await unpackFile(
          session.keys,
          session.vaultId,
          row.blob,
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
        );
        const disk = await journalDisk(state, session, engine.disk, {
          ...row.lastCommit,
          createdAtMs: row.lastCommit.createdAtMs ?? row.mtimeMs,
        });
        await disk.apply(
          { kind: "put", path: p, blob: row.blob, mtimeMs: row.mtimeMs },
          bytes,
          null
        );
      } else if (!d || (await sha256(d.data)) !== row.blob.plainSha256)
        throw new EpochFreshInitRefusedError(
          `fresh 初始化磁盘落盘对账失败: ${p}，须执行 join`
        );
      if (liveSkip) {
        delete skipped[p];
        delete attachments.entries[p];
        changed = true;
      }
    }
    if (changed)
      await state.commit({
        scopeSkipped: skipped,
        attachmentState: attachments,
      });
  };

  // 1) 按认证根真实 rootSeen 装载根并完成磁盘落盘核对
  await ensureEpochRootApplied(engine, signal);
  await reconcileDiskToStateFiles();
  await state.commit({
    metaPut: {
      [EPOCH_FRESH_INIT_MARKER_META_KEY]: {
        ...(await getEpochFreshInitMarker(state))!,
        phase: "disk-applied",
      } satisfies EpochFreshInitMarker,
    },
  });

  // 2) 消费获准的后续 admitted commit（内部 permit 放行本 fresh marker，普通入口仍拒绝）
  await engine.pull(signal, { allowFreshInitMarker: true });
  await reconcileDiskToStateFiles();

  // 3) 单个 IDB 事务原子清 marker 并写精确四元组 ready
  await state.commit({
    metaDelete: [EPOCH_FRESH_INIT_MARKER_META_KEY, FRESH_MATERIALIZATION_KEY],
    metaPut: {
      [EPOCH_READY_FOR_SYNC_META_KEY]: {
        vaultId: session.vaultId,
        epoch,
        epochId: session.epochId,
        rootRecordSha256: session.rootRecordSha256,
      },
    },
  });
  return { ready: true, resumed };
}
