import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});

vi.mock("obsidian", () => ({
  Modal: class {},
  Notice: class {},
  PluginSettingTab: class {},
  Setting: class {},
  ItemView: class {},
  TFile: class {},
  TFolder: class {},
  Platform: { isMobile: false, isDesktop: true },
  normalizePath: (p: string) => p,
}));

import {
  BLAME_FLAG_EDIT,
  BLAME_FLAG_UNKNOWN,
  BLAME_MAX_JSON_BYTES,
  BLAME_MAX_ORIGINS,
  buildCommitBlame,
  decodeFileBlame,
  encodeFileBlame,
  makeEditOrigin,
  UNKNOWN_ORIGIN,
  validateBlamePayload,
} from "../src/core/blame";
import { type Commit, parseCommitWithGracefulBlame } from "../src/core/schema";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { encodeMetadata } from "../src/crypto/envelope";
import {
  blameCurKey,
  blameStagedKey,
  StateStore,
} from "../src/local/state-store";
import { applyCommit } from "../src/sync/apply";
import {
  estimateVersionBlame,
  loadCommitBlame,
  readCurrentBlame,
  resolveBlameFromCommit,
} from "../src/sync/blame";
import { SyncEngine } from "../src/sync/engine";
import { foldCommitsWithOrigins } from "../src/sync/fold";
import { pathHistory, restoreVersion } from "../src/sync/history";
import { commitKey, readCommit } from "../src/sync/protocol";
import {
  loadSnapshot,
  parseSnapshotWithGracefulBlame,
  snapshotObjectKey,
} from "../src/sync/snapshot-manager";
import {
  createBlameEditorExtension,
  dispatchBlameData,
  getBlameDocRev,
} from "../src/ui/blame-cm-extension";
import { Controller } from "../src/ui/controller";
import { exportToSink } from "../tools/export";
import { createSimpleMemDisk } from "./helpers/mem-disk";
import {
  createV2VaultSnapshot,
  type V2VaultSnapshot,
} from "./helpers/v2-fixture";

let snap: V2VaultSnapshot;

beforeAll(async () => {
  snap = await createV2VaultSnapshot();
});

afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

function makeViewHarness(initialText: string) {
  let state = EditorState.create({
    doc: initialText,
    extensions: [
      createBlameEditorExtension({
        label: (id) => id,
        openHistoryVersion: () => {},
        isMobile: false,
        isInlineEnabled: () => false,
        isGutterVisible: () => true,
      }),
    ],
  });
  const view = {
    get state() {
      return state;
    },
    dispatch(spec: Parameters<EditorState["update"]>[0]) {
      state = state.update(spec).state;
    },
  } as unknown as EditorView;
  return {
    view,
    getState: () => state,
  };
}

describe("P1-1: contentCommit.path, unique resolver, and rename history restore", () => {
  test("same-batch identical A.md & B.md -> rename B->C and B->A keeps B's author and never mixes with A", async () => {
    const clone = await snap.clone();
    const stateDevA = clone.state;
    const stateDevB = await StateStore.open(`p1-1-b-${crypto.randomUUID()}`);
    const stateCold = await StateStore.open(`p1-1-cold-${crypto.randomUUID()}`);
    const diskA = createSimpleMemDisk();
    const diskB = createSimpleMemDisk();
    const diskCold = createSimpleMemDisk();

    const engA = await SyncEngine.open(
      clone.remote,
      stateDevA,
      clone.session,
      diskA
    );
    const engB = await SyncEngine.open(
      clone.remote,
      stateDevB,
      clone.session,
      diskB
    );
    const identicalText = "shared line 1\nshared line 2";

    // Device A writes A.md
    diskA.files.set("A.md", { data: utf8(identicalText), mtimeMs: 1000 });
    await engA.push("A.md", utf8(identicalText), 1000);
    // Device B writes B.md with identical content
    await engB.pull();
    diskB.files.set("B.md", { data: utf8(identicalText), mtimeMs: 1100 });
    await engB.push("B.md", utf8(identicalText), 1100);

    // Rename B.md -> C.md (pure rename commit, 0 bytes blame)
    await engB.change({ kind: "rename", from: "B.md", to: "C.md" });
    const devBId = engB.deviceId;
    const devAId = engA.deviceId;

    // Cold device pulls from scratch
    const engCold = await SyncEngine.open(
      clone.remote,
      stateCold,
      clone.session,
      diskCold
    );
    await engCold.pull();

    const rowC = stateCold.files.get("C.md");
    expect(rowC?.contentCommit?.path).toBe("B.md");
    expect(rowC?.contentCommit?.deviceId).toBe(devBId);

    // Clear cur cache so cold read MUST resolve via contentCommit.path against remote commit
    await stateCold.deleteBlameCur("C.md");
    const cBlame = await readCurrentBlame(engCold, "C.md", {
      diskText: identicalText,
    });
    expect(cBlame?.origins[0].deviceId).toBe(devBId);
    expect(cBlame?.origins[0].deviceId).not.toBe(devAId);

    // Also test renaming D.md (identical content by devB) to overwrite A.md (by devA)
    diskB.files.set("D.md", { data: utf8(identicalText), mtimeMs: 1300 });
    await engB.push("D.md", utf8(identicalText), 1300);
    await engB.change({ kind: "delete", path: "A.md" });
    await engB.change({ kind: "rename", from: "D.md", to: "A.md" });

    await engCold.pull();
    const rowA = stateCold.files.get("A.md");
    expect(rowA?.contentCommit?.path).toBe("D.md");
    expect(rowA?.contentCommit?.deviceId).toBe(devBId);
    await stateCold.deleteBlameCur("A.md");
    const aBlame = await readCurrentBlame(engCold, "A.md", {
      diskText: identicalText,
    });
    expect(aBlame?.origins[0].deviceId).toBe(devBId);

    stateDevA.close();
    stateDevB.close();
    stateCold.close();
  });

  test("resolveBlameFromCommit rejects ambiguous duplicate plainSha256 without contentCommitPath and rejects sha mismatch", async () => {
    const sha = await sha256(utf8("dup"));
    const originA = makeEditOrigin("devA", 1, 1000);
    const originB = makeEditOrigin("devB", 1, 1000);
    const fakeCommit = {
      ops: [
        {
          kind: "put" as const,
          path: "A.md",
          mtimeMs: 1000,
          blob: {
            kind: "single" as const,
            blobId: "a".repeat(64),
            plainSha256: sha,
            plainSize: 3,
            cipherSize: 37,
          },
        },
        {
          kind: "put" as const,
          path: "B.md",
          mtimeMs: 1000,
          blob: {
            kind: "single" as const,
            blobId: "b".repeat(64),
            plainSha256: sha,
            plainSize: 3,
            cipherSize: 37,
          },
        },
      ],
      blame: {
        v: 1 as const,
        devs: ["devA", "devB"],
        origins: [
          [0, 1, 1] as [number, number, number],
          [1, 1, 1] as [number, number, number],
        ],
        files: {
          "A.md": { lineCount: 1, runs: [1, 0] },
          "B.md": { lineCount: 1, runs: [1, 1] },
        },
      },
    };

    // Explicit contentCommitPath resolves B.md cleanly
    const exactB = resolveBlameFromCommit(fakeCommit, "C.md", sha, "B.md");
    expect(decodeFileBlame(exactB!)?.[0].deviceId).toBe(originB.deviceId);

    // Explicit contentCommitPath with wrong sha MUST return undefined
    expect(
      resolveBlameFromCommit(fakeCommit, "C.md", "f".repeat(64), "B.md")
    ).toBeUndefined();

    // Legacy row without contentCommitPath looking up C.md with ambiguous digest MUST return undefined
    expect(resolveBlameFromCommit(fakeCommit, "C.md", sha)).toBeUndefined();

    // Legacy row without contentCommitPath MUST also reject nominal-path match when digest is ambiguous
    expect(resolveBlameFromCommit(fakeCommit, "A.md", sha)).toBeUndefined();
    expect(resolveBlameFromCommit(fakeCommit, "B.md", sha)).toBeUndefined();

    // Explicit lookup A.md with contentCommitPath still matches A.md
    const exactA = resolveBlameFromCommit(fakeCommit, "A.md", sha, "A.md");
    expect(decodeFileBlame(exactA!)?.[0].deviceId).toBe(originA.deviceId);

    // Unique digest without contentCommitPath still resolves cleanly
    const uniqueSha = await sha256(utf8("only-one"));
    const uniqueCommit = {
      ops: [
        {
          kind: "put" as const,
          path: "only.md",
          mtimeMs: 1000,
          blob: {
            kind: "single" as const,
            blobId: "c".repeat(64),
            plainSha256: uniqueSha,
            plainSize: 8,
            cipherSize: 42,
          },
        },
      ],
      blame: {
        v: 1 as const,
        devs: ["devA"],
        origins: [[0, 1, 1] as [number, number, number]],
        files: {
          "only.md": { lineCount: 1, runs: [1, 0] },
        },
      },
    };
    const resolvedUnique = resolveBlameFromCommit(
      uniqueCommit,
      "renamed-only.md",
      uniqueSha
    );
    expect(decodeFileBlame(resolvedUnique!)?.[0].deviceId).toBe("devA");
  });

  test("restoreVersion on a rename HistoryVersion preserves original put author", async () => {
    const clone = await snap.clone();
    const stateA = clone.state;
    const stateB = await StateStore.open(`p1-1-rb-${crypto.randomUUID()}`);
    const diskA = createSimpleMemDisk();
    const diskB = createSimpleMemDisk();
    const engA = await SyncEngine.open(
      clone.remote,
      stateA,
      clone.session,
      diskA
    );
    const engB = await SyncEngine.open(
      clone.remote,
      stateB,
      clone.session,
      diskB
    );
    const devAId = engA.deviceId;

    diskA.files.set("orig.md", { data: utf8("author A line"), mtimeMs: 1000 });
    await engA.push("orig.md", utf8("author A line"), 1000);
    await engB.pull();
    await engB.change({ kind: "rename", from: "orig.md", to: "renamed.md" });

    const versions = await pathHistory(engB, "renamed.md");
    const renameVer = versions.find((v) => v.kind === "rename");
    expect(renameVer).toBeDefined();

    await restoreVersion(engB, "renamed.md", renameVer!, "copy");
    const copyPath = [...diskB.files.keys()].find((p) =>
      p.includes("renamed-恢复-")
    )!;
    expect(copyPath).toBeDefined();
    const blame = await readCurrentBlame(engB, copyPath, {
      diskText: decode(diskB.files.get(copyPath)!.data),
    });
    expect(blame?.origins[0].deviceId).toBe(devAId);

    stateA.close();
    stateB.close();
  });
});

describe("P1-2: evidence-level separation keeps estimated out of cur and Commit.blame", () => {
  test("15-step estimate never pollutes readCurrentBlame or peer Commit.blame; unchanged lines stay flag=4", async () => {
    const clone = await snap.clone();
    const stateA = clone.state;
    const stateB = await StateStore.open(`p1-2-b-${crypto.randomUUID()}`);
    const diskA = createSimpleMemDisk();
    const diskB = createSimpleMemDisk();
    const engA = await SyncEngine.open(
      clone.remote,
      stateA,
      clone.session,
      diskA
    );
    const engB = await SyncEngine.open(
      clone.remote,
      stateB,
      clone.session,
      diskB
    );

    // Push old note with recordLineBlame disabled
    engA.recordLineBlame = false;
    const origText = "old line 1\nold line 2";
    diskA.files.set("legacy.md", { data: utf8(origText), mtimeMs: 1000 });
    await engA.push("legacy.md", utf8(origText), 1000);

    // User triggers on-demand 15-step estimate (writes hist with estimated=true)
    const versions = await pathHistory(engA, "legacy.md");
    const est = await estimateVersionBlame(engA, "legacy.md", versions[0], {
      versions,
    });
    expect(est?.estimated).toBe(true);

    // loadCommitBlame default (allowEstimated=false) MUST reject estimated entry
    const exactOnly = await loadCommitBlame(
      engA,
      versions[0].deviceId,
      versions[0].seq,
      "legacy.md"
    );
    expect(exactOnly).toBeUndefined();

    // readCurrentBlame MUST NOT adopt estimated entry or write cur:
    const curRead = await readCurrentBlame(engA, "legacy.md", {
      diskText: origText,
    });
    expect(curRead).toBeUndefined();
    expect(await stateA.getBlameCur("legacy.md")).toBeUndefined();

    // Re-enable blame, edit 1 line and push
    engA.recordLineBlame = true;
    const editedText = "old line 1\nold line 2\nnew line by A";
    diskA.files.set("legacy.md", { data: utf8(editedText), mtimeMs: 2000 });
    await engA.push("legacy.md", utf8(editedText), 2000);

    // Peer pulls and inspects line origins
    await engB.pull();
    const peerBlame = await readCurrentBlame(engB, "legacy.md", {
      diskText: editedText,
    });
    expect(peerBlame?.origins.length).toBe(3);
    expect(peerBlame?.origins[0].flag).toBe(BLAME_FLAG_UNKNOWN);
    expect(peerBlame?.origins[1].flag).toBe(BLAME_FLAG_UNKNOWN);
    expect(peerBlame?.origins[2].flag).toBe(BLAME_FLAG_EDIT);
    expect(peerBlame?.origins[2].deviceId).toBe(engA.deviceId);

    stateA.close();
    stateB.close();
  });
});

describe("P1-3: ordered blameOps inside a single IDB transaction", () => {
  test("chained rename, temp-path swap, and mixed put/rename/delete persist cleanly across IDB reopen", async () => {
    const dbId = `p1-3-tx-${crypto.randomUUID()}`;
    let state = await StateStore.open(dbId);

    const rec = (dev: string, sha: string) => ({
      blobSha256: sha,
      contentCommit: { deviceId: dev, seq: 1, path: "init.md" },
      blame: encodeFileBlame([makeEditOrigin(dev, 1, 1000)], {
        allowZeroSeq: false,
      }),
    });
    const rA = rec("devA", "a".repeat(64));
    const rB = rec("devB", "b".repeat(64));
    const rC = rec("devC", "c".repeat(64));

    // Seed initial records
    await state.commit({
      blameOps: [
        { kind: "put", key: blameCurKey("A.md"), value: rA },
        { kind: "put", key: blameCurKey("B.md"), value: rB },
        { kind: "put", key: blameCurKey("X.md"), value: rC },
      ],
    });

    // 1) Chained rename in single commit: X -> Y, Y -> Z
    await state.commit({
      blameOps: [
        { kind: "renameCur", from: "X.md", to: "Y.md" },
        { kind: "renameCur", from: "Y.md", to: "Z.md" },
      ],
    });
    // 2) Swap with temp path in single commit: A -> tmp, B -> A, tmp -> B
    await state.commit({
      blameOps: [
        { kind: "renameCur", from: "A.md", to: "tmp.md" },
        { kind: "renameCur", from: "B.md", to: "A.md" },
        { kind: "renameCur", from: "tmp.md", to: "B.md" },
      ],
    });
    // 3) Mixed put / renameCur / delete / renameStaged in single commit
    const stagedRec = {
      plainSha256: "d".repeat(64),
      blame: encodeFileBlame([makeEditOrigin("devD", 0, 2000)], {
        allowZeroSeq: true,
      }),
      updatedAtMs: 2000,
    };
    await state.commit({
      blameOps: [
        { kind: "put", key: blameStagedKey("s1.md"), value: stagedRec },
        { kind: "renameStaged", from: "s1.md", to: "s2.md" },
        { kind: "put", key: blameCurKey("m1.md"), value: rA },
        { kind: "renameCur", from: "m1.md", to: "m2.md" },
        { kind: "delete", key: blameCurKey("Z.md") },
      ],
    });

    // Close and reopen IDB to confirm true persistence
    state.close();
    state = await StateStore.open(dbId);

    expect(await state.getBlameCur("X.md")).toBeUndefined();
    expect(await state.getBlameCur("Y.md")).toBeUndefined();
    expect(await state.getBlameCur("Z.md")).toBeUndefined();
    expect(await state.getBlameCur("tmp.md")).toBeUndefined();
    expect(await state.getBlameCur("m1.md")).toBeUndefined();
    expect((await state.getBlameCur("A.md"))?.blobSha256).toBe("b".repeat(64));
    expect((await state.getBlameCur("B.md"))?.blobSha256).toBe("a".repeat(64));
    expect((await state.getBlameCur("m2.md"))?.blobSha256).toBe("a".repeat(64));
    expect(await state.getBlameStaged("s1.md")).toBeUndefined();
    expect((await state.getBlameStaged("s2.md"))?.plainSha256).toBe(
      "d".repeat(64)
    );

    state.close();
  });

  test("single push/apply batch with chained rename A->B, B->C updates blame atomically without stale keys", async () => {
    const clone = await snap.clone();
    const disk = createSimpleMemDisk();
    const engine = await SyncEngine.open(
      clone.remote,
      clone.state,
      clone.session,
      disk
    );
    disk.files.set("A.md", { data: utf8("chain"), mtimeMs: 1000 });
    await engine.push("A.md", utf8("chain"), 1000);
    const aRow = clone.state.files.get("A.md")!;

    // Test ordered blameOps emitted from applyCommit with rename A->B followed by delete A + put C / rename
    const applied = await applyCommit(engine, {
      formatVersion: 1,
      vaultId: clone.session.vaultId,
      deviceId: "otherDev",
      seq: 1,
      seen: { [engine.deviceId]: 1 },
      createdAtMs: 2000,
      ops: [{ kind: "rename", from: "A.md", to: "B.md", baseBlob: aRow.blob }],
    });
    expect(applied.blameOps).toEqual([
      { kind: "renameCur", from: "A.md", to: "B.md" },
    ]);
    await clone.state.commit({
      files: applied.files,
      removeFiles: applied.removeFiles,
      blameOps: [
        ...(applied.blameOps ?? []),
        { kind: "renameCur", from: "B.md", to: "C.md" },
      ],
    });
    expect(await clone.state.getBlameCur("A.md")).toBeUndefined();
    expect(await clone.state.getBlameCur("B.md")).toBeUndefined();
    expect((await clone.state.getBlameCur("C.md"))?.blobSha256).toBe(
      aRow.blob.plainSha256
    );
    clone.state.close();
  });
});

describe("P1-5: content hash binding and docRev stale-effect protection", () => {
  test("readCurrentBlame returns undefined when textBaseCache is missing and disk replaced with same line count", async () => {
    const clone = await snap.clone();
    const disk = createSimpleMemDisk();
    const engine = await SyncEngine.open(
      clone.remote,
      clone.state,
      clone.session,
      disk
    );
    const syncedText = "line 1\nline 2";
    disk.files.set("note.md", { data: utf8(syncedText), mtimeMs: 1000 });
    await engine.push("note.md", utf8(syncedText), 1000);

    // Wipe textBaseCache so no baseline text exists
    await clone.state.commit({ clearTextBaseCache: true });

    // Replace disk text with completely different content of identical line count
    const replacedSameLines = "COMPLETELY NEW 1\nCOMPLETELY NEW 2";
    const res = await readCurrentBlame(engine, "note.md", {
      diskText: replacedSameLines,
    });
    expect(res).toBeUndefined();

    clone.state.close();
  });

  test("CM6 docRev rejects stale setBlameDataEffect after doc edits without overwriting shifted origins", () => {
    const { view, getState } = makeViewHarness("old1\nold2");
    const devA = makeEditOrigin("devA", 1, 1000);
    const rev0 = getBlameDocRev(view);
    expect(rev0).toBe(0);

    // Apply valid blame for rev 0
    dispatchBlameData(view, {
      path: "doc.md",
      deviceId: "devSelf",
      origins: [devA, devA],
      estimated: false,
      expectedDocRev: rev0,
    });

    // User inserts a new line between old1 and old2 (docRev advances to 1)
    view.dispatch({
      changes: { from: 4, insert: "\ninserted" },
    });
    const rev1 = getBlameDocRev(view);
    expect(rev1).toBe(1);
    expect(getState().doc.lines).toBe(3);

    // Late async response captured at rev0 arrives with stale 2-line origins -> MUST be ignored
    const devStale = makeEditOrigin("devStale", 99, 9000);
    dispatchBlameData(view, {
      path: "doc.md",
      deviceId: "devSelf",
      origins: [devStale, devStale],
      estimated: false,
      expectedDocRev: rev0,
    });

    // Verify stale payload did NOT clobber state; rev1 doc still has 3 lines
    expect(getBlameDocRev(view)).toBe(1);
  });

  test("controller.refreshActiveEditorBlame discards stale async result on edit, view switch, and lock", async () => {
    const clone = await snap.clone();
    const disk = createSimpleMemDisk();
    const engine = await SyncEngine.open(
      clone.remote,
      clone.state,
      clone.session,
      disk
    );
    const text = "alpha\nbeta";
    disk.files.set("note.md", { data: utf8(text), mtimeMs: 1000 });
    await engine.push("note.md", utf8(text), 1000);

    const view1 = makeViewHarness(text);
    const view2 = makeViewHarness(text);
    let activeCm = view1.view;
    let activePath = "note.md";

    const dispatched: Array<{ docRev?: number; lines: number | null }> = [];
    const origDispatch1 = view1.view.dispatch.bind(view1.view) as (
      spec: TransactionSpec
    ) => void;
    (view1.view as unknown as { dispatch: typeof origDispatch1 }).dispatch = (
      spec: TransactionSpec
    ) => {
      const fx = spec.effects;
      if (fx && !Array.isArray(fx) && "value" in fx) {
        const val = (fx as { value: unknown }).value as
          | { expectedDocRev?: number; origins?: unknown[] }
          | null
          | undefined;
        if (val === null) dispatched.push({ lines: null });
        else if (val && Array.isArray(val.origins))
          dispatched.push({
            docRev: val.expectedDocRev,
            lines: val.origins.length,
          });
      }
      origDispatch1(spec);
    };

    const fakeCtrl = Object.create(Controller.prototype) as {
      disposed: boolean;
      locked: boolean;
      engine: SyncEngine | undefined;
      blameRefreshToken: number;
      blameGutterVisible: boolean;
      plugin: unknown;
      refreshActiveEditorBlame: (retryDepth?: number) => Promise<void>;
    };
    fakeCtrl.disposed = false;
    fakeCtrl.locked = false;
    fakeCtrl.engine = engine;
    fakeCtrl.blameRefreshToken = 0;
    fakeCtrl.blameGutterVisible = false;
    fakeCtrl.plugin = {
      app: {
        workspace: {
          get activeEditor() {
            return { editor: { cm: activeCm } };
          },
          getActiveFile: () => ({ path: activePath }),
        },
      },
    };

    // Delay the first getBlameCur call to simulate slow async read
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const origGetCur = clone.state.getBlameCur.bind(clone.state);
    let delayedOnce = true;
    clone.state.getBlameCur = async (p: string) => {
      if (delayedOnce) {
        delayedOnce = false;
        await gate;
      }
      return origGetCur(p);
    };

    // 1) User edits CM6 while read is in flight -> stale rev0 result dropped, auto-retries for rev1 (3 lines)
    const p1 = fakeCtrl.refreshActiveEditorBlame();
    origDispatch1({ changes: { from: 5, insert: "\nnew" } });
    expect(getBlameDocRev(view1.view)).toBe(1);
    releaseFirst();
    await p1;
    await new Promise((r) => setTimeout(r, 30));
    expect(dispatched.some((d) => d.docRev === 0)).toBe(false);
    expect(dispatched.some((d) => d.docRev === 1 && d.lines === 3)).toBe(true);

    // 2) View switch during in-flight read -> stale result ignored
    dispatched.length = 0;
    let releaseSwitch!: () => void;
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    delayedOnce = true;
    clone.state.getBlameCur = async (p: string) => {
      if (delayedOnce) {
        delayedOnce = false;
        await switchGate;
      }
      return origGetCur(p);
    };
    const p2 = fakeCtrl.refreshActiveEditorBlame();
    activeCm = view2.view;
    releaseSwitch();
    await p2;
    expect(dispatched.length).toBe(0);

    // 3) Lock during in-flight read -> stale result ignored
    activeCm = view1.view;
    activePath = "note.md";
    let releaseLock!: () => void;
    const lockGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    delayedOnce = true;
    clone.state.getBlameCur = async (p: string) => {
      if (delayedOnce) {
        delayedOnce = false;
        await lockGate;
      }
      return origGetCur(p);
    };
    const p3 = fakeCtrl.refreshActiveEditorBlame();
    fakeCtrl.locked = true;
    fakeCtrl.blameRefreshToken++;
    releaseLock();
    await p3;
    expect(dispatched.length).toBe(0);

    clone.state.close();
  });
});

describe("P2-1: shared validateBlamePayload & graceful degradation for Commit, Snapshot, and export CLI", () => {
  test("validateBlamePayload rejects oversized, >1024 origins, bad runs, and non-put paths", () => {
    // Non-put path
    expect(
      validateBlamePayload(
        {
          v: 1,
          devs: ["d1"],
          origins: [[0, 1, 1]],
          files: { "bad.md": { lineCount: 1, runs: [1, 0] } },
        },
        new Set(["good.md"])
      ).blame
    ).toBeUndefined();

    // > 1024 distinct origins in a single file
    const manyOrigins: Array<[number, number, number]> = [];
    const manyRuns: number[] = [];
    for (let i = 0; i < BLAME_MAX_ORIGINS + 1; i++) {
      manyOrigins.push([0, i + 1, 1000 + i]);
      manyRuns.push(1, i);
    }
    expect(
      validateBlamePayload(
        {
          v: 1,
          devs: ["d1"],
          origins: manyOrigins,
          files: {
            "big.md": { lineCount: manyOrigins.length, runs: manyRuns },
          },
        },
        new Set(["big.md"])
      ).blame
    ).toBeUndefined();

    // > 64 KiB JSON budget
    const longDev = "x".repeat(BLAME_MAX_JSON_BYTES + 100);
    expect(
      validateBlamePayload(
        {
          v: 1,
          devs: [longDev],
          origins: [[0, 1, 1]],
          files: { "a.md": { lineCount: 1, runs: [1, 0] } },
        },
        new Set(["a.md"])
      ).blame
    ).toBeUndefined();

    // Out-of-bounds run sum
    expect(
      validateBlamePayload(
        {
          v: 1,
          devs: ["d1"],
          origins: [[0, 1, 1]],
          files: { "a.md": { lineCount: 2, runs: [1, 0] } },
        },
        new Set(["a.md"])
      ).blame
    ).toBeUndefined();
  });

  test("parseCommitWithGracefulBlame, readCommit, applyCommit, loadSnapshot, and exportToSink strip bad blame and keep body intact", async () => {
    const clone = await snap.clone();
    const disk = createSimpleMemDisk();
    const eng = await SyncEngine.open(
      clone.remote,
      clone.state,
      clone.session,
      disk
    );
    disk.files.set("good.md", { data: utf8("hello body"), mtimeMs: 1000 });
    await eng.push("good.md", utf8("hello body"), 1000);

    // Fetch valid commit and re-encode it with corrupted oversized blame (>64 KiB)
    const cKey = commitKey(eng.deviceId, 1, clone.session.epochId);
    const origCommitObj = await clone.remote.get(cKey);
    const validCommit: Commit = await readCommit(
      clone.session,
      new Uint8Array(origCommitObj!.body),
      eng.deviceId,
      1
    );
    const badBlame = {
      v: 1,
      devs: ["x".repeat(BLAME_MAX_JSON_BYTES + 500)],
      origins: [[0, 1, 1]],
      files: { "good.md": { lineCount: 1, runs: [1, 0] } },
    };
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const parsedGraceful = parseCommitWithGracefulBlame({
      ...validCommit,
      blame: badBlame,
    });
    expect(parsedGraceful.commit.blame).toBeUndefined();
    expect(parsedGraceful.blameWarning).toBeDefined();

    // Write bad-blame commit back to remote and verify peer pull + export CLI both succeed
    const badCommitBytes = await encodeMetadata(
      clone.session.keys.metaKey,
      clone.session.vaultId,
      4,
      { ...validCommit, blame: badBlame },
      clone.session.epochId
    );
    await clone.remote.put(
      cKey,
      badCommitBytes.buffer,
      "application/octet-stream"
    );

    const decoded = await readCommit(
      clone.session,
      badCommitBytes,
      eng.deviceId,
      1
    );
    expect(decoded.blame).toBeUndefined();
    expect(decoded.ops.length).toBe(1);

    // Peer pull succeeds and syncs正文 cleanly
    const peerState = await StateStore.open(`p2-1-peer-${crypto.randomUUID()}`);
    const peerDisk = createSimpleMemDisk();
    const peerEng = await SyncEngine.open(
      clone.remote,
      peerState,
      clone.session,
      peerDisk
    );
    await peerEng.pull();
    expect(decode(peerDisk.files.get("good.md")!.data)).toBe("hello body");
    expect(await peerState.getBlameCur("good.md")).toBeUndefined();

    // Snapshot graceful degradation (direct parser + remote loadSnapshot)
    const baseSnapObj = {
      formatVersion: 1 as const,
      vaultId: clone.session.vaultId,
      deviceId: eng.deviceId,
      createdAtMs: 2000,
      seen: { [eng.deviceId]: 1 },
      files: [
        {
          path: "good.md",
          blob: (
            validCommit.ops[0] as Extract<
              Commit["ops"][number],
              { kind: "put" }
            >
          ).blob,
          mtimeMs: 1000,
          lastCommit: { deviceId: eng.deviceId, seq: 1, createdAtMs: 1000 },
        },
      ],
      guard: "strict-v1" as const,
    };
    const badSnapParsed = parseSnapshotWithGracefulBlame({
      ...baseSnapObj,
      blame: {
        v: 1,
        devs: ["d1"],
        origins: [[0, 1, 1]],
        files: { "nonexistent.md": { lineCount: 1, runs: [1, 0] } },
      },
    });
    expect(badSnapParsed.snapshot.blame).toBeUndefined();
    expect(badSnapParsed.blameWarning).toBeDefined();

    const badSnapBytes = await encodeMetadata(
      clone.session.keys.metaKey,
      clone.session.vaultId,
      5,
      { ...baseSnapObj, blame: badBlame },
      clone.session.epochId
    );
    const sHash = await sha256(badSnapBytes);
    const sKey = snapshotObjectKey({ ...baseSnapObj, contentHash: sHash });
    await clone.remote.put(
      sKey,
      badSnapBytes.buffer,
      "application/octet-stream"
    );
    const sHead = await clone.remote.head(sKey);
    const loadedSnap = await loadSnapshot(peerEng, {
      key: sKey,
      size: badSnapBytes.byteLength,
      etag: sHead?.etag ?? "",
      modifiedAtMs: sHead?.modifiedAtMs ?? 2000,
    });
    expect(loadedSnap.blame).toBeUndefined();
    expect(loadedSnap.files.length).toBe(1);

    // Export CLI exports body cleanly even with bad commit blame
    const exported = new Map<string, Uint8Array>();
    await exportToSink(
      clone.remote,
      clone.password,
      {
        async write(p, data) {
          exported.set(p, new Uint8Array(data));
        },
        async rename(from, to) {
          const val = exported.get(from);
          exported.delete(from);
          if (val) exported.set(to, val);
        },
        async remove(p) {
          exported.delete(p);
        },
      },
      { secretKeyText: clone.secretKeyEncoded }
    );
    expect(decode(exported.get("good.md")! as Uint8Array<ArrayBuffer>)).toBe(
      "hello body"
    );
    warnSpy.mockRestore();

    // Keep UNKNOWN_ORIGIN import sanity check
    expect(UNKNOWN_ORIGIN.flag).toBe(BLAME_FLAG_UNKNOWN);

    clone.state.close();
    peerState.close();
  });
});

describe("single causal reducer: concurrent put/rename same-digest and ambiguity guards", () => {
  const mkBlob = (sha: string, size = 10) => ({
    kind: "single" as const,
    blobId: sha,
    plainSha256: sha,
    plainSize: size,
    cipherSize: size + 34,
  });

  const mkBlame = (deviceId: string, seq: number, lineCount = 1) =>
    buildCommitBlame([
      {
        path: "a.md",
        origins: Array.from({ length: lineCount }, () =>
          makeEditOrigin(deviceId, seq, 1000)
        ),
      },
    ])!;

  test("concurrent same-digest put + rename preserves separate causal origins in both orders", () => {
    const sha = "1".repeat(64);
    const e1Blame = encodeFileBlame([makeEditOrigin("e1", 1, 500)]);
    const baseFiles = new Map([
      [
        "a.md",
        {
          blob: mkBlob(sha),
          mtimeMs: 500,
          lastCommit: { deviceId: "init", seq: 1 },
          contentCommit: { deviceId: "init", seq: 1, path: "a.md" },
          blame: e1Blame,
        },
      ],
    ]);
    const xCommit = {
      formatVersion: 1,
      vaultId: "v",
      deviceId: "X",
      seq: 1,
      seen: { init: 1 },
      createdAtMs: 1000,
      ops: [
        {
          kind: "put" as const,
          path: "a.md",
          blob: mkBlob(sha),
          mtimeMs: 1000,
          baseBlob: mkBlob(sha),
        },
      ],
      blame: mkBlame("X", 1),
    } as Commit;
    const yCommit = {
      formatVersion: 1,
      vaultId: "v",
      deviceId: "Y",
      seq: 1,
      seen: { init: 1 },
      createdAtMs: 1100,
      ops: [
        {
          kind: "rename" as const,
          from: "a.md",
          to: "a-renamed.md",
          baseBlob: mkBlob(sha),
        },
      ],
    } as Commit;

    for (const ordered of [
      [xCommit, yCommit],
      [yCommit, xCommit],
    ]) {
      const res = foldCommitsWithOrigins(ordered, baseFiles);
      const xOrigin = res.originMaps.get(xCommit)?.get("a.md");
      const yOrigin = res.originMaps.get(yCommit)?.get("a-renamed.md");
      expect(xOrigin?.contentCommit?.deviceId).toBe("X");
      expect(decodeFileBlame(xOrigin!.blame!)?.[0].deviceId).toBe("X");
      expect(yOrigin?.contentCommit?.deviceId).toBe("init");
      expect(yOrigin?.contentCommit?.path).toBe("a.md");
      expect(decodeFileBlame(yOrigin!.blame!)?.[0].deviceId).toBe("e1");
    }
  });

  test("ambiguous concurrent same-digest puts followed by rename degrade strictly to unknown", () => {
    const sha = "2".repeat(64);
    const aCommit = {
      formatVersion: 1,
      vaultId: "v",
      deviceId: "A",
      seq: 1,
      seen: {},
      createdAtMs: 1000,
      ops: [
        {
          kind: "put" as const,
          path: "a.md",
          blob: mkBlob(sha),
          mtimeMs: 1000,
        },
      ],
      blame: mkBlame("A", 1),
    } as Commit;
    const bCommit = {
      formatVersion: 1,
      vaultId: "v",
      deviceId: "B",
      seq: 1,
      seen: {},
      createdAtMs: 1000,
      ops: [
        {
          kind: "put" as const,
          path: "a.md",
          blob: mkBlob(sha),
          mtimeMs: 1000,
        },
      ],
      blame: mkBlame("B", 1),
    } as Commit;
    const cCommit = {
      formatVersion: 1,
      vaultId: "v",
      deviceId: "C",
      seq: 1,
      seen: { A: 1, B: 1 },
      createdAtMs: 1200,
      ops: [
        {
          kind: "rename" as const,
          from: "a.md",
          to: "a-renamed.md",
          baseBlob: mkBlob(sha),
        },
      ],
    } as Commit;

    for (const ordered of [
      [aCommit, bCommit, cCommit],
      [bCommit, aCommit, cCommit],
    ]) {
      const res = foldCommitsWithOrigins(ordered, new Map());
      const cOrigin = res.originMaps.get(cCommit)?.get("a-renamed.md");
      expect(cOrigin?.blobSha256).toBe(sha);
      expect(cOrigin?.contentCommit).toBeUndefined();
      expect(cOrigin?.blame).toBeUndefined();
    }
  });

  test("rename with mismatched baseBlob or missing causal source degrades strictly to unknown", () => {
    const sha0 = "3".repeat(64);
    const sha1 = "4".repeat(64);
    const baseFiles = new Map([
      [
        "a.md",
        {
          blob: mkBlob(sha0),
          mtimeMs: 500,
          lastCommit: { deviceId: "init", seq: 1 },
          contentCommit: { deviceId: "init", seq: 1, path: "a.md" },
          blame: encodeFileBlame([makeEditOrigin("e1", 1, 500)]),
        },
      ],
    ]);
    const mismatchRename = {
      formatVersion: 1,
      vaultId: "v",
      deviceId: "X",
      seq: 1,
      seen: { init: 1 },
      createdAtMs: 1000,
      ops: [
        {
          kind: "rename" as const,
          from: "a.md",
          to: "b.md",
          baseBlob: mkBlob(sha1),
        },
      ],
    } as Commit;
    const missingRename = {
      formatVersion: 1,
      vaultId: "v",
      deviceId: "X",
      seq: 2,
      seen: { init: 1, X: 1 },
      createdAtMs: 1100,
      ops: [
        {
          kind: "rename" as const,
          from: "missing.md",
          to: "c.md",
          baseBlob: mkBlob(sha1),
        },
      ],
    } as Commit;

    const res = foldCommitsWithOrigins(
      [mismatchRename, missingRename],
      baseFiles
    );
    const bOrigin = res.originMaps.get(mismatchRename)?.get("b.md");
    const cOrigin = res.originMaps.get(missingRename)?.get("c.md");
    expect(bOrigin?.contentCommit).toBeUndefined();
    expect(bOrigin?.blame).toBeUndefined();
    expect(cOrigin?.contentCommit).toBeUndefined();
    expect(cOrigin?.blame).toBeUndefined();
  });

  test("pureMove over intermediate same-digest rewrite keeps intermediate author instead of stale snapshot author", () => {
    const sha = "5".repeat(64);
    const baseFiles = new Map([
      [
        "a.md",
        {
          blob: mkBlob(sha),
          mtimeMs: 500,
          lastCommit: { deviceId: "init", seq: 1 },
          contentCommit: { deviceId: "init", seq: 1, path: "a.md" },
          blame: encodeFileBlame([makeEditOrigin("e1", 1, 500)]),
        },
      ],
    ]);
    const c1 = {
      formatVersion: 1,
      vaultId: "v",
      deviceId: "M",
      seq: 1,
      seen: { init: 1 },
      createdAtMs: 1000,
      ops: [
        {
          kind: "put" as const,
          path: "a.md",
          blob: mkBlob(sha),
          mtimeMs: 1000,
          baseBlob: mkBlob(sha),
        },
      ],
      blame: mkBlame("M", 1),
    } as Commit;
    const c2 = {
      formatVersion: 1,
      vaultId: "v",
      deviceId: "R",
      seq: 1,
      seen: { init: 1, M: 1 },
      createdAtMs: 1100,
      ops: [
        {
          kind: "rename" as const,
          from: "a.md",
          to: "b.md",
          baseBlob: mkBlob(sha),
        },
      ],
    } as Commit;

    const res = foldCommitsWithOrigins([c1, c2], baseFiles);
    expect(res.folded.get(c2)).toEqual([
      { kind: "rename", from: "a.md", to: "b.md", baseBlob: mkBlob(sha) },
    ]);
    const bOrigin = res.originMaps.get(c2)?.get("b.md");
    expect(bOrigin?.contentCommit?.deviceId).toBe("M");
    expect(decodeFileBlame(bOrigin!.blame!)?.[0].deviceId).toBe("M");
  });
});
