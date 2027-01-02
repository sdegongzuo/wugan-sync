import type { Bytes } from "../src/crypto/bytes";
import { utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { confirmAndBootstrapAdmission } from "../src/sync/admission-io";
import { type Disk, SyncEngine } from "../src/sync/engine";
import {
  buildEpochCutoverRoot,
  confirmEpochCutoverFinalCard,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  prepareEpochCutover,
  sendEpochCutoverActivation,
} from "../src/sync/epoch-cutover";
import { initFreshEpochDevice } from "../src/sync/epoch-fresh-init";
import type { VaultSession } from "../src/sync/vault";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
  unlockVaultV2,
} from "../src/sync/vault-v2";
import {
  cloneVaultSession,
  restoreFakeRemote,
  restoreStateStore,
  snapshotFakeRemote,
  snapshotStateStore,
} from "./helpers/v2-fixture";

export type VersioningMode = "disabled" | "enabled" | "suspended" | "unknown";
const versioningState = new WeakMap<object, { v: VersioningMode }>();

export function setVersioning(remote: FakeRemoteStore, mode: VersioningMode) {
  versioningState.get(remote)!.v = mode;
}

export function ossRemote() {
  const r = Object.assign(new FakeRemoteStore(), {
    supportsAppendObject: true,
  });
  versioningState.set(r, { v: "disabled" });
  (
    r as FakeRemoteStore & { bucketVersioning: () => Promise<VersioningMode> }
  ).bucketVersioning = async () => versioningState.get(r)!.v;
  return r;
}

export function memDisk() {
  const files = new Map<string, { data: Bytes; mtimeMs: number }>();
  return {
    files,
    async read(p: string) {
      return files.get(p) ?? null;
    },
    async size(p: string) {
      return files.get(p)?.data.length ?? null;
    },
    list() {
      return [...files.entries()].map(([path, v]) => ({
        path,
        size: v.data.length,
        mtimeMs: v.mtimeMs,
      }));
    },
    ignored: (p: string) => p.startsWith(".obsidian/"),
    exceedsLimit: (_s: number, _p?: string) => false,
    async apply(
      op: {
        kind: string;
        path?: string;
        from?: string;
        to?: string;
        mtimeMs?: number;
      },
      content?: Bytes
    ) {
      if (op.kind === "delete" && op.path) files.delete(op.path);
      else if (op.kind === "rename" && op.from && op.to) {
        const f = files.get(op.from);
        if (f) {
          files.delete(op.from);
          files.set(op.to, f);
        }
      } else if (op.kind === "put" && op.path && content) {
        files.set(op.path, {
          data: content,
          mtimeMs: op.mtimeMs ?? Date.now(),
        });
      }
    },
  };
}

export async function setupE1Vault(oldPassword = "pw-old-e1") {
  const remote = ossRemote();
  const st = await StateStore.open(`r2-e1-${crypto.randomUUID()}`);
  await prepareVaultV2Draft({
    state: st,
    password: oldPassword,
    updateMode: "oss-append-log",
  });
  const out = await commitPreparedVaultV2({
    remote,
    state: st,
    password: oldPassword,
  });
  const session: VaultSession = out.session;
  await confirmAndBootstrapAdmission({ remote, state: st, session });
  const disk = memDisk();
  const engine = await SyncEngine.open(
    remote,
    st,
    session,
    disk as unknown as Disk,
    false
  );
  return { remote, st, session, engine, disk, password: oldPassword };
}

export async function prepareCutoverRoot(
  v: Awaited<ReturnType<typeof setupE1Vault>>,
  newPw: string
) {
  const prep = await prepareEpochCutover({
    remote: v.remote,
    state: v.st,
    session: v.session,
    newPassword: newPw,
    stage1SecretsConfirmed: true,
  });
  await freezeEpochCutover({
    remote: v.remote,
    state: v.st,
    sourceSession: v.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  const root = await buildEpochCutoverRoot({
    remote: v.remote,
    state: v.st,
    sourceSession: v.session,
    password: newPw,
    secretKeyEncoded: prep.secretKeyEncoded,
  });
  return { prep, root, skE: prep.secretKeyEncoded, newPw };
}

export async function activateCutover(
  v: Awaited<ReturnType<typeof setupE1Vault>>,
  newPw: string
) {
  const { prep, root, skE } = await prepareCutoverRoot(v, newPw);
  await confirmEpochCutoverFinalCard({
    state: v.st,
    password: newPw,
    secretKeyEncoded: skE,
    confirmedByUser: true,
  });
  await enterEpochCutoverCommitting({
    remote: v.remote,
    state: v.st,
    sourceSession: v.session,
    password: newPw,
    secretKeyEncoded: skE,
    confirmFinalCardBackedUp: true,
  });
  const act = await sendEpochCutoverActivation({
    remote: v.remote,
    state: v.st,
    sourceSession: v.session,
    password: newPw,
    secretKeyEncoded: skE,
  });
  return { prep, root, skE, act, finalCardJson: root.finalCardJson };
}

export async function openFreshE2Device(
  remote: ReturnType<typeof ossRemote>,
  finalCardJson: string,
  pw: string
) {
  const st = await StateStore.open(`r2-e2-${crypto.randomUUID()}`);
  const u = await unlockVaultV2({
    remote,
    state: st,
    password: pw,
    recoveryCard: finalCardJson,
  });
  const disk = memDisk();
  const engine = await SyncEngine.open(
    remote,
    st,
    u.session,
    disk as unknown as Disk,
    false
  );
  await initFreshEpochDevice({
    engine,
    verifyLocalDiskEmpty: async () => disk.files.size === 0,
  });
  return { st, session: u.session, disk, engine };
}

export const textBytes = (s: string) => utf8(s);

export async function createE2PairSnapshot(pw2: string) {
  const v = await setupE1Vault();
  const cut2 = await activateCutover(v, pw2);
  const x = await openFreshE2Device(v.remote, cut2.finalCardJson, pw2);
  const ySeedId = `e2-pair-y-seed-${crypto.randomUUID()}`;
  const ySt = await StateStore.open(ySeedId);
  const yUnlock = await unlockVaultV2({
    remote: v.remote,
    state: ySt,
    password: pw2,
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
  const remoteSnap = snapshotFakeRemote(v.remote);
  const xStateSnap = await snapshotStateStore(x.st);
  const xSessionSnap = cloneVaultSession(x.session);
  const yStateSnap = await snapshotStateStore(ySt);
  const ySessionSnap = cloneVaultSession(yUnlock.session);
  const cut2Snap = {
    skE: cut2.skE,
    finalCardJson: cut2.finalCardJson,
  };
  v.st.close();
  x.st.close();
  ySt.close();
  return {
    async clone(yId: string) {
      const remote = restoreFakeRemote(remoteSnap, ossRemote);
      const xSt = await restoreStateStore(
        xStateSnap,
        `e2-pair-x-${crypto.randomUUID()}`
      );
      const xSession = cloneVaultSession(xSessionSnap);
      const xDisk = memDisk();
      const xEngine = await SyncEngine.open(
        remote,
        xSt,
        xSession,
        xDisk as unknown as Disk,
        false
      );
      const yStCloned = await restoreStateStore(yStateSnap, yId);
      const ySession = cloneVaultSession(ySessionSnap);
      const yDiskCloned = memDisk();
      const yEngineCloned = await SyncEngine.open(
        remote,
        yStCloned,
        ySession,
        yDiskCloned as unknown as Disk,
        false
      );
      return {
        v: { remote, password: v.password },
        cut2: cut2Snap,
        x: { st: xSt, session: xSession, disk: xDisk, engine: xEngine },
        yId,
        ySt: yStCloned,
        yUnlock: { session: ySession },
        yDisk: yDiskCloned,
        yEngine: yEngineCloned,
      };
    },
  };
}
