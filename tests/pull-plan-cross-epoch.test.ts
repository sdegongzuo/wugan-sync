import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { PULL_CURSOR, PULL_PLAN, StateStore } from "../src/local/state-store";
import {
  decodeBytesBase64,
  encodeBytesBase64,
  resolveRetainedHeld,
} from "../src/sync/conflicts";
import { Cycle } from "../src/sync/cycle";
import type { Disk } from "../src/sync/engine";
import { SyncEngine } from "../src/sync/engine";
import { joinEpoch, resumeEpochJoin } from "../src/sync/engine-join";
import { initFreshEpochDevice } from "../src/sync/epoch-fresh-init";
import {
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedUnrecoveredRecord,
  retainedConfirmationFor,
} from "../src/sync/epoch-join-guard";
import { unlockVaultV2 } from "../src/sync/vault-v2";
import {
  activateCutover,
  createE2PairSnapshot,
  memDisk,
} from "./epoch-round2-helpers";

const PW2 = "pw-e2-takeover";
const PW3 = "pw-e3-takeover";

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function retainedContainsExactBytes(
  st: StateStore,
  records: RetainedUnrecoveredRecord[],
  path: string,
  expected: Bytes,
  sourceKind?: string
): Promise<boolean> {
  const expectedSha = await sha256(expected);
  for (const r of records) {
    if (r.path !== path) continue;
    if (sourceKind && r.sourceKind !== sourceKind) continue;
    const inlineGot = await st.readRetainedBytes(r, "inline");
    if (
      inlineGot &&
      bytesEqual(inlineGot, expected) &&
      (await sha256(inlineGot)) === expectedSha
    )
      return true;
    const copyGot = await st.readRetainedBytes(r, "copy");
    if (
      copyGot &&
      bytesEqual(copyGot, expected) &&
      (await sha256(copyGot)) === expectedSha
    )
      return true;
  }
  return false;
}

async function conflictsContainExactBytes(
  st: StateStore,
  path: string,
  expected: Bytes
): Promise<boolean> {
  const expectedSha = await sha256(expected);
  for (const c of st.getConflicts()) {
    if (c.path !== path) continue;
    for (const role of ["current", "other", "base"] as const) {
      const v =
        role === "current"
          ? c.current
          : role === "other"
            ? c.other
            : c.baseVersion;
      if (!v) continue;
      const got = await st.readConflictVersionBytes(c.id, role);
      if (!got) continue;
      if (bytesEqual(got, expected) && (await sha256(got)) === expectedSha)
        return true;
    }
  }
  return false;
}

let e2PairSnap: Awaited<ReturnType<typeof createE2PairSnapshot>>;
beforeAll(async () => {
  e2PairSnap = await createE2PairSnapshot(PW2);
}, 30_000);

async function setupE2Pair() {
  return e2PairSnap.clone(`pull-takeover-y-${crypto.randomUUID()}`);
}

async function cutoverAndJoinY(args: {
  v: { remote: ReturnType<typeof import("./epoch-round2-helpers").ossRemote> };
  x: Awaited<ReturnType<typeof setupE2Pair>>["x"];
  yId: string;
  yDisk: ReturnType<typeof memDisk>;
  priorSession?: Awaited<ReturnType<typeof unlockVaultV2>>["session"];
  crashAfterCommitJoin?: boolean;
}) {
  const cut3 = await activateCutover(
    { ...args.x, remote: args.v.remote, password: PW2 },
    PW3
  );
  const reopened = await StateStore.open(args.yId);
  const u3 = await unlockVaultV2({
    remote: args.v.remote,
    state: reopened,
    password: PW3,
    recoveryCard: cut3.finalCardJson,
  });
  const y3 = await SyncEngine.open(
    args.v.remote,
    reopened,
    u3.session,
    args.yDisk as unknown as Disk,
    false
  );
  if (args.crashAfterCommitJoin) {
    const orig = reopened.commitEpochJoin.bind(reopened);
    reopened.commitEpochJoin = async (a) => {
      await orig(a);
      throw Error("join-power");
    };
    await expect(
      joinEpoch({
        engine: y3,
        password: PW3,
        secretKeyEncoded: cut3.skE,
        ...(args.priorSession ? { priorSession: args.priorSession } : {}),
        confirmDeletes: true,
      })
    ).rejects.toThrow("join-power");
    reopened.close();
    const reopened2 = await StateStore.open(args.yId);
    const u3b = await unlockVaultV2({
      remote: args.v.remote,
      state: reopened2,
      password: PW3,
      recoveryCard: cut3.finalCardJson,
    });
    const y3b = await SyncEngine.open(
      args.v.remote,
      reopened2,
      u3b.session,
      args.yDisk as unknown as Disk,
      false
    );
    const res = await resumeEpochJoin({
      engine: y3b,
      password: PW3,
      secretKeyEncoded: cut3.skE,
      ...(args.priorSession ? { priorSession: args.priorSession } : {}),
      confirmDeletes: true,
    });
    expect(res.status).toBe("completed");
    return { st: reopened2, engine: y3b, cut3, u3: u3b };
  }
  const res = await joinEpoch({
    engine: y3,
    password: PW3,
    secretKeyEncoded: cut3.skE,
    ...(args.priorSession ? { priorSession: args.priorSession } : {}),
    confirmDeletes: true,
  });
  expect(res.status).toBe("completed");
  return { st: reopened, engine: y3, cut3, u3 };
}

describe("第26轮 PullWrites 跨纪元接管契约", () => {
  it.each([
    ["before-disk", "none", true],
    ["after-delete-source", "none", true],
    ["after-delete-source", "third", true],
    ["after-delete-source", "remove", true],
    ["after-delete-source", "none", false],
    ["after-delete-source", "third", false],
    ["after-delete-source", "remove", false],
    ["commit-before-seen", "none", true],
    ["commit-before-seen", "third", false],
  ] as const)(
    "rename-target 未上传 L 在 %s / %s / prior=%s 下跨纪元完整可恢复",
    async (stage, edit, withPrior) => {
      const { v, x, yId, ySt, yUnlock, yDisk, yEngine } = await setupE2Pair();
      const P = new Uint8Array([0, 1, 2, 3, 250, 251, 252]);
      const L = new Uint8Array([0, 9, 8, 7, 200, 201, 202, 203]);
      const THIRD = new Uint8Array([0, 42, 43, 44]);

      x.disk.files.set("p.dat", { data: P, mtimeMs: 10 });
      await x.engine.push("p.dat", P, 10);
      await yEngine.pull();
      expect(bytesEqual(yDisk.files.get("p.dat")!.data, P)).toBe(true);

      // Y 本地独有未上传文件 q.dat = L，X 不知情。
      yDisk.files.set("q.dat", { data: L, mtimeMs: 20 });

      // X 正常将 p.dat 改名为 q.dat 并发布。
      await x.engine.change({ kind: "rename", from: "p.dat", to: "q.dat" });

      const origApply = yDisk.apply.bind(yDisk);
      const origCommit = ySt.commit.bind(ySt);
      let applyCalls = 0;
      yDisk.apply = async (...args) => {
        applyCalls++;
        if (stage === "before-disk" && applyCalls === 1) throw Error("power");
        await origApply(...args);
        if (stage === "after-delete-source" && applyCalls === 1)
          throw Error("power");
      };
      ySt.commit = async (batch) => {
        if (stage === "commit-before-seen" && batch.seen) throw Error("power");
        await origCommit(batch);
      };
      await expect(yEngine.pull()).rejects.toThrow("power");
      expect(await ySt.getMeta(PULL_PLAN)).toBeDefined();
      expect(await ySt.getMeta(PULL_CURSOR)).toBeDefined();
      await expect(ySt.assertResettable()).rejects.toThrow("拉取物化");
      await expect(ySt.unbindRemote()).rejects.toThrow("拉取物化");

      yDisk.apply = origApply;
      ySt.commit = origCommit;
      ySt.close();

      if (edit === "third")
        yDisk.files.set("q.dat", { data: THIRD, mtimeMs: 30 });
      if (edit === "remove") yDisk.files.delete("q.dat");

      const { st, engine } = await cutoverAndJoinY({
        v,
        x,
        yId,
        yDisk,
        priorSession: withPrior ? yUnlock.session : undefined,
        crashAfterCommitJoin:
          stage === "after-delete-source" && edit === "none" && withPrior,
      });
      const label = `${stage}/${edit}/prior=${withPrior}`;
      expect(await st.getMeta(PULL_PLAN), label).toBeUndefined();
      expect(await st.getMeta(PULL_CURSOR), label).toBeUndefined();

      // 关键断言：校验 L 字节本身完整可恢复，而非仅路径存在或 held。
      const retained = st.getRetainedUnrecovered();
      expect(
        await retainedContainsExactBytes(
          st,
          retained,
          "q.dat",
          L,
          "pull-write-conflict"
        ),
        `${label}: retained 缺少 L 完整字节`
      ).toBe(true);
      if (withPrior) {
        expect(
          await conflictsContainExactBytes(st, "q.dat", L),
          `${label}: conflicts 缺少 L 完整字节`
        ).toBe(true);
      }
      if (!withPrior && edit !== "none") {
        // 缺少 priorSession 且盘面不再是 P 时，unresolvedConflictsRaw 也绝不能被静默丢弃。
        expect(
          retained.some(
            (r) =>
              r.path === "q.dat" &&
              r.rawEntries.some((e) => e.includes('"kind":"rename-target"'))
          ),
          `${label}: unresolvedConflictsRaw 被丢弃`
        ).toBe(true);
      }
      if (edit === "third") {
        expect(bytesEqual(yDisk.files.get("q.dat")!.data, THIRD), label).toBe(
          true
        );
        expect(
          await retainedContainsExactBytes(
            st,
            retained,
            "q.dat",
            THIRD,
            "uncertain-materialization"
          ),
          `${label}: third 编辑未保全`
        ).toBe(true);
      }
      if (edit === "remove") {
        expect(yDisk.files.has("q.dat"), label).toBe(false);
        expect(
          retained.some(
            (r) =>
              r.path === "q.dat" &&
              r.sourceKind === "uncertain-materialization" &&
              r.deleted === true
          ),
          `${label}: 删除意图未保全`
        ).toBe(true);
      }

      // 重开数据库并重复拉取，L 仍完整存在且不误推。
      const seenBefore = (await st.getSeen())?.[engine.deviceId] ?? 0;
      await engine.pull();
      await new Cycle(
        engine,
        yDisk as unknown as ConstructorParameters<typeof Cycle>[1]
      ).run(new AbortController().signal);
      expect((await st.getSeen())?.[engine.deviceId] ?? 0, label).toBe(
        seenBefore
      );
      expect(
        await retainedContainsExactBytes(
          st,
          st.getRetainedUnrecovered(),
          "q.dat",
          L,
          "pull-write-conflict"
        ),
        `${label}: pull 后 L 丢失`
      ).toBe(true);
      st.close();
    },
    30_000
  );

  it("held 源重命名目标碰撞未上传 L 跨纪元完整可恢复", async () => {
    const { v, x, yId, ySt, yUnlock, yDisk, yEngine } = await setupE2Pair();
    const P = new Uint8Array([1, 2, 3, 240, 241]);
    const L = new Uint8Array([0, 77, 88, 99, 100]);
    x.disk.files.set("p.dat", { data: P, mtimeMs: 10 });
    await x.engine.push("p.dat", P, 10);
    await yEngine.pull();

    // 人为标记 p.dat 为持久 held，再放置未上传 q.dat = L。
    await ySt.commit({
      metaPut: {
        [RETAINED_UNRECOVERED_META_KEY]: [
          {
            path: "p.dat",
            txId: "prior-held",
            recordedAtMs: 1,
            sourceKind: "uncertain-materialization",
            inlineBytesBase64: encodeBytesBase64(P),
            rawEntries: ["{}"],
          },
        ],
      },
    });
    yDisk.files.set("q.dat", { data: L, mtimeMs: 20 });
    await x.engine.change({ kind: "rename", from: "p.dat", to: "q.dat" });

    const origApply = yDisk.apply.bind(yDisk);
    yDisk.apply = async (...args) => {
      await origApply(...args);
      throw Error("power");
    };
    await expect(yEngine.pull()).rejects.toThrow("power");
    yDisk.apply = origApply;
    ySt.close();

    const { st } = await cutoverAndJoinY({
      v,
      x,
      yId,
      yDisk,
      priorSession: yUnlock.session,
    });
    expect(
      await retainedContainsExactBytes(
        st,
        st.getRetainedUnrecovered(),
        "q.dat",
        L,
        "pull-write-conflict"
      )
    ).toBe(true);
    expect(await conflictsContainExactBytes(st, "q.dat", L)).toBe(true);
    st.close();
  }, 30_000);

  it("重命名双端均含未上传字节（源 A、目标 L）跨纪元双份完整可恢复", async () => {
    const { v, x, yId, ySt, yUnlock, yDisk, yEngine } = await setupE2Pair();
    const P0 = new Uint8Array([0, 1, 1, 1]);
    const A = new Uint8Array([0, 2, 2, 2, 2]);
    const L = new Uint8Array([0, 3, 3, 3, 3, 3]);
    x.disk.files.set("p.dat", { data: P0, mtimeMs: 10 });
    await x.engine.push("p.dat", P0, 10);
    await yEngine.pull();

    // Y 双端未上传：p.dat 被改为 A，q.dat 新建为 L。
    yDisk.files.set("p.dat", { data: A, mtimeMs: 15 });
    yDisk.files.set("q.dat", { data: L, mtimeMs: 20 });
    await x.engine.change({ kind: "rename", from: "p.dat", to: "q.dat" });

    const origCommit = ySt.commit.bind(ySt);
    ySt.commit = async (batch) => {
      if (batch.seen) throw Error("power");
      await origCommit(batch);
    };
    await expect(yEngine.pull()).rejects.toThrow("power");
    ySt.commit = origCommit;
    ySt.close();

    expect(bytesEqual(yDisk.files.get("q.dat")!.data, L)).toBe(true);
    expect(bytesEqual(yDisk.files.get("p.dat")!.data, A)).toBe(true);

    const { st, engine } = await cutoverAndJoinY({
      v,
      x,
      yId,
      yDisk,
      priorSession: yUnlock.session,
    });
    expect(bytesEqual(yDisk.files.get("q.dat")!.data, L)).toBe(true);
    expect(bytesEqual(yDisk.files.get("p.dat")!.data, A)).toBe(true);
    expect(st.files.get("p.dat")?.blob.plainSha256).toBe(await sha256(A));
    expect(await conflictsContainExactBytes(st, "q.dat", L)).toBe(true);
    expect(
      st
        .getConflicts()
        .some((c) => c.path === "q.dat" && c.mode === "local-held")
    ).toBe(true);
    await engine.pull();
    expect(bytesEqual(yDisk.files.get("q.dat")!.data, L)).toBe(true);
    expect(bytesEqual(yDisk.files.get("p.dat")!.data, A)).toBe(true);
    expect(await conflictsContainExactBytes(st, "q.dat", L)).toBe(true);
    st.close();
  }, 30_000);

  it.each([
    ["before", "none"],
    ["after", "none"],
    ["after", "third"],
    ["after", "remove"],
    ["commit", "remove"],
  ] as const)(
    "文本合并输出 M 在 %s / %s 下跨纪元完整可恢复",
    async (stage, edit) => {
      const { v, x, yId, ySt, yUnlock, yDisk, yEngine } = await setupE2Pair();
      const BASE = "one\ntwo\nthree\n";
      const LOCAL = "one\ntwo\nthree\nlocal\n";
      const REMOTE = "ONE\ntwo\nthree\n";
      const MERGED = utf8("ONE\ntwo\nthree\nlocal\n");
      const THIRD = utf8("third-user-edit\n");

      x.disk.files.set("p.md", { data: utf8(BASE), mtimeMs: 1 });
      await x.engine.push("p.md", utf8(BASE), 1);
      await yEngine.pull();

      yDisk.files.set("p.md", { data: utf8(LOCAL), mtimeMs: 2 });
      x.disk.files.set("p.md", { data: utf8(REMOTE), mtimeMs: 3 });
      await x.engine.push("p.md", utf8(REMOTE), 3);

      const origApply = yDisk.apply.bind(yDisk);
      const origCommit = ySt.commit.bind(ySt);
      yDisk.apply = async (...args) => {
        if (stage === "before") throw Error("power");
        await origApply(...args);
        if (stage === "after") throw Error("power");
      };
      ySt.commit = async (batch) => {
        if (stage === "commit" && batch.seen) throw Error("power");
        await origCommit(batch);
      };
      await expect(yEngine.pull()).rejects.toThrow("power");
      yDisk.apply = origApply;
      ySt.commit = origCommit;
      ySt.close();

      if (edit === "third")
        yDisk.files.set("p.md", { data: THIRD, mtimeMs: 4 });
      if (edit === "remove") yDisk.files.delete("p.md");

      const { st } = await cutoverAndJoinY({
        v,
        x,
        yId,
        yDisk,
        priorSession: yUnlock.session,
      });
      const retained = st.getRetainedUnrecovered();
      expect(
        await retainedContainsExactBytes(
          st,
          retained,
          "p.md",
          MERGED,
          "pull-write-merged"
        )
      ).toBe(true);
      if (edit === "third") {
        expect(bytesEqual(yDisk.files.get("p.md")!.data, THIRD)).toBe(true);
        expect(
          await retainedContainsExactBytes(
            st,
            retained,
            "p.md",
            THIRD,
            "uncertain-materialization"
          )
        ).toBe(true);
      }
      if (edit === "remove") {
        expect(yDisk.files.has("p.md")).toBe(false);
        expect(
          retained.some(
            (r) =>
              r.path === "p.md" &&
              r.sourceKind === "uncertain-materialization" &&
              r.deleted === true
          )
        ).toBe(true);
      }
      st.close();
    },
    30_000
  );

  it("写盘后用户删除文件再跨纪元加入，不静默复活且保留删除意图", async () => {
    const { v, x, yId, ySt, yUnlock, yDisk, yEngine } = await setupE2Pair();
    const R1 = utf8("remote-created");
    x.disk.files.set("f.dat", { data: R1, mtimeMs: 1 });
    await x.engine.push("f.dat", R1, 1);

    const origApply = yDisk.apply.bind(yDisk);
    yDisk.apply = async (...args) => {
      await origApply(...args);
      throw Error("power");
    };
    await expect(yEngine.pull()).rejects.toThrow("power");
    yDisk.apply = origApply;
    ySt.close();

    // 用户删除刚落盘的文件。
    yDisk.files.delete("f.dat");

    const { st, engine } = await cutoverAndJoinY({
      v,
      x,
      yId,
      yDisk,
      priorSession: yUnlock.session,
    });
    expect(yDisk.files.has("f.dat")).toBe(false);
    expect(
      st
        .getRetainedUnrecovered()
        .some(
          (r) =>
            r.path === "f.dat" &&
            r.sourceKind === "uncertain-materialization" &&
            r.deleted === true
        )
    ).toBe(true);
    await engine.pull();
    expect(yDisk.files.has("f.dat")).toBe(false);
    st.close();
  }, 30_000);

  it("大小写碰撞待办 rename（plan.batch.pending）跨纪元保全双方版本", async () => {
    const { v, x, yId, ySt, yUnlock, yDisk, yEngine } = await setupE2Pair();
    const V1 = utf8("upper-case-note");
    const V2 = utf8("lower-case-note");
    yDisk.files.set("Note.md", { data: V1, mtimeMs: 1 });
    await yEngine.push("Note.md", V1, 1);
    x.disk.files.set("note.md", { data: V2, mtimeMs: 2 });
    await x.engine.push("note.md", V2, 2);

    const origCommit = ySt.commit.bind(ySt);
    ySt.commit = async (batch) => {
      if (batch.seen) throw Error("power");
      await origCommit(batch);
    };
    await expect(yEngine.pull()).rejects.toThrow("power");
    ySt.commit = origCommit;
    ySt.close();

    const { st } = await cutoverAndJoinY({
      v,
      x,
      yId,
      yDisk,
      priorSession: yUnlock.session,
    });
    const retained = st.getRetainedUnrecovered();
    const aliases = await st.getCaseAliases();
    // 独立 caseAliases 跨纪元接管后，大小写碰撞要么保留新纪元别名、要么已完成目标改名收敛、要么落入保全
    expect(
      Object.keys(aliases).length > 0 ||
        [...st.files.keys()].some((p) => p.includes(".case-conflict-")) ||
        retained.some((r) => r.sourceKind === "oldPending-rename")
    ).toBe(true);
    const note1 = [...yDisk.files.values()].some((f) => bytesEqual(f.data, V1));
    const note2 = [...yDisk.files.values()].some((f) => bytesEqual(f.data, V2));
    expect(
      note1 || (await retainedContainsExactBytes(st, retained, "Note.md", V1))
    ).toBe(true);
    expect(
      note2 || (await retainedContainsExactBytes(st, retained, "note.md", V2))
    ).toBe(true);
    st.close();
  }, 30_000);

  it.each(["put", "delete", "rename"] as const)(
    "干净 %s 写盘后 IDB 提交前断电跨纪元收敛，无空壳 pull-write-v1 残留",
    async (kind) => {
      const { v, x, yId, ySt, yUnlock, yDisk, yEngine } = await setupE2Pair();
      const B = utf8("base-clean");
      const N = utf8("next-clean");
      if (kind !== "put") {
        x.disk.files.set("c.dat", { data: B, mtimeMs: 1 });
        await x.engine.push("c.dat", B, 1);
        await yEngine.pull();
      }
      if (kind === "put") {
        x.disk.files.set("c.dat", { data: N, mtimeMs: 2 });
        await x.engine.push("c.dat", N, 2);
      } else if (kind === "delete") {
        await x.engine.change({ kind: "delete", path: "c.dat" });
      } else {
        await x.engine.change({ kind: "rename", from: "c.dat", to: "d.dat" });
      }

      const origCommit = ySt.commit.bind(ySt);
      ySt.commit = async (batch) => {
        if (batch.seen) throw Error("power");
        await origCommit(batch);
      };
      await expect(yEngine.pull()).rejects.toThrow("power");
      ySt.commit = origCommit;
      ySt.close();

      const { st } = await cutoverAndJoinY({
        v,
        x,
        yId,
        yDisk,
        priorSession: yUnlock.session,
      });
      expect(await st.getMeta(PULL_PLAN)).toBeUndefined();
      expect(
        st
          .getRetainedUnrecovered()
          .some((r) => r.sourceKind === "pull-write-v1")
      ).toBe(false);
      if (kind === "put")
        expect(decode(yDisk.files.get("c.dat")!.data)).toBe("next-clean");
      if (kind === "delete") expect(yDisk.files.has("c.dat")).toBe(false);
      if (kind === "rename") {
        expect(yDisk.files.has("c.dat")).toBe(false);
        expect(decode(yDisk.files.get("d.dat")!.data)).toBe("base-clean");
      }
      st.close();
    },
    30_000
  );

  it("同纪元文本合并写盘后用户编辑，恢复保留 third 与完整 M", async () => {
    const { yId, ySt, yUnlock, yDisk, yEngine, x, v } = await setupE2Pair();
    const BASE = "one\ntwo\nthree\n";
    const LOCAL = "one\ntwo\nthree\nlocal\n";
    const REMOTE = "ONE\ntwo\nthree\n";
    const MERGED = utf8("ONE\ntwo\nthree\nlocal\n");
    const THIRD = utf8("third-after-merge");

    x.disk.files.set("m.md", { data: utf8(BASE), mtimeMs: 1 });
    await x.engine.push("m.md", utf8(BASE), 1);
    await yEngine.pull();
    yDisk.files.set("m.md", { data: utf8(LOCAL), mtimeMs: 2 });
    x.disk.files.set("m.md", { data: utf8(REMOTE), mtimeMs: 3 });
    await x.engine.push("m.md", utf8(REMOTE), 3);

    const origApply = yDisk.apply.bind(yDisk);
    yDisk.apply = async (...args) => {
      await origApply(...args);
      throw Error("power");
    };
    await expect(yEngine.pull()).rejects.toThrow("power");
    yDisk.apply = origApply;
    ySt.close();

    yDisk.files.set("m.md", { data: THIRD, mtimeMs: 4 });
    const reopened = await StateStore.open(yId);
    const y2 = await SyncEngine.open(
      v.remote,
      reopened,
      yUnlock.session,
      yDisk as unknown as Disk,
      false
    );
    await y2.pull();
    expect(bytesEqual(yDisk.files.get("m.md")!.data, THIRD)).toBe(true);
    const retained = reopened.getRetainedUnrecovered();
    expect(
      await retainedContainsExactBytes(
        reopened,
        retained,
        "m.md",
        THIRD,
        "uncertain-materialization"
      )
    ).toBe(true);
    expect(
      await retainedContainsExactBytes(
        reopened,
        retained,
        "m.md",
        MERGED,
        "pull-write-merged"
      )
    ).toBe(true);
    reopened.close();
  }, 30_000);

  it("损坏的 PULL_PLAN 冲突内联字节或缺失游标时 fail-closed 且不清除旧计划", async () => {
    const { v, x, yId, ySt, yUnlock, yDisk, yEngine } = await setupE2Pair();
    const P = new Uint8Array([0, 1, 2]);
    const L = new Uint8Array([0, 9, 8]);
    x.disk.files.set("p.dat", { data: P, mtimeMs: 1 });
    await x.engine.push("p.dat", P, 1);
    await yEngine.pull();
    yDisk.files.set("q.dat", { data: L, mtimeMs: 2 });
    await x.engine.change({ kind: "rename", from: "p.dat", to: "q.dat" });

    const origCommit = ySt.commit.bind(ySt);
    ySt.commit = async (batch) => {
      if (batch.seen) throw Error("power");
      await origCommit(batch);
    };
    await expect(yEngine.pull()).rejects.toThrow("power");
    ySt.commit = origCommit;

    // 篡改冲突内联字节，必须拒绝清除 PULL_PLAN / PULL_CURSOR。
    const plan = await ySt.getMeta<{
      batch: { conflicts: Array<{ other: { inlineBase64?: string } }> };
    }>(PULL_PLAN);
    expect(plan).toBeDefined();
    plan!.batch.conflicts[0].other.inlineBase64 = encodeBytesBase64(
      new Uint8Array([1, 2, 3])
    );
    await ySt.commit({ metaPut: { [PULL_PLAN]: plan } });
    ySt.close();

    const cut3 = await activateCutover(
      { ...x, remote: v.remote, password: PW2 },
      PW3
    );
    const reopened = await StateStore.open(yId);
    const u3 = await unlockVaultV2({
      remote: v.remote,
      state: reopened,
      password: PW3,
      recoveryCard: cut3.finalCardJson,
    });
    const y3 = await SyncEngine.open(
      v.remote,
      reopened,
      u3.session,
      yDisk as unknown as Disk,
      false
    );
    await expect(
      joinEpoch({
        engine: y3,
        password: PW3,
        secretKeyEncoded: cut3.skE,
        priorSession: yUnlock.session,
        confirmDeletes: true,
      })
    ).rejects.toThrow("哈希不符");
    expect(await reopened.getMeta(PULL_PLAN)).toBeDefined();
    expect(await reopened.getMeta(PULL_CURSOR)).toBeDefined();

    // 删除游标也必须 fail-closed 且不清除计划。
    await reopened.commit({ metaDelete: [PULL_CURSOR] });
    await expect(
      joinEpoch({
        engine: y3,
        password: PW3,
        secretKeyEncoded: cut3.skE,
        priorSession: yUnlock.session,
        confirmDeletes: true,
      })
    ).rejects.toThrow("缺一");
    expect(await reopened.getMeta(PULL_PLAN)).toBeDefined();
    reopened.close();
  }, 30_000);

  it.each([
    ["same", "before", "none"],
    ["same", "before", "mid-join-edit"],
    ["same", "after-target", "none"],
    ["same", "after-third", "none"],
    ["same", "after-remove", "none"],
    ["same", "started-still-before", "none"],
    ["diff", "before", "none"],
    ["diff", "after-target", "none"],
    ["diff", "after-third", "none"],
    ["diff", "after-remove", "none"],
  ] as const)(
    "第27轮 合并终态矩阵 M vs R=%s / %s / %s",
    async (rel, stage, midEdit) => {
      const { v, x, yId, ySt, yUnlock, yDisk, yEngine } = await setupE2Pair();
      const BASE = "one\ntwo\nthree\n";
      const LOCAL = "one\ntwo\nthree\nlocal\n";
      const REMOTE = "ONE\ntwo\nthree\n";
      const MERGED = utf8("ONE\ntwo\nthree\nlocal\n");
      const THIRD = utf8("third-after-merge\n");

      x.disk.files.set("p.md", { data: utf8(BASE), mtimeMs: 1 });
      await x.engine.push("p.md", utf8(BASE), 1);
      await yEngine.pull();

      yDisk.files.set("p.md", { data: utf8(LOCAL), mtimeMs: 2 });
      x.disk.files.set("p.md", { data: utf8(REMOTE), mtimeMs: 3 });
      await x.engine.push("p.md", utf8(REMOTE), 3);

      const origApply = yDisk.apply.bind(yDisk);
      const origCommit = ySt.commit.bind(ySt);
      yDisk.apply = async (...args) => {
        if (stage === "before" || stage === "started-still-before")
          throw Error("power");
        await origApply(...args);
        if (stage.startsWith("after-")) throw Error("power");
      };
      ySt.commit = async (batch) => {
        if (
          stage === "before" &&
          batch.metaPut &&
          PULL_CURSOR in batch.metaPut
        ) {
          const cur = batch.metaPut[PULL_CURSOR] as { started: boolean };
          if (cur.started) throw Error("power");
        }
        await origCommit(batch);
      };
      await expect(yEngine.pull()).rejects.toThrow("power");
      yDisk.apply = origApply;
      ySt.commit = origCommit;
      ySt.close();

      if (stage === "after-third")
        yDisk.files.set("p.md", { data: THIRD, mtimeMs: 4 });
      if (stage === "after-remove") yDisk.files.delete("p.md");

      // M == R：另一已同步设备独立发布与 M 完全相同的字节后再切 E3。
      if (rel === "same") {
        x.disk.files.set("p.md", { data: MERGED, mtimeMs: 5 });
        await x.engine.push("p.md", MERGED, 5);
      }

      const cut3 = await activateCutover(
        { ...x, remote: v.remote, password: PW2 },
        PW3
      );
      const x3St = await StateStore.open(`x3-${crypto.randomUUID()}`);
      const x3Unlock = await unlockVaultV2({
        remote: v.remote,
        state: x3St,
        password: PW3,
        recoveryCard: cut3.finalCardJson,
      });
      const x3Disk = memDisk();
      const x3 = await SyncEngine.open(
        v.remote,
        x3St,
        x3Unlock.session,
        x3Disk as unknown as Disk,
        false
      );
      await initFreshEpochDevice({
        engine: x3,
        verifyLocalDiskEmpty: async () => true,
      });

      const reopened = await StateStore.open(yId);
      const u3 = await unlockVaultV2({
        remote: v.remote,
        state: reopened,
        password: PW3,
        recoveryCard: cut3.finalCardJson,
      });
      const y3 = await SyncEngine.open(
        v.remote,
        reopened,
        u3.session,
        yDisk as unknown as Disk,
        false
      );

      let activeSt = reopened;
      let activeY = y3;
      if (midEdit === "mid-join-edit") {
        const origJoinCommit = reopened.commitEpochJoin.bind(reopened);
        reopened.commitEpochJoin = async (a) => {
          await origJoinCommit(a);
          throw Error("mid-join-power");
        };
        await expect(
          joinEpoch({
            engine: y3,
            password: PW3,
            secretKeyEncoded: cut3.skE,
            priorSession: yUnlock.session,
            confirmDeletes: true,
          })
        ).rejects.toThrow("mid-join-power");
        reopened.close();
        yDisk.files.set("p.md", { data: THIRD, mtimeMs: 6 });
        activeSt = await StateStore.open(yId);
        const u3b = await unlockVaultV2({
          remote: v.remote,
          state: activeSt,
          password: PW3,
          recoveryCard: cut3.finalCardJson,
        });
        activeY = await SyncEngine.open(
          v.remote,
          activeSt,
          u3b.session,
          yDisk as unknown as Disk,
          false
        );
        expect(
          (
            await resumeEpochJoin({
              engine: activeY,
              password: PW3,
              secretKeyEncoded: cut3.skE,
              priorSession: yUnlock.session,
              confirmDeletes: true,
            })
          ).status
        ).toBe("completed");
      } else {
        expect(
          (
            await joinEpoch({
              engine: y3,
              password: PW3,
              secretKeyEncoded: cut3.skE,
              priorSession: yUnlock.session,
              confirmDeletes: true,
            })
          ).status
        ).toBe("completed");
      }

      const label = `${rel}/${stage}/${midEdit}`;
      expect(await activeSt.getMeta(PULL_PLAN), label).toBeUndefined();
      // 冷启动执行完整 Cycle，验证不会静默反向推送旧 L 覆盖 M。
      await new Cycle(
        activeY,
        yDisk as unknown as ConstructorParameters<typeof Cycle>[1]
      ).run(new AbortController().signal);
      await x3.pull();

      const retained = activeSt.getRetainedUnrecovered();
      const expectedRemote = rel === "same" ? MERGED : utf8(REMOTE);
      expect(
        bytesEqual(
          x3Disk.files.get("p.md")?.data ?? new Uint8Array(),
          expectedRemote
        ),
        label
      ).toBe(true);
      expect((await activeSt.getSeen())?.[activeY.deviceId] ?? 0, label).toBe(
        0
      );

      if (
        rel === "same" &&
        midEdit === "none" &&
        (stage === "before" || stage === "after-target")
      ) {
        expect(retained, label).toHaveLength(0);
        expect(
          bytesEqual(yDisk.files.get("p.md")?.data ?? new Uint8Array(), MERGED),
          label
        ).toBe(true);
      } else {
        expect(
          retained.some((r) => r.path === "p.md"),
          `${label}: held 必须有持久保全记录`
        ).toBe(true);
        if (rel === "diff") {
          expect(
            await retainedContainsExactBytes(
              activeSt,
              retained,
              "p.md",
              MERGED,
              "pull-write-merged"
            ),
            label
          ).toBe(true);
        }
        if (stage === "after-third" || midEdit === "mid-join-edit") {
          expect(
            bytesEqual(
              yDisk.files.get("p.md")?.data ?? new Uint8Array(),
              THIRD
            ),
            label
          ).toBe(true);
          expect(
            await retainedContainsExactBytes(
              activeSt,
              retained,
              "p.md",
              THIRD,
              "uncertain-materialization"
            ),
            label
          ).toBe(true);
        }
        if (stage === "after-remove") {
          expect(yDisk.files.has("p.md"), label).toBe(false);
          expect(
            retained.some(
              (r) =>
                r.path === "p.md" &&
                r.sourceKind === "uncertain-materialization" &&
                r.deleted === true
            ),
            label
          ).toBe(true);
        }
        if (stage === "started-still-before") {
          expect(
            bytesEqual(
              yDisk.files.get("p.md")?.data ?? new Uint8Array(),
              utf8(LOCAL)
            ),
            label
          ).toBe(true);
          expect(
            await retainedContainsExactBytes(
              activeSt,
              retained,
              "p.md",
              utf8(LOCAL),
              "uncertain-materialization"
            ),
            label
          ).toBe(true);
          // 连续再切 E4 后持久保全仍在，且显式裁决 take-remote 可收敛至 M。
          const cut4 = await activateCutover(
            {
              st: x3St,
              session: x3Unlock.session,
              disk: x3Disk,
              engine: x3,
              remote: v.remote,
              password: PW3,
            },
            "pw-e4-takeover"
          );
          activeSt.close();
          const st4 = await StateStore.open(yId);
          const u4 = await unlockVaultV2({
            remote: v.remote,
            state: st4,
            password: "pw-e4-takeover",
            recoveryCard: cut4.finalCardJson,
          });
          const y4 = await SyncEngine.open(
            v.remote,
            st4,
            u4.session,
            yDisk as unknown as Disk,
            false
          );
          expect(
            (
              await joinEpoch({
                engine: y4,
                password: "pw-e4-takeover",
                secretKeyEncoded: cut4.skE,
                priorSession: u3.session,
                confirmDeletes: true,
              })
            ).status
          ).toBe("completed");
          const held4 = st4
            .getRetainedUnrecovered()
            .filter((r) => r.path === "p.md");
          expect(
            await retainedContainsExactBytes(
              st4,
              held4,
              "p.md",
              utf8(LOCAL),
              "uncertain-materialization"
            ),
            label
          ).toBe(true);
          await resolveRetainedHeld(y4, "p.md", "take-remote", undefined, {
            confirmRecords: held4.map(retainedConfirmationFor),
          });
          expect(
            bytesEqual(
              yDisk.files.get("p.md")?.data ?? new Uint8Array(),
              MERGED
            ),
            label
          ).toBe(true);
          expect(
            st4.getRetainedUnrecovered().filter((r) => r.path === "p.md"),
            label
          ).toHaveLength(0);
          st4.close();
          x3St.close();
          return;
        }
      }

      activeSt.close();
      x3St.close();
    },
    30_000
  );
});
