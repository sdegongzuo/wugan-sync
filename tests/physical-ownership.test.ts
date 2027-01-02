import { describe, expect, test, vi } from "vitest";
import { emptyAttachmentState } from "../src/core/attachments";
import { normalizeSyncPath } from "../src/core/path";
import type { Op } from "../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { downloadAttachment, evictAttachment } from "../src/sync/attachments";
import { Cycle } from "../src/sync/cycle";
import { SyncEngine } from "../src/sync/engine";
import { assertUniqueAliasPhysicalOwnership } from "../src/sync/epoch-join-guard";
import { PhysicalOwnershipTable } from "../src/sync/physical-ownership";
import { trackWrites } from "./helpers/epoch-harness";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

type Session = {
  keys: Awaited<ReturnType<typeof createEnvelopeKeysOnly>>;
  vaultId: string;
};
const foldOf = (p: string) => normalizeSyncPath(p).foldPath;

function createCaseDisk() {
  const files = new Map<string, string>();
  const ctrl = {
    ignoredFn: undefined as ((p: string) => boolean) | undefined,
    exceedsFn: undefined as
      | ((size: number, path?: string) => boolean)
      | undefined,
    opsLog: [] as Op[],
    beforeApply: undefined as ((op: Op) => void | Promise<void>) | undefined,
    afterApply: undefined as ((op: Op) => void | Promise<void>) | undefined,
  };
  const findKey = (p: string) => {
    const k = foldOf(p);
    return [...files.keys()].find((key) => foldOf(key) === k);
  };
  const raw = {
    list: () =>
      [...files].map(([path, text]) => ({
        path,
        size: text.length,
        mtimeMs: 1,
      })),
    async read(path: string) {
      const key = findKey(path);
      return key === undefined
        ? null
        : { data: utf8(files.get(key)!), mtimeMs: 1 };
    },
    async size(path: string) {
      const key = findKey(path);
      return key === undefined ? null : files.get(key)!.length;
    },
    ignored: (p: string) => ctrl.ignoredFn?.(p) ?? false,
    exceedsLimit: (s: number, p?: string) => ctrl.exceedsFn?.(s, p) ?? false,
    async apply(op: Op, content?: Bytes) {
      ctrl.opsLog.push(op);
      await ctrl.beforeApply?.(op);
      if (op.kind === "put") {
        for (const key of [...files.keys()])
          if (foldOf(key) === foldOf(op.path) && key !== op.path)
            files.delete(key);
        files.set(op.path, decode(content!));
      } else if (op.kind === "delete") {
        const key = findKey(op.path);
        if (key !== undefined) files.delete(key);
      } else {
        const from = findKey(op.from);
        if (from === undefined) throw new Error("missing rename source");
        const to = findKey(op.to);
        if (to !== undefined && to !== from)
          throw new Error("Destination file already exists!");
        const text = files.get(from)!;
        files.delete(from);
        files.set(op.to, text);
      }
      await ctrl.afterApply?.(op);
    },
  };
  return {
    disk: raw,
    files,
    ctrl,
    text: (p: string) => {
      const key = findKey(p);
      return key === undefined ? undefined : files.get(key);
    },
    setLocal: (p: string, text: string) => {
      files.set(p, text);
    },
    removeLocal: (p: string) => {
      const key = findKey(p);
      if (key !== undefined) files.delete(key);
    },
  };
}

async function openDev(
  remote: FakeRemoteStore,
  session: Session,
  dbName = crypto.randomUUID(),
  existingDisk?: ReturnType<typeof createCaseDisk>
) {
  const state = await StateStore.open(dbName);
  const d = existingDisk ?? createCaseDisk();
  const engine = await SyncEngine.open(remote, state, session, d.disk);
  return { dbName, state, d, engine };
}

async function setupAliasVault() {
  const remote = new FakeRemoteStore();
  const keys = await createEnvelopeKeysOnly();
  const session: Session = { keys, vaultId: crypto.randomUUID() };
  const a = await openDev(remote, session);
  const b = await openDev(remote, session);
  let now = 2000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  try {
    a.d.setLocal("Shared.md", "内容-A");
    await a.engine.push("Shared.md", utf8("内容-A"), 2000);
    now = 3000;
    b.d.setLocal("shared.md", "内容-B");
    await b.engine.push("shared.md", utf8("内容-B"), 3000);
  } finally {
    clock.mockRestore();
  }
  const c = await openDev(remote, session);
  await c.engine.pull();
  const copyPath = (await c.state.getCaseAliases())["shared.md"]?.localPath;
  expect(copyPath).toBeTruthy();
  a.state.close();
  b.state.close();
  return { remote, session, c, copyPath: copyPath! };
}

async function pushIndependentQ(
  remote: FakeRemoteStore,
  session: Session,
  Q: string,
  text: string
) {
  const d = await openDev(remote, session);
  await d.engine.pull();
  d.d.setLocal(Q, text);
  await d.engine.push(Q, utf8(text), 4000);
  return d;
}

async function expectTwoColdCyclesClean(
  engine: SyncEngine,
  disk: ReturnType<typeof createCaseDisk>["disk"]
) {
  for (let i = 0; i < 2; i++) {
    const s = await new Cycle(engine, disk).run(new AbortController().signal);
    expect(s.pushed).toBe(0);
  }
}

describe("全局物理路径所有权契约（R8 根因验收）", () => {
  test("R8 P0-1 精确时序：取消忽略后未物化 Q 直接收到远端删除，只清逻辑基线与缺盘状态，不动他人 Q", async () => {
    for (const sameDigest of [true, false]) {
      const { remote, session, c, copyPath: Q } = await setupAliasVault();
      c.d.ctrl.ignoredFn = (p) => p === Q;
      const d = await pushIndependentQ(
        remote,
        session,
        Q,
        sameDigest ? "内容-B" : "独立-X"
      );
      await c.engine.pull();
      expect((await c.state.getScopeSkipped())[Q]).toBeDefined();
      expect((await c.state.getCaseAliases())["shared.md"]?.localPath).toBe(Q);
      expect(c.d.text(Q)).toBe("内容-B");

      c.d.ctrl.ignoredFn = undefined;
      d.d.removeLocal(Q);
      await d.engine.change({ kind: "delete", path: Q });
      const writes = trackWrites(remote);
      await c.engine.pull();
      expect(writes.put).toBe(0);
      expect(c.d.text(Q)).toBe("内容-B");
      expect(c.d.text("Shared.md")).toBe("内容-A");
      expect((await c.state.getCaseAliases())["shared.md"]?.localPath).toBe(Q);
      expect(c.state.files.has("shared.md")).toBe(true);
      expect(c.state.files.has(Q)).toBe(false);
      expect((await c.state.getScopeSkipped())[Q]).toBeUndefined();
      await expectTwoColdCyclesClean(c.engine, c.d.disk);
      expect(c.d.text(Q)).toBe("内容-B");
      assertUniqueAliasPhysicalOwnership(
        [...c.state.files.keys()],
        await c.state.getCaseAliases()
      );
      c.state.close();
      d.state.close();
    }
  }, 30_000);

  test("取消忽略后 reconcileScope 把被占 Q 物化到独立新物理路径 Q2（零额外 push），后续 PUT/DELETE 只作用 Q2", async () => {
    const { remote, session, c, copyPath: Q } = await setupAliasVault();
    c.d.ctrl.ignoredFn = (p) => p === Q;
    const d = await pushIndependentQ(remote, session, Q, "独立-X");
    await c.engine.pull();
    expect((await c.state.getScopeSkipped())[Q]).toBeDefined();
    c.d.ctrl.ignoredFn = undefined;

    const writes = trackWrites(remote);
    await c.engine.reconcileScope();
    expect(writes.put).toBe(0);
    const aliases = await c.state.getCaseAliases();
    expect(aliases["shared.md"]?.localPath).toBe(Q);
    const q2 = aliases[Q]?.localPath;
    expect(q2).toBeTruthy();
    if (!q2) throw new Error("missing q2");
    expect(foldOf(q2)).not.toBe(foldOf(Q));
    expect(c.d.text(Q)).toBe("内容-B");
    expect(c.d.text(q2)).toBe("独立-X");
    expect((await c.state.getScopeSkipped())[Q]).toBeUndefined();
    await expectTwoColdCyclesClean(c.engine, c.d.disk);

    d.d.setLocal(Q, "独立-X2");
    await d.engine.push(Q, utf8("独立-X2"), 5000);
    await c.engine.pull();
    expect(c.d.text(q2)).toBe("独立-X2");
    expect(c.d.text(Q)).toBe("内容-B");

    d.d.removeLocal(Q);
    await d.engine.change({ kind: "delete", path: Q });
    await c.engine.pull();
    expect(c.d.text(q2)).toBeUndefined();
    expect(c.d.text(Q)).toBe("内容-B");
    expect((await c.state.getCaseAliases())[Q]).toBeUndefined();
    expect((await c.state.getCaseAliases())["shared.md"]?.localPath).toBe(Q);
    await expectTwoColdCyclesClean(c.engine, c.d.disk);
    expect(c.d.text(Q)).toBe("内容-B");
    c.state.close();
    d.state.close();
  }, 30_000);

  test("前置状态矩阵（忽略 / 超限云-only / evicted / 正常物化）× 取消限制后 PUT/DELETE/RENAME 不碰他人物理字节", async () => {
    const preStates = [
      "ignored",
      "oversize",
      "evicted",
      "materialized",
    ] as const;
    const actions = ["put", "delete", "rename"] as const;
    for (const pre of preStates) {
      for (const act of actions) {
        const label = `${pre}-${act}`;
        const { remote, session, c, copyPath: Q } = await setupAliasVault();
        if (pre === "ignored") {
          c.d.ctrl.ignoredFn = (p) => p === Q;
        } else if (pre === "oversize") {
          c.d.ctrl.exceedsFn = (_s, p) => p === Q;
        }
        if (pre === "evicted") {
          const sha = await sha256(utf8("旧版"));
          await c.state.commit({
            attachmentState: {
              ...emptyAttachmentState(),
              entries: {
                [Q]: {
                  status: "evicted",
                  plainSha256: sha,
                  plainSize: utf8("旧版").length,
                  updatedAtMs: 1,
                },
              },
            },
          });
        }
        const d = await pushIndependentQ(remote, session, Q, "独立-首版");
        await c.engine.pull();
        if (pre !== "materialized") {
          expect(await c.state.getScopeSkipped()).toHaveProperty(Q);
        }
        c.d.ctrl.ignoredFn = undefined;
        c.d.ctrl.exceedsFn = undefined;
        c.d.ctrl.opsLog.length = 0;

        if (act === "put") {
          d.d.setLocal(Q, "独立-二版");
          await d.engine.push(Q, utf8("独立-二版"), 5000);
        } else if (act === "delete") {
          d.d.removeLocal(Q);
          await d.engine.change({ kind: "delete", path: Q });
        } else {
          d.d.removeLocal(Q);
          d.d.setLocal("moved-q.md", "独立-首版");
          await d.engine.change({ kind: "rename", from: Q, to: "moved-q.md" });
        }
        await c.engine.pull();

        // 独立 oracle：任何磁盘 put/delete/rename 都绝不触碰别名物理 Q 或胜者 Shared.md
        for (const op of c.d.ctrl.opsLog) {
          if (op.kind === "put")
            expect(foldOf(op.path), label).not.toBe(foldOf(Q));
          if (op.kind === "delete")
            expect(foldOf(op.path), label).not.toBe(foldOf(Q));
          if (op.kind === "rename") {
            expect(foldOf(op.from), label).not.toBe(foldOf(Q));
            expect(foldOf(op.to), label).not.toBe(foldOf(Q));
          }
        }
        expect(c.d.text(Q), label).toBe("内容-B");
        expect(c.d.text("Shared.md"), label).toBe("内容-A");
        expect(
          (await c.state.getCaseAliases())["shared.md"]?.localPath,
          label
        ).toBe(Q);
        if (act === "put") {
          if (pre === "evicted") {
            expect(
              (await c.state.getAttachmentState()).entries[Q]?.plainSha256
            ).toBe(await sha256(utf8("独立-二版")));
            expect(c.d.text(Q)).toBe("内容-B");
          } else {
            const logicalQPhys = (await c.state.getCaseAliases())[Q]?.localPath;
            expect(c.d.text(logicalQPhys ?? Q), label).toBe("独立-二版");
          }
        } else if (act === "delete") {
          expect(c.state.files.has(Q), label).toBe(false);
        } else if (pre === "evicted") {
          expect(
            (await c.state.getAttachmentState()).entries["moved-q.md"]
          ).toBeDefined();
          expect(c.d.text("moved-q.md"), label).toBeUndefined();
        } else {
          expect(c.d.text("moved-q.md"), label).toBe("独立-首版");
        }
        await expectTwoColdCyclesClean(c.engine, c.d.disk);
        c.state.close();
        d.state.close();
      }
    }
  }, 30_000);

  test("RENAME 源未物化/目标撞别名与两端冲突均只改归属自己的路径，另含 case-only rename 正向收敛", async () => {
    {
      const { remote, session, c, copyPath: Q } = await setupAliasVault();
      c.d.ctrl.ignoredFn = (p) => p === Q;
      const d = await pushIndependentQ(remote, session, Q, "独立-Q");
      await c.engine.pull();
      c.d.ctrl.ignoredFn = undefined;
      d.d.removeLocal(Q);
      d.d.setLocal("dst-normal.md", "独立-Q");
      await d.engine.change({ kind: "rename", from: Q, to: "dst-normal.md" });
      await c.engine.pull();
      expect(c.d.text(Q)).toBe("内容-B");
      expect(c.d.text("dst-normal.md")).toBe("独立-Q");
      expect((await c.state.getCaseAliases())["shared.md"]?.localPath).toBe(Q);
      await expectTwoColdCyclesClean(c.engine, c.d.disk);
      c.state.close();
      d.state.close();
    }
    {
      const { remote, session, c, copyPath: Q } = await setupAliasVault();
      const d = await openDev(remote, session);
      await d.engine.pull();
      d.d.setLocal("src-normal.md", "普通源内容");
      await d.engine.push("src-normal.md", utf8("普通源内容"), 4000);
      await c.engine.pull();
      d.d.removeLocal("src-normal.md");
      d.d.setLocal(Q, "普通源内容");
      await d.engine.change({ kind: "rename", from: "src-normal.md", to: Q });
      await c.engine.pull();
      expect(c.d.text(Q)).toBe("内容-B");
      const targetPhys = (await c.state.getCaseAliases())[Q]?.localPath ?? Q;
      expect(c.d.text(targetPhys)).toBe("普通源内容");
      await expectTwoColdCyclesClean(c.engine, c.d.disk);
      c.state.close();
      d.state.close();
    }
    {
      const { remote, session, c } = await setupAliasVault();
      const d = await openDev(remote, session);
      await d.engine.pull();
      d.d.setLocal("CaseOnly.md", "co");
      await d.engine.push("CaseOnly.md", utf8("co"), 4000);
      await c.engine.pull();
      d.d.removeLocal("CaseOnly.md");
      d.d.setLocal("caseonly.md", "co");
      await d.engine.change({
        kind: "rename",
        from: "CaseOnly.md",
        to: "caseonly.md",
      });
      await c.engine.pull();
      expect(c.d.text("caseonly.md")).toBe("co");
      await expectTwoColdCyclesClean(c.engine, c.d.disk);
      c.state.close();
      d.state.close();
    }
  }, 30_000);

  test("reconcileScope 分配 Q2 在写盘前与写盘后/alias落账前断电，重开 IDB 后按原计划恢复且归属闭合", async () => {
    for (const point of ["before-apply", "after-apply"] as const) {
      const { remote, session, c, copyPath: Q } = await setupAliasVault();
      c.d.ctrl.ignoredFn = (p) => p === Q;
      const d = await pushIndependentQ(remote, session, Q, "独立-断电");
      await c.engine.pull();
      c.d.ctrl.ignoredFn = undefined;

      let fired = false;
      const inject = (op: Op) => {
        if (!fired && op.kind === "put" && foldOf(op.path) !== foldOf(Q)) {
          fired = true;
          throw new Error(`power-cut-${point}`);
        }
      };
      if (point === "before-apply") c.d.ctrl.beforeApply = inject;
      else c.d.ctrl.afterApply = inject;
      await expect(c.engine.reconcileScope()).rejects.toThrow(
        `power-cut-${point}`
      );
      expect(fired).toBe(true);
      c.d.ctrl.beforeApply = undefined;
      c.d.ctrl.afterApply = undefined;

      const oldDbName = c.dbName;
      const savedDisk = c.d;
      c.state.close();
      const st2 = await StateStore.open(oldDbName);
      const eng2 = await SyncEngine.open(remote, st2, session, savedDisk.disk);
      await eng2.pull();
      if (point === "before-apply") await eng2.reconcileScope();

      expect(savedDisk.text(Q)).toBe("内容-B");
      expect(savedDisk.text("Shared.md")).toBe("内容-A");
      const aliases = await st2.getCaseAliases();
      expect(aliases["shared.md"]?.localPath).toBe(Q);
      const q2 = aliases[Q]?.localPath;
      expect(q2).toBeTruthy();
      if (!q2) throw new Error("missing q2");
      expect(foldOf(q2)).not.toBe(foldOf(Q));
      if (point === "after-apply") expect(savedDisk.text(q2)).toBe("独立-断电");
      assertUniqueAliasPhysicalOwnership(
        [...st2.files.keys()].filter(
          (p) =>
            !(st2.getRetainedUnrecovered() ?? []).some(
              (r) => foldOf(r.path) === foldOf(p)
            )
        ),
        aliases
      );
      await expectTwoColdCyclesClean(eng2, savedDisk.disk);
      expect(savedDisk.text(Q)).toBe("内容-B");
      st2.close();
      d.state.close();
    }
  }, 30_000);

  test("裁决表单测：缺盘别名仍有预留、held/retained 占位不被分配、readForLogical 区分四种结果", async () => {
    const d = createCaseDisk();
    const table = PhysicalOwnershipTable.build({
      caseAliases: {
        "shared.md": { localPath: "Q.md", materializedSha256: "abc" },
      },
      protectedPaths: ["held.md"],
    });
    expect(table.ownerOf("Q.md")).toBe("shared.md");
    expect(table.physPathFor("shared.md")).toBe("Q.md");
    expect(await table.readForLogical("Q.md", d.disk)).toEqual({
      kind: "foreign",
      owner: "shared.md",
    });
    expect(await table.readForLogical("shared.md", d.disk)).toEqual({
      kind: "absent",
    });
    expect(await table.readForLogical("held.md", d.disk)).toEqual({
      kind: "unknown",
    });
    expect(table.isForeign("independent-Q", "Q.md")).toBe(true);
    expect(table.isForeign("shared.md", "Q.md")).toBe(false);

    d.setLocal("Q.md", "内容-B");
    d.ctrl.ignoredFn = undefined;
    const sharedRead = await table.readForLogical("shared.md", d.disk);
    expect(sharedRead.kind).toBe("present");
    expect(
      (
        await table.readForLogical(
          "shared.md",
          d.disk,
          (p) => p === "shared.md"
        )
      ).kind
    ).toBe("unknown");

    const alloc = await table.reserveFree(
      "other",
      "Q.md",
      (base, n) => `${base}-${n}`,
      async () => true
    );
    expect(alloc).toBe("Q.md-1");
    const alloc2 = await table.reserveFree(
      "other2",
      "held.md",
      (base, n) => `${base}-${n}`,
      async () => true
    );
    expect(alloc2).toBe("held.md-1");
  });

  test("附件按需下载未物化 foreign Q（同/异摘要）必须分配独立 Q2，随后删除任一方互不殃及", async () => {
    for (const sameDigest of [true, false]) {
      const { remote, session, c, copyPath: Q } = await setupAliasVault();
      const indepText = sameDigest ? "内容-B" : "独立附件内容";
      c.d.ctrl.ignoredFn = (p) => p === Q;
      const d = await pushIndependentQ(remote, session, Q, indepText);
      await c.engine.pull();
      expect(await c.state.getScopeSkipped()).toHaveProperty(Q);
      c.d.ctrl.ignoredFn = undefined;

      const writes = trackWrites(remote);
      const res = await downloadAttachment(c.engine, Q);
      expect(res.status).toBe("downloaded");
      expect(writes.put).toBe(0);
      const aliases = await c.state.getCaseAliases();
      const q2 = aliases[Q]?.localPath;
      expect(q2).toBeTruthy();
      if (!q2) throw new Error("missing q2");
      expect(foldOf(q2)).not.toBe(foldOf(Q));
      expect(c.d.text(q2)).toBe(indepText);
      expect(c.d.text(Q)).toBe("内容-B");
      expect(await c.state.getScopeSkipped()).not.toHaveProperty(Q);
      expect(aliases["shared.md"]?.localPath).toBe(Q);
      assertUniqueAliasPhysicalOwnership([...c.state.files.keys()], aliases);
      await expectTwoColdCyclesClean(c.engine, c.d.disk);

      // 远端合法删除 P（shared.md）触发 alias 删除，绝不能误伤已物化到 Q2 的独立 Q
      await d.engine.pull();
      const dAliasP =
        (await d.state.getCaseAliases())["shared.md"]?.localPath ?? "shared.md";
      d.d.removeLocal(dAliasP);
      await d.engine.change({ kind: "delete", path: "shared.md" });
      await c.engine.pull();
      expect(c.d.text(q2)).toBe(indepText);
      expect((await c.state.getCaseAliases())[Q]?.localPath).toBe(q2);
      expect(await c.state.getScopeSkipped()).not.toHaveProperty(Q);
      await expectTwoColdCyclesClean(c.engine, c.d.disk);
      expect(c.d.text(q2)).toBe(indepText);
      c.state.close();
      d.state.close();
    }
  }, 30_000);

  test("附件释放未物化 foreign Q 安全拒绝不动盘；已物化 Q2 只释放 Q2，随后删除独立 Q 不伤胜方", async () => {
    for (const sameDigest of [true, false]) {
      const { remote, session, c, copyPath: Q } = await setupAliasVault();
      c.d.ctrl.ignoredFn = (p) => p === Q;
      const d = await pushIndependentQ(
        remote,
        session,
        Q,
        sameDigest ? "内容-B" : "独立-B2"
      );
      await c.engine.pull();
      c.d.ctrl.ignoredFn = undefined;
      await c.state.commit({
        removePending: (await c.state.pending()).map((p) => p.opId),
      });

      c.d.ctrl.opsLog.length = 0;
      await expect(evictAttachment(c.engine, Q)).rejects.toThrow(
        "没有独立的本地物理副本"
      );
      expect(c.d.ctrl.opsLog).toEqual([]);
      expect(c.d.text(Q)).toBe("内容-B");
      expect(c.d.text("Shared.md")).toBe("内容-A");

      await downloadAttachment(c.engine, Q);
      const q2 = (await c.state.getCaseAliases())[Q]?.localPath;
      expect(q2).toBeTruthy();
      if (!q2) throw new Error("missing q2");
      c.d.ctrl.opsLog.length = 0;
      const ev = await evictAttachment(c.engine, Q);
      expect(ev.freedBytes).toBeGreaterThan(0);
      expect(c.d.text(q2)).toBeUndefined();
      expect(c.d.text(Q)).toBe("内容-B");
      for (const op of c.d.ctrl.opsLog) {
        if (op.kind === "delete") expect(foldOf(op.path)).not.toBe(foldOf(Q));
      }
      expect((await c.state.getAttachmentState()).entries[Q]?.status).toBe(
        "evicted"
      );
      expect((await c.state.getCaseAliases())[Q]?.localPath).toBe(q2);

      d.d.removeLocal(Q);
      await d.engine.change({ kind: "delete", path: Q });
      await c.engine.pull();
      expect(c.d.text(Q)).toBe("内容-B");
      await expectTwoColdCyclesClean(c.engine, c.d.disk);
      expect(c.d.text(Q)).toBe("内容-B");
      c.state.close();
      d.state.close();
    }
  }, 30_000);

  test("held 冲突路径遇到 reconcileScope 与按需下载均 0 写盘、不分配 Q2", async () => {
    const { remote, session, c, copyPath: Q } = await setupAliasVault();
    c.d.ctrl.ignoredFn = (p) => p === Q;
    const d = await pushIndependentQ(remote, session, Q, "held-独立内容");
    await c.engine.pull();
    c.d.ctrl.ignoredFn = undefined;
    const hex = await sha256(utf8("held-独立内容"));
    await c.state.commit({
      conflicts: [
        {
          id: `held-${Q}`,
          path: Q,
          kind: "edit",
          mode: "local-held",
          current: {
            deviceId: c.engine.deviceId,
            createdAtMs: 1,
            plainSha256: hex,
            plainSize: 3,
          },
          other: {
            deviceId: d.engine.deviceId,
            createdAtMs: 1,
            plainSha256: hex,
            plainSize: 3,
          },
          detectedAtMs: Date.now(),
        },
      ],
    });
    c.d.ctrl.opsLog.length = 0;
    await c.engine.reconcileScope();
    expect(c.d.ctrl.opsLog).toEqual([]);
    expect((await c.state.getCaseAliases())[Q]).toBeUndefined();
    expect(await c.state.getScopeSkipped()).toHaveProperty(Q);
    expect(c.d.text(Q)).toBe("内容-B");
    await expect(evictAttachment(c.engine, Q)).rejects.toThrow();
    expect(c.d.text(Q)).toBe("内容-B");
    c.state.close();
    d.state.close();
  }, 30_000);

  test("附件下载/释放作为未完成 PULL_PLAN 的恢复入口：先屏障恢复再授权，无 Q3 与孤儿、零误推", async () => {
    const scenarios = [
      { mode: "evict", point: "after-apply" },
      { mode: "download", point: "before-apply" },
      { mode: "download", point: "after-apply" },
    ] as const;
    for (const { mode, point } of scenarios) {
      const { remote, session, c, copyPath: Q } = await setupAliasVault();
      const indepText = "独立-断电专属内容";
      c.d.ctrl.ignoredFn = (p) => p === Q;
      const d = await pushIndependentQ(remote, session, Q, indepText);
      await c.engine.pull();
      c.d.ctrl.ignoredFn = undefined;
      await c.state.commit({
        removePending: (await c.state.pending()).map((p) => p.opId),
      });

      let fired = false;
      const inject = (op: Op) => {
        if (!fired && op.kind === "put" && foldOf(op.path) !== foldOf(Q)) {
          fired = true;
          throw new Error(`power-cut-${point}`);
        }
      };
      if (point === "before-apply") c.d.ctrl.beforeApply = inject;
      else c.d.ctrl.afterApply = inject;
      await expect(c.engine.reconcileScope()).rejects.toThrow(
        `power-cut-${point}`
      );
      expect(fired).toBe(true);
      c.d.ctrl.beforeApply = undefined;
      c.d.ctrl.afterApply = undefined;

      const dbName = c.dbName;
      const savedDisk = c.d;
      c.state.close();

      const st2 = await StateStore.open(dbName);
      const eng2 = await SyncEngine.open(remote, st2, session, savedDisk.disk);
      if (mode === "evict") {
        await evictAttachment(eng2, Q);
        const q2 = (await st2.getCaseAliases())[Q]?.localPath;
        expect(q2).toBeTruthy();
        if (!q2) throw new Error("missing q2 after evict");
        expect(savedDisk.text(Q)).toBe("内容-B");
        expect(savedDisk.text(q2)).toBeUndefined();
        expect((await st2.getAttachmentState()).entries[Q]?.status).toBe(
          "evicted"
        );
        await expectTwoColdCyclesClean(eng2, savedDisk.disk);
        expect(savedDisk.text(Q)).toBe("内容-B");
      } else {
        const writes = trackWrites(remote);
        await downloadAttachment(eng2, Q);
        expect(writes.put).toBe(0);
        const aliases = await st2.getCaseAliases();
        const q2 = aliases[Q]?.localPath;
        expect(q2).toBeTruthy();
        if (!q2) throw new Error("missing q2 after download");
        expect(foldOf(q2)).not.toBe(foldOf(Q));
        expect(aliases["shared.md"]?.localPath).toBe(Q);
        expect(savedDisk.text(Q)).toBe("内容-B");
        expect(savedDisk.text("Shared.md")).toBe("内容-A");

        const copiesWithIndep = [...savedDisk.files.entries()].filter(
          ([, text]) => text === indepText
        );
        expect(copiesWithIndep.map(([p]) => p)).toEqual([q2]);
        expect(await st2.getScopeSkipped()).not.toHaveProperty(Q);

        await expectTwoColdCyclesClean(eng2, savedDisk.disk);
        expect(savedDisk.text(q2)).toBe(indepText);
        expect(savedDisk.text(Q)).toBe("内容-B");
        expect((await st2.getCaseAliases())[Q]?.localPath).toBe(q2);
      }
      st2.close();
      d.state.close();
    }
  }, 30_000);
});
