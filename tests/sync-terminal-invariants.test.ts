import { describe, expect, it } from "vitest";
import { type Bytes, sha256, utf8 } from "../src/crypto/bytes";
import { PULL_CURSOR, PULL_PLAN, StateStore } from "../src/local/state-store";
import {
  decodeBytesBase64,
  resolveConflictWithRemote,
  resolveRetainedHeld,
} from "../src/sync/conflicts";
import { Cycle } from "../src/sync/cycle";
import type { Disk } from "../src/sync/engine";
import { SyncEngine } from "../src/sync/engine";
import { joinEpoch } from "../src/sync/engine-join";
import { initFreshEpochDevice } from "../src/sync/epoch-fresh-init";
import {
  assertDurableHeldPaths,
  isDurableHeldConflict,
  isRetainedHeldRecord,
  type RetainedUnrecoveredRecord,
  retainedConfirmationFor,
} from "../src/sync/epoch-join-guard";
import { unlockVaultV2 } from "../src/sync/vault-v2";
import {
  activateCutover,
  memDisk,
  openFreshE2Device,
  setupE1Vault,
} from "./epoch-round2-helpers";

const PW2 = "pw-inv-e2";
const PW3 = "pw-inv-e3";
const PW4 = "pw-inv-e4";

// Deterministic Mulberry32 PRNG for reproducible state-machine exploration.
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)];
}

async function shaOf(data: Bytes): Promise<string> {
  return sha256(data);
}

async function collectRecoverableDigests(
  st: StateStore,
  disk: ReturnType<typeof memDisk>,
  path: string
): Promise<Set<string>> {
  const out = new Set<string>();
  const live = disk.files.get(path);
  if (live) out.add(await shaOf(live.data));
  // Case-collision copies on disk (e.g. "Note (conflict ...).md") count if exact bytes match.
  const lowerBase = path.replace(/\.[^.]+$/, "").toLowerCase();
  for (const [k, f] of disk.files) {
    if (k.toLowerCase().startsWith(lowerBase)) out.add(await shaOf(f.data));
  }
  for (const r of st.getRetainedUnrecovered()) {
    if (r.path !== path) continue;
    if (r.inlineBytesBase64)
      out.add(await shaOf(decodeBytesBase64(r.inlineBytesBase64) as Bytes));
    if (r.copyInlineBase64)
      out.add(await shaOf(decodeBytesBase64(r.copyInlineBase64) as Bytes));
  }
  for (const c of st.getConflicts()) {
    if (c.path !== path) continue;
    for (const v of [c.current, c.other, c.baseVersion]) {
      if (v?.inlineBase64)
        out.add(await shaOf(decodeBytesBase64(v.inlineBase64) as Bytes));
    }
  }
  return out;
}

type MustSurvive = { path: string; bytes: Bytes; label: string };

async function assertTerminalInvariants(args: {
  label: string;
  vaultId: string;
  remote: Awaited<ReturnType<typeof setupE1Vault>>["remote"];
  password: string;
  cardJson: string;
  disk: ReturnType<typeof memDisk>;
  mustSurvive: MustSurvive[];
  mustNotResurrect: string[];
  affectedPaths?: string[];
  expectNoLocalPush?: boolean;
  expectedMergedRemote?: {
    xDisk: ReturnType<typeof memDisk>;
    xEngine: SyncEngine;
    path: string;
    bytes: Bytes;
  };
  maxAllowedInitialPush?: number;
}) {
  const st = await StateStore.open(args.vaultId);
  try {
    // 1. No leftover plans or pull-write-v1 placeholders.
    expect(
      await st.getMeta(PULL_PLAN),
      `${args.label}: PULL_PLAN`
    ).toBeUndefined();
    expect(
      await st.getMeta(PULL_CURSOR),
      `${args.label}: PULL_CURSOR`
    ).toBeUndefined();
    const retained = st.getRetainedUnrecovered();
    expect(
      retained.some((r) => r.sourceKind === "pull-write-v1"),
      `${args.label}: pull-write-v1 placeholder`
    ).toBe(false);

    // 2. Per-path durable ownership closure (checked from original affectedPaths, not inferred from records).
    const durableHeldPaths = new Set<string>();
    for (const r of retained)
      if (isRetainedHeldRecord(r)) durableHeldPaths.add(r.path);
    for (const c of st.getConflicts())
      if (isDurableHeldConflict(c)) durableHeldPaths.add(c.path);
    assertDurableHeldPaths({
      heldPaths: durableHeldPaths,
      retained,
      conflicts: st.getConflicts(),
      context: `${args.label}: durable ownership`,
    });
    const expectsPendingLocalUpload =
      args.expectNoLocalPush === false ||
      args.maxAllowedInitialPush !== undefined;
    if (!expectsPendingLocalUpload) {
      for (const ap of args.affectedPaths ?? []) {
        if (durableHeldPaths.has(ap)) continue;
        // Not durably held and no pending local upload => MUST already match state.files.
        const live = args.disk.files.get(ap);
        const diskSha = live ? await shaOf(live.data) : null;
        const fileSha = st.files.get(ap)?.blob.plainSha256 ?? null;
        expect(
          diskSha,
          `${args.label}: unheld affected path ${ap} must match state.files baseline`
        ).toBe(fileSha);
      }
    }

    // 3. Byte-for-byte + SHA-256 material conservation & no silent resurrection.
    for (const item of args.mustSurvive) {
      const wantSha = await shaOf(item.bytes);
      const got = await collectRecoverableDigests(st, args.disk, item.path);
      expect(
        got.has(wantSha),
        `${args.label}: missing bytes for ${item.label} (${item.path})`
      ).toBe(true);
    }
    for (const p of args.mustNotResurrect) {
      expect(
        args.disk.files.has(p),
        `${args.label}: deleted file resurrected (${p})`
      ).toBe(false);
    }

    // 4. Cold-start Cycle & repeated pull must publish 0 unexpected commits and stay idempotent.
    const unlock = await unlockVaultV2({
      remote: args.remote,
      state: st,
      password: args.password,
      recoveryCard: args.cardJson,
    });
    const engine = await SyncEngine.open(
      args.remote,
      st,
      unlock.session,
      args.disk as unknown as Disk,
      false
    );
    const localSeqBefore = (await st.getSeen())?.[engine.deviceId] ?? 0;
    await new Cycle(
      engine,
      args.disk as unknown as ConstructorParameters<typeof Cycle>[1]
    ).run(new AbortController().signal);
    const localSeqAfter = (await st.getSeen())?.[engine.deviceId] ?? 0;
    if (args.maxAllowedInitialPush !== undefined) {
      expect(
        localSeqAfter - localSeqBefore,
        `${args.label}: initial Cycle pushed too many commits`
      ).toBeLessThanOrEqual(args.maxAllowedInitialPush);
    } else if (args.expectNoLocalPush !== false) {
      expect(
        localSeqAfter,
        `${args.label}: cold-start Cycle pushed unexpected commit`
      ).toBe(localSeqBefore);
    } else if (args.expectedMergedRemote) {
      // Same-epoch un-uploaded merge M may legitimately push once, never reverting R.
      expect(localSeqAfter).toBeLessThanOrEqual(localSeqBefore + 1);
      await args.expectedMergedRemote.xEngine.pull();
      const remoteGot = args.expectedMergedRemote.xDisk.files.get(
        args.expectedMergedRemote.path
      );
      expect(
        remoteGot ? await shaOf(remoteGot.data) : null,
        `${args.label}: remote must match merged M, never stale L`
      ).toBe(await shaOf(args.expectedMergedRemote.bytes));
    }
    // Second cold-start Cycle with no new edits must always publish exactly 0 commits.
    await new Cycle(
      engine,
      args.disk as unknown as ConstructorParameters<typeof Cycle>[1]
    ).run(new AbortController().signal);
    const localSeqAfter2 = (await st.getSeen())?.[engine.deviceId] ?? 0;
    expect(
      localSeqAfter2,
      `${args.label}: second cold-start Cycle must be strictly idempotent`
    ).toBe(localSeqAfter);
    await engine.pull();
    for (const item of args.mustSurvive) {
      const wantSha = await shaOf(item.bytes);
      const got = await collectRecoverableDigests(st, args.disk, item.path);
      expect(
        got.has(wantSha),
        `${args.label}: post-pull missing bytes for ${item.label} (${item.path})`
      ).toBe(true);
    }
    for (const p of args.mustNotResurrect) {
      expect(
        args.disk.files.has(p),
        `${args.label}: post-pull resurrected (${p})`
      ).toBe(false);
    }
    // Post-Cycle + post-pull: every unheld affected path MUST strictly match state.files.
    const postHeld = new Set<string>();
    for (const r of st.getRetainedUnrecovered())
      if (isRetainedHeldRecord(r)) postHeld.add(r.path);
    for (const c of st.getConflicts())
      if (isDurableHeldConflict(c)) postHeld.add(c.path);
    for (const ap of args.affectedPaths ?? []) {
      if (postHeld.has(ap)) continue;
      const live = args.disk.files.get(ap);
      const diskSha = live ? await shaOf(live.data) : null;
      const fileSha = st.files.get(ap)?.blob.plainSha256 ?? null;
      expect(
        diskSha,
        `${args.label}: post-cycle unheld path ${ap} must match state.files`
      ).toBe(fileSha);
    }
  } finally {
    st.close();
  }
}

async function setupE2Pair(tag: string) {
  const v = await setupE1Vault();
  const cut2 = await activateCutover(v, PW2);
  const x = await openFreshE2Device(v.remote, cut2.finalCardJson, PW2);
  const yId = `inv-${tag}-${crypto.randomUUID()}`;
  const ySt = await StateStore.open(yId);
  const yUnlock = await unlockVaultV2({
    remote: v.remote,
    state: ySt,
    password: PW2,
    recoveryCard: cut2.finalCardJson,
  });
  const yDisk = memDisk();
  const yEngine = await SyncEngine.open(
    v.remote,
    ySt,
    yUnlock.session,
    yDisk as unknown as Disk,
    false
  );
  await initFreshEpochDevice({
    engine: yEngine,
    verifyLocalDiskEmpty: async () => yDisk.files.size === 0,
  });
  return { v, cut2, x, yId, ySt, yUnlock, yDisk, yEngine };
}

type ScenarioKind =
  | "rename-target"
  | "rename-both"
  | "merge-eq-r"
  | "merge-ne-r"
  | "case-collision-pending";

type CrashWindow = "before-write" | "started-before-disk" | "after-disk";
type DiskAfter = "none" | "third" | "delete";

async function runTrajectory(args: {
  label: string;
  scenario: ScenarioKind;
  crash: CrashWindow;
  diskAfter: DiskAfter;
  route: "same-epoch" | "cross-epoch";
  secondCutover?: boolean;
}) {
  const { v, cut2, x, yId, ySt, yUnlock, yDisk, yEngine } = await setupE2Pair(
    args.scenario
  );
  const mustSurvive: MustSurvive[] = [];
  const mustNotResurrect: string[] = [];
  let primaryPath = "q.dat";

  const P = utf8(`P-${args.label}`);
  const L = utf8(`L-${args.label}`);
  const A = utf8(`A-${args.label}`);
  const V1 = utf8(`V1-${args.label}`);
  const V2 = utf8(`V2-${args.label}`);
  const BASE = "HEAD\nline\nTAIL\n";
  const LOCAL_TXT = "HEAD-L\nline\nTAIL\n";
  const REMOTE_TXT = "HEAD\nline\nTAIL-R\n";
  const MERGED_TXT = "HEAD-L\nline\nTAIL-R\n";
  const THIRD = utf8(`THIRD-${args.label}`);

  if (args.scenario === "rename-target" || args.scenario === "rename-both") {
    primaryPath = "q.dat";
    x.disk.files.set("p.dat", { data: P, mtimeMs: 1 });
    await x.engine.push("p.dat", P, 1);
    await yEngine.pull();
    yDisk.files.set("q.dat", { data: L, mtimeMs: 2 });
    if (args.scenario === "rename-both") {
      yDisk.files.set("p.dat", { data: A, mtimeMs: 3 });
      mustSurvive.push({ path: "p.dat", bytes: A, label: "local-A" });
      if (args.diskAfter === "none" || args.crash === "after-disk")
        mustSurvive.push({ path: "q.dat", bytes: L, label: "local-L" });
    } else {
      mustSurvive.push({ path: "q.dat", bytes: L, label: "local-L" });
    }
    await x.engine.change({ kind: "rename", from: "p.dat", to: "q.dat" });
  } else if (args.scenario === "merge-eq-r" || args.scenario === "merge-ne-r") {
    primaryPath = "m.md";
    x.disk.files.set("m.md", { data: utf8(BASE), mtimeMs: 1 });
    await x.engine.push("m.md", utf8(BASE), 1);
    await yEngine.pull();
    yDisk.files.set("m.md", { data: utf8(LOCAL_TXT), mtimeMs: 2 });
    x.disk.files.set("m.md", { data: utf8(REMOTE_TXT), mtimeMs: 3 });
    await x.engine.push("m.md", utf8(REMOTE_TXT), 3);
    if (args.scenario === "merge-ne-r") {
      mustSurvive.push({ path: "m.md", bytes: utf8(MERGED_TXT), label: "M" });
    }
  } else if (args.scenario === "case-collision-pending") {
    primaryPath = "note.md";
    yDisk.files.set("Note.md", { data: V1, mtimeMs: 1 });
    await yEngine.push("Note.md", V1, 1);
    x.disk.files.set("note.md", { data: V2, mtimeMs: 2 });
    await x.engine.push("note.md", V2, 2);
    mustSurvive.push({ path: "Note.md", bytes: V1, label: "V1" });
    mustSurvive.push({ path: "note.md", bytes: V2, label: "V2" });
  }

  // Inject crash window into PullWrites.
  const origCommit = ySt.commit.bind(ySt);
  const origApply = yDisk.apply.bind(yDisk);
  let injected = false;
  ySt.commit = async (batch) => {
    const renameBothConflictBatch =
      args.scenario === "rename-both" &&
      !!batch.conflicts?.length &&
      !!batch.seen;
    if (renameBothConflictBatch) {
      if (
        args.crash === "before-write" ||
        args.crash === "started-before-disk"
      ) {
        injected = true;
        throw Error("power");
      }
      if (args.crash === "after-disk") {
        await origCommit(batch);
        injected = true;
        throw Error("power");
      }
    }
    if (
      args.crash === "before-write" &&
      batch.metaPut &&
      PULL_CURSOR in batch.metaPut
    ) {
      await origCommit(batch);
      injected = true;
      throw Error("power");
    }
    if (
      args.crash === "started-before-disk" &&
      batch.metaPut &&
      PULL_CURSOR in batch.metaPut
    ) {
      const cur = batch.metaPut[PULL_CURSOR] as { started?: boolean };
      if (cur?.started) {
        await origCommit(batch);
        injected = true;
        throw Error("power");
      }
    }
    if (args.crash === "after-disk" && batch.seen) {
      injected = true;
      throw Error("power");
    }
    await origCommit(batch);
  };
  if (args.crash === "started-before-disk") {
    yDisk.apply = async () => {
      injected = true;
      throw Error("power");
    };
  }
  await expect(yEngine.pull()).rejects.toThrow("power");
  expect(injected).toBe(true);
  ySt.commit = origCommit;
  yDisk.apply = origApply;
  ySt.close();

  // Apply post-crash user disk action.
  if (args.diskAfter === "third") {
    yDisk.files.set(primaryPath, { data: THIRD, mtimeMs: 50 });
    mustSurvive.push({ path: primaryPath, bytes: THIRD, label: "THIRD" });
  } else if (args.diskAfter === "delete") {
    yDisk.files.delete(primaryPath);
    const renameBothBeforeCommit =
      args.scenario === "rename-both" &&
      (args.crash === "before-write" || args.crash === "started-before-disk");
    if (!renameBothBeforeCommit) mustNotResurrect.push(primaryPath);
  }

  const affectedPaths =
    args.scenario === "rename-target" || args.scenario === "rename-both"
      ? ["p.dat", "q.dat"]
      : args.scenario === "case-collision-pending"
        ? ["Note.md", "note.md"]
        : ["m.md"];

  // For merge scenarios, verify M == R vs M != R remote advancement when crossing epochs.
  if (args.route === "same-epoch") {
    const st = await StateStore.open(yId);
    const u = await unlockVaultV2({
      remote: v.remote,
      state: st,
      password: PW2,
      recoveryCard: cut2.finalCardJson,
    });
    const eng = await SyncEngine.open(
      v.remote,
      st,
      u.session,
      yDisk as unknown as Disk,
      false
    );
    await eng.pull();
    st.close();
    const isSameEpochMergePush =
      (args.scenario === "merge-eq-r" || args.scenario === "merge-ne-r") &&
      args.diskAfter === "none";
    const isSameEpochCaseCollision = args.scenario === "case-collision-pending";
    await assertTerminalInvariants({
      label: args.label,
      vaultId: yId,
      remote: v.remote,
      password: PW2,
      cardJson: cut2.finalCardJson,
      disk: yDisk,
      affectedPaths,
      mustSurvive,
      mustNotResurrect,
      ...(args.scenario === "rename-both" ? { maxAllowedInitialPush: 1 } : {}),
      ...(isSameEpochCaseCollision
        ? {
            maxAllowedInitialPush: args.diskAfter === "none" ? 1 : 2,
          }
        : {}),
      ...(isSameEpochMergePush
        ? {
            expectNoLocalPush: false,
            expectedMergedRemote: {
              xDisk: x.disk,
              xEngine: x.engine,
              path: "m.md",
              bytes: utf8(MERGED_TXT),
            },
          }
        : {}),
    });
    return;
  }

  // Cross-epoch route: optionally advance remote on X before E2->E3 cutover.
  if (args.scenario === "merge-eq-r") {
    x.disk.files.set("m.md", { data: utf8(MERGED_TXT), mtimeMs: 5 });
    await x.engine.push("m.md", utf8(MERGED_TXT), 5);
  } else if (args.scenario === "merge-ne-r") {
    const other = utf8("REMOTE-OTHER\n");
    x.disk.files.set("m.md", { data: other, mtimeMs: 5 });
    await x.engine.push("m.md", other, 5);
  }

  const cut3 = await activateCutover(
    { ...x, remote: v.remote, password: PW2 },
    PW3
  );
  const st3 = await StateStore.open(yId);
  const u3 = await unlockVaultV2({
    remote: v.remote,
    state: st3,
    password: PW3,
    recoveryCard: cut3.finalCardJson,
  });
  const y3 = await SyncEngine.open(
    v.remote,
    st3,
    u3.session,
    yDisk as unknown as Disk,
    false
  );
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
  st3.close();

  await assertTerminalInvariants({
    label: `${args.label}:E3`,
    vaultId: yId,
    remote: v.remote,
    password: PW3,
    cardJson: cut3.finalCardJson,
    disk: yDisk,
    affectedPaths,
    mustSurvive,
    mustNotResurrect,
    ...(args.scenario === "rename-both" ? { maxAllowedInitialPush: 1 } : {}),
  });

  if (args.secondCutover) {
    const x3St = await StateStore.open(`inv-x3-${crypto.randomUUID()}`);
    const x3Unlock = await unlockVaultV2({
      remote: v.remote,
      state: x3St,
      password: PW3,
      recoveryCard: cut3.finalCardJson,
    });
    const x3Disk = memDisk();
    const x3Eng = await SyncEngine.open(
      v.remote,
      x3St,
      x3Unlock.session,
      x3Disk as unknown as Disk,
      false
    );
    await initFreshEpochDevice({
      engine: x3Eng,
      verifyLocalDiskEmpty: async () => x3Disk.files.size === 0,
    });
    const cut4 = await activateCutover(
      {
        st: x3St,
        session: x3Unlock.session,
        disk: x3Disk,
        engine: x3Eng,
        remote: v.remote,
        password: PW3,
      },
      PW4
    );
    const st4 = await StateStore.open(yId);
    const u4 = await unlockVaultV2({
      remote: v.remote,
      state: st4,
      password: PW4,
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
          password: PW4,
          secretKeyEncoded: cut4.skE,
          priorSession: u3.session,
          confirmDeletes: true,
        })
      ).status
    ).toBe("completed");
    st4.close();
    x3St.close();

    await assertTerminalInvariants({
      label: `${args.label}:E4`,
      vaultId: yId,
      remote: v.remote,
      password: PW4,
      cardJson: cut4.finalCardJson,
      disk: yDisk,
      affectedPaths,
      mustSurvive,
      mustNotResurrect,
      ...(args.scenario === "rename-both" ? { maxAllowedInitialPush: 1 } : {}),
    });

    // Verify Invariant 4: held path can be explicitly resolved without deadlock.
    const stRes = await StateStore.open(yId);
    const heldForPrimary = stRes
      .getRetainedUnrecovered()
      .filter((r) => r.path === primaryPath && isRetainedHeldRecord(r));
    if (heldForPrimary.length > 0) {
      const uRes = await unlockVaultV2({
        remote: v.remote,
        state: stRes,
        password: PW4,
        recoveryCard: cut4.finalCardJson,
      });
      const yRes = await SyncEngine.open(
        v.remote,
        stRes,
        uRes.session,
        yDisk as unknown as Disk,
        false
      );
      await resolveRetainedHeld(yRes, primaryPath, "take-remote", undefined, {
        confirmRecords: heldForPrimary.map(retainedConfirmationFor),
      });
      expect(
        stRes
          .getRetainedUnrecovered()
          .filter((r) => r.path === primaryPath && isRetainedHeldRecord(r)),
        `${args.label}: retained cleared after take-remote`
      ).toHaveLength(0);
    }
    stRes.close();
  }
}

describe("终端不变量与固定种子状态机验收", () => {
  it("assertDurableHeldPaths 拒绝空壳 held，放行有持久记录或归档外支撑的路径", () => {
    expect(() =>
      assertDurableHeldPaths({
        heldPaths: ["ghost.md"],
        retained: [],
        conflicts: [],
      })
    ).toThrow("ghost.md");

    const archivalOnly: RetainedUnrecoveredRecord[] = [
      {
        path: "ghost.md",
        txId: "tx-1",
        recordedAtMs: 1,
        sourceKind: "join-intent",
        unrecovered: false,
        rawEntries: [],
      },
    ];
    expect(() =>
      assertDurableHeldPaths({
        heldPaths: ["ghost.md"],
        retained: archivalOnly,
        conflicts: [],
      })
    ).toThrow("ghost.md");

    expect(() =>
      assertDurableHeldPaths({
        heldPaths: ["ghost.md"],
        retained: [],
        conflicts: [{ path: "ghost.md", mode: "converged" }],
      })
    ).toThrow("ghost.md");

    expect(() =>
      assertDurableHeldPaths({
        heldPaths: ["a.md", "b.md"],
        retained: [
          {
            path: "a.md",
            txId: "tx-1",
            recordedAtMs: 1,
            sourceKind: "uncertain-materialization",
            unrecovered: false,
            rawEntries: [],
          },
        ],
        conflicts: [{ path: "b.md", mode: "local-held" }],
      })
    ).not.toThrow();
  });

  // Fixed-seed model trajectories covering both same-epoch execute() and cross-epoch join/E4.
  const rng = mulberry32(0x20270101);
  const scenarios: ScenarioKind[] = [
    "rename-target",
    "rename-both",
    "merge-eq-r",
    "merge-ne-r",
    "case-collision-pending",
  ];
  const crashes: CrashWindow[] = [
    "before-write",
    "started-before-disk",
    "after-disk",
  ];
  const diskAfters: DiskAfter[] = ["none", "third", "delete"];

  const matrix: Array<{
    label: string;
    scenario: ScenarioKind;
    crash: CrashWindow;
    diskAfter: DiskAfter;
    route: "same-epoch" | "cross-epoch";
    secondCutover?: boolean;
  }> = [
    // Guaranteed critical anchors (same-epoch multi-path pending + cross-epoch E3->E4 + resolve).
    {
      label: "anchor-same-case-collision-third",
      scenario: "case-collision-pending",
      crash: "after-disk",
      diskAfter: "third",
      route: "same-epoch",
    },
    {
      label: "anchor-cross-rename-both-e4",
      scenario: "rename-both",
      crash: "after-disk",
      diskAfter: "third",
      route: "cross-epoch",
      secondCutover: true,
    },
    {
      label: "anchor-cross-merge-eq-r-started-e4",
      scenario: "merge-eq-r",
      crash: "started-before-disk",
      diskAfter: "none",
      route: "cross-epoch",
      secondCutover: true,
    },
  ];

  // Add 8 deterministic pseudo-random trajectories across all dimensions.
  for (let i = 0; i < 8; i++) {
    const scenario = pick(rng, scenarios);
    const crash = pick(rng, crashes);
    const diskAfter = pick(rng, diskAfters);
    const route = rng() < 0.35 ? "same-epoch" : "cross-epoch";
    matrix.push({
      label: `seed-${i}-${scenario}-${crash}-${diskAfter}-${route}`,
      scenario,
      crash,
      diskAfter,
      route,
    });
  }

  it.each(matrix)(
    "不变量 1~4: $label",
    async (spec) => {
      await runTrajectory(spec);
    },
    240000
  );

  // Round 28 Dot P0 matrix: concurrent binary put -> mode:"converged" (BlobRef only, no inline)
  // -> crash before/started/after write -> other device resolves to A/B/C -> cutover E3
  // -> join with valid E2 priorSession -> cold-start Cycle must NOT revert remote with stale B.
  it.each([
    { crash: "before-write", resolved: "A", secondCutover: false },
    { crash: "before-write", resolved: "B", secondCutover: false },
    { crash: "before-write", resolved: "C", secondCutover: false },
    { crash: "started-before-disk", resolved: "A", secondCutover: true },
    { crash: "after-disk", resolved: "A", secondCutover: false },
    { crash: "after-disk", resolved: "B", secondCutover: false },
  ] as const)(
    "converged 并发冲突接管矩阵: $crash / 远端裁决=$resolved / E4=$secondCutover",
    async ({ crash, resolved, secondCutover }) => {
      const { v, x, yId, ySt, yUnlock, yDisk, yEngine } =
        await setupE2Pair("conv");
      const PATH = "bin.dat";
      const P = utf8("base-p");
      const B = utf8("version-b-short");
      const A = utf8("version-a-significantly-longer");
      const C = utf8("version-c-resolved-elsewhere");

      x.disk.files.set(PATH, { data: P, mtimeMs: 1 });
      await x.engine.push(PATH, P, 1);
      await yEngine.pull();

      // Y publishes B first, then X publishes A based on P so A wins compareStamp.
      yDisk.files.set(PATH, { data: B, mtimeMs: 10 });
      await yEngine.push(PATH, B, 10);
      await new Promise((r) => setTimeout(r, 10));
      x.disk.files.set(PATH, { data: A, mtimeMs: 20 });
      await x.engine.push(PATH, A, 20);

      const origCommit = ySt.commit.bind(ySt);
      const origApply = yDisk.apply.bind(yDisk);
      ySt.commit = async (batch) => {
        if (
          crash === "before-write" &&
          batch.metaPut &&
          PULL_CURSOR in batch.metaPut
        ) {
          await origCommit(batch);
          throw Error("power");
        }
        if (
          crash === "started-before-disk" &&
          batch.metaPut &&
          PULL_CURSOR in batch.metaPut
        ) {
          const cur = batch.metaPut[PULL_CURSOR] as { started?: boolean };
          if (cur?.started) {
            await origCommit(batch);
            throw Error("power");
          }
        }
        if (crash === "after-disk" && batch.seen) {
          throw Error("power");
        }
        await origCommit(batch);
      };
      if (crash === "started-before-disk") {
        yDisk.apply = async () => {
          throw Error("power");
        };
      }
      await expect(yEngine.pull()).rejects.toThrow("power");
      ySt.commit = origCommit;
      yDisk.apply = origApply;

      // Confirm we actually reproduced a BlobRef-only mode:"converged" conflict in PULL_PLAN.
      const savedPlan = await ySt.getMeta<{
        batch: {
          conflicts?: Array<{
            mode: string;
            current: { inlineBase64?: string };
            other: { inlineBase64?: string };
          }>;
        };
      }>(PULL_PLAN);
      const conv = savedPlan?.batch.conflicts?.find(
        (c) => c.mode === "converged"
      );
      expect(conv).toBeDefined();
      expect(conv?.current.inlineBase64).toBeUndefined();
      expect(conv?.other.inlineBase64).toBeUndefined();
      ySt.close();

      // Another device (X) pulls both versions, resolves its conflict (satisfying C7),
      // and explicitly publishes A / B / C before E3 cutover.
      await x.engine.pull();
      for (const c of x.st.getConflicts()) {
        await resolveConflictWithRemote(x.engine, c.id);
      }
      const targetBytes = resolved === "A" ? A : resolved === "B" ? B : C;
      const curX = x.disk.files.get(PATH);
      if (!curX || (await shaOf(curX.data)) !== (await shaOf(targetBytes))) {
        x.disk.files.set(PATH, { data: targetBytes, mtimeMs: 30 });
        await x.engine.push(PATH, targetBytes, 30);
      }

      const cut3 = await activateCutover(
        { ...x, remote: v.remote, password: PW2 },
        PW3
      );
      const st3 = await StateStore.open(yId);
      const u3 = await unlockVaultV2({
        remote: v.remote,
        state: st3,
        password: PW3,
        recoveryCard: cut3.finalCardJson,
      });
      const y3 = await SyncEngine.open(
        v.remote,
        st3,
        u3.session,
        yDisk as unknown as Disk,
        false
      );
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
      st3.close();

      // Strict check from original affectedPaths: never infer held from records.
      await assertTerminalInvariants({
        label: `conv-${crash}-${resolved}:E3`,
        vaultId: yId,
        remote: v.remote,
        password: PW3,
        cardJson: cut3.finalCardJson,
        disk: yDisk,
        affectedPaths: [PATH],
        mustSurvive:
          crash === "started-before-disk"
            ? [{ path: PATH, bytes: B, label: "started-disk-B" }]
            : [],
        mustNotResurrect: [],
      });

      // Verify remote still holds the resolved target (never reverted to stale B!).
      const verifierSt = await StateStore.open(
        `conv-ver-${crypto.randomUUID()}`
      );
      const verifierU = await unlockVaultV2({
        remote: v.remote,
        state: verifierSt,
        password: PW3,
        recoveryCard: cut3.finalCardJson,
      });
      const verifierDisk = memDisk();
      const verifierEng = await SyncEngine.open(
        v.remote,
        verifierSt,
        verifierU.session,
        verifierDisk as unknown as Disk,
        false
      );
      await initFreshEpochDevice({
        engine: verifierEng,
        verifyLocalDiskEmpty: async () => verifierDisk.files.size === 0,
      });
      await verifierEng.pull();
      expect(
        await shaOf(verifierDisk.files.get(PATH)?.data ?? new Uint8Array())
      ).toBe(await shaOf(targetBytes));

      if (crash === "started-before-disk" && secondCutover) {
        const cut4 = await activateCutover(
          {
            st: verifierSt,
            session: verifierU.session,
            disk: verifierDisk,
            engine: verifierEng,
            remote: v.remote,
            password: PW3,
          },
          PW4
        );
        const st4 = await StateStore.open(yId);
        const u4 = await unlockVaultV2({
          remote: v.remote,
          state: st4,
          password: PW4,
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
              password: PW4,
              secretKeyEncoded: cut4.skE,
              priorSession: u3.session,
              confirmDeletes: true,
            })
          ).status
        ).toBe("completed");
        const held4 = st4
          .getRetainedUnrecovered()
          .filter((r) => r.path === PATH && isRetainedHeldRecord(r));
        expect(held4.length).toBeGreaterThan(0);
        await resolveRetainedHeld(y4, PATH, "take-remote", undefined, {
          confirmRecords: held4.map(retainedConfirmationFor),
        });
        expect(
          await shaOf(yDisk.files.get(PATH)?.data ?? new Uint8Array())
        ).toBe(await shaOf(targetBytes));
        expect(
          st4
            .getRetainedUnrecovered()
            .filter((r) => r.path === PATH && isRetainedHeldRecord(r))
        ).toHaveLength(0);
        st4.close();
      }
      verifierSt.close();
    },
    240000
  );

  // Round 29 Dot P1 regression: deduplicated existing local-held conflict on p.dat
  // + sibling file q.dat write crash -> cross E3 -> E4.
  it.each(["same-identity", "newer-seq"] as const)(
    "去重 local-held + 同批 q.dat 写前断电跨 E3/E4: %s",
    async (variant) => {
      const { v, x, yId, ySt, yUnlock, yDisk, yEngine } =
        await setupE2Pair("dedup");
      const P = utf8("base-p-bin");
      const L = utf8("local-uncommitted-L-bin");
      const A = utf8("remote-A-bin-longer");
      const C = utf8("remote-C-intermediate-bin");
      const Q = utf8("sibling-q-data");

      x.disk.files.set("p.dat", { data: P, mtimeMs: 1 });
      await x.engine.push("p.dat", P, 1);
      await yEngine.pull();

      // Y makes un-uploaded local edit L; X pushes A. Y pulls -> persists local-held conflict on p.dat.
      yDisk.files.set("p.dat", { data: L, mtimeMs: 2 });
      x.disk.files.set("p.dat", { data: A, mtimeMs: 3 });
      await x.engine.push("p.dat", A, 3);
      await yEngine.pull();
      const origConflicts = ySt
        .getConflicts()
        .filter((c) => c.path === "p.dat" && c.mode === "local-held");
      expect(origConflicts).toHaveLength(1);
      const origId = origConflicts[0].id;

      // For newer-seq, X advances p.dat A -> C -> A alongside q.dat.
      // For same-identity, X only adds q.dat and we mirror the identical existing conflict into PULL_PLAN.batch.conflicts.
      if (variant === "newer-seq") {
        x.disk.files.set("p.dat", { data: C, mtimeMs: 4 });
        await x.engine.push("p.dat", C, 4);
        x.disk.files.set("p.dat", { data: A, mtimeMs: 5 });
        x.disk.files.set("q.dat", { data: Q, mtimeMs: 5 });
        await new Cycle(
          x.engine,
          x.disk as unknown as ConstructorParameters<typeof Cycle>[1]
        ).run(new AbortController().signal);
      } else {
        x.disk.files.set("q.dat", { data: Q, mtimeMs: 5 });
        await x.engine.push("q.dat", Q, 5);
      }

      const origCommit = ySt.commit.bind(ySt);
      ySt.commit = async (batch) => {
        if (batch.metaPut && PULL_CURSOR in batch.metaPut) {
          if (variant === "same-identity" && PULL_PLAN in batch.metaPut) {
            const pObj = batch.metaPut[PULL_PLAN] as {
              batch: { conflicts?: unknown[] };
            };
            pObj.batch.conflicts = [
              ...(pObj.batch.conflicts ?? []),
              structuredClone(origConflicts[0]),
            ];
          }
          await origCommit(batch);
          throw Error("power");
        }
        await origCommit(batch);
      };
      await expect(yEngine.pull()).rejects.toThrow("power");
      ySt.commit = origCommit;
      expect(await ySt.getMeta(PULL_PLAN)).toBeDefined();
      ySt.close();

      // Cutover E2 -> E3 on X (clean, no conflicts on X).
      const cut3 = await activateCutover(
        { ...x, remote: v.remote, password: PW2 },
        PW3
      );
      const st3 = await StateStore.open(yId);
      const u3 = await unlockVaultV2({
        remote: v.remote,
        state: st3,
        password: PW3,
        recoveryCard: cut3.finalCardJson,
      });
      const y3 = await SyncEngine.open(
        v.remote,
        st3,
        u3.session,
        yDisk as unknown as Disk,
        false
      );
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
      const conflictsE3 = st3
        .getConflicts()
        .filter((c) => c.path === "p.dat" && c.mode === "local-held");
      expect(conflictsE3.some((c) => c.id === origId)).toBe(true);
      if (variant === "same-identity") {
        expect(conflictsE3).toHaveLength(1);
      } else {
        expect(conflictsE3.length).toBeGreaterThanOrEqual(2);
      }
      st3.close();

      await assertTerminalInvariants({
        label: `dedup-${variant}:E3`,
        vaultId: yId,
        remote: v.remote,
        password: PW3,
        cardJson: cut3.finalCardJson,
        disk: yDisk,
        affectedPaths: ["p.dat", "q.dat"],
        mustSurvive: [{ path: "p.dat", bytes: L, label: "local-L" }],
        mustNotResurrect: [],
      });
      expect(
        await shaOf(yDisk.files.get("q.dat")?.data ?? new Uint8Array())
      ).toBe(await shaOf(Q));

      // Cutover E3 -> E4 and verify durability again.
      const x3St = await StateStore.open(`dedup-x3-${crypto.randomUUID()}`);
      const x3U = await unlockVaultV2({
        remote: v.remote,
        state: x3St,
        password: PW3,
        recoveryCard: cut3.finalCardJson,
      });
      const x3Disk = memDisk();
      const x3Eng = await SyncEngine.open(
        v.remote,
        x3St,
        x3U.session,
        x3Disk as unknown as Disk,
        false
      );
      await initFreshEpochDevice({
        engine: x3Eng,
        verifyLocalDiskEmpty: async () => x3Disk.files.size === 0,
      });
      const cut4 = await activateCutover(
        {
          st: x3St,
          session: x3U.session,
          disk: x3Disk,
          engine: x3Eng,
          remote: v.remote,
          password: PW3,
        },
        PW4
      );
      const st4 = await StateStore.open(yId);
      const u4 = await unlockVaultV2({
        remote: v.remote,
        state: st4,
        password: PW4,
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
            password: PW4,
            secretKeyEncoded: cut4.skE,
            priorSession: u3.session,
            confirmDeletes: true,
          })
        ).status
      ).toBe("completed");
      st4.close();
      x3St.close();

      await assertTerminalInvariants({
        label: `dedup-${variant}:E4`,
        vaultId: yId,
        remote: v.remote,
        password: PW4,
        cardJson: cut4.finalCardJson,
        disk: yDisk,
        affectedPaths: ["p.dat", "q.dat"],
        mustSurvive: [{ path: "p.dat", bytes: L, label: "local-L" }],
        mustNotResurrect: [],
      });
      expect(
        await shaOf(yDisk.files.get("q.dat")?.data ?? new Uint8Array())
      ).toBe(await shaOf(Q));
    },
    240000
  );
});
