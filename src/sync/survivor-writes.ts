import type { Seen } from "../core/vector";
import { type Bytes, randomUUID, sha256 } from "../crypto/bytes";
import { encodeBytesBase64 } from "./conflicts";
import type { SyncEngine } from "./engine";
import {
  isRetainedHeldRecord,
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedUnrecoveredRecord,
} from "./epoch-join-guard";
import { materializationOrigin } from "./epoch-materialization";
import type { EpochTreeFile } from "./epoch-root";

export const SURVIVOR_WRITE_KIND = "admission-write-v1";
type Plan = {
  vaultId: string;
  epochId?: string;
  root?: string;
  frontier: Seen;
  path: string;
  before: string | null;
  target: string;
  done: boolean;
};

// 24-1 写前记录同时保护路径，异常退出时普通推送、跨纪元加入和索引恢复都不能误认本地删除。
export class SurvivorWrites {
  private readonly retire = new Set<string>();
  private readonly preserve = new Map<string, RetainedUnrecoveredRecord>();
  constructor(
    private readonly engine: SyncEngine,
    private readonly frontier: Seen
  ) {}
  private async save(record: RetainedUnrecoveredRecord) {
    const { state } = this.engine;
    const rows = state
      .getRetainedUnrecovered()
      .filter((r) => r.txId !== record.txId);
    await state.commit({
      metaPut: { [RETAINED_UNRECOVERED_META_KEY]: [...rows, record] },
    });
  }
  async bind(row: EpochTreeFile, held: boolean) {
    const { state, disk, session } = this.engine;
    const { path } = row;
    const records = state
      .getRetainedUnrecovered()
      .filter((r) => r.path === path && isRetainedHeldRecord(r));
    let record: RetainedUnrecoveredRecord | undefined = records[0];
    let plan: Plan | undefined;
    const retain = (r: RetainedUnrecoveredRecord, data?: Bytes) => {
      this.preserve.set(r.txId, {
        ...r,
        sourceKind: "uncertain-materialization",
        deleted: !data,
        ...(data ? { inlineBytesBase64: encodeBytesBase64(data) } : {}),
      });
    };
    if (held) {
      if (
        records.length !== 1 ||
        !record ||
        record.sourceKind !== SURVIVOR_WRITE_KIND ||
        disk.ignored?.(path) ||
        !disk.read ||
        [...state.conflicts.values()].some(
          (c) => c.path === path && c.mode === "local-held"
        ) ||
        (await state.getResolution())?.path === path
      )
        return;
      const saved = JSON.parse(record.rawEntries[0]) as Plan;
      const current = await disk.read(path);
      const digest = current ? await sha256(current.data) : null;
      const origin = materializationOrigin(
        saved.before,
        saved.target,
        digest,
        saved.done
      );
      if (
        saved.vaultId !== session.vaultId ||
        saved.epochId !== session.epochId ||
        saved.root !== session.rootRecordSha256 ||
        saved.path !== path ||
        saved.target !== row.blob.plainSha256 ||
        !Object.entries(saved.frontier).every(
          ([d, n]) => (this.frontier[d] ?? 0) >= n
        ) ||
        !current ||
        origin === "unknown" ||
        origin === "edited"
      ) {
        retain(record, current?.data);
        return;
      }
      plan = saved;
    }
    return {
      replay: record?.txId,
      write: async (before: string | null, apply: () => Promise<void>) => {
        if (plan && plan.before !== before)
          throw Error("本地文件不再匹配原物化前像");
        plan ??= {
          vaultId: session.vaultId,
          epochId: session.epochId,
          root: session.rootRecordSha256,
          frontier: this.frontier,
          path,
          before,
          target: row.blob.plainSha256,
          done: false,
        };
        record ??= {
          path,
          txId: randomUUID(),
          recordedAtMs: Date.now(),
          sourceKind: SURVIVOR_WRITE_KIND,
          rawEntries: [JSON.stringify(plan)],
        };
        await this.save(record);
        await apply();
        plan.done = true;
        record = { ...record, rawEntries: [JSON.stringify(plan)] };
        await this.save(record);
      },
      finish: async () => {
        if (!record || !plan) return false;
        const current = await disk.read?.(path);
        if (!current) {
          retain(record);
          return true;
        }
        const digest = await sha256(current.data);
        if (
          materializationOrigin(plan.before, plan.target, digest, plan.done) !==
          "target"
        ) {
          retain(record, current.data);
          return { digest, current };
        }
        this.retire.add(record.txId);
        return false;
      },
    };
  }
  finalMeta() {
    if (!this.retire.size && !this.preserve.size) return {};
    return {
      [RETAINED_UNRECOVERED_META_KEY]: this.engine.state
        .getRetainedUnrecovered()
        .filter((r) => !this.retire.has(r.txId))
        .map((r) => this.preserve.get(r.txId) ?? r),
    };
  }
}
