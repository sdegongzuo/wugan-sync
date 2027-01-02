import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const kdfMock = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/crypto/pbkdf2", async () => {
  const { createFastPbkdf2Mock } = await import("./helpers/fast-kdf");
  return createFastPbkdf2Mock(kdfMock);
});
afterAll(() => {
  expect(kdfMock.calls).toBeGreaterThan(0);
});

vi.mock("../src/sync/admission", async (orig) => {
  const m = await orig<typeof import("../src/sync/admission")>();
  return { ...m, ADMISSION_NORMAL_LIMIT: 64 * 1024 };
});

import { decode, utf8 } from "../src/crypto/bytes";
import { from64 } from "../src/crypto/keys";
import { readAdmission } from "../src/sync/admission-io";
import { SyncEngine } from "../src/sync/engine";
import { joinEpoch } from "../src/sync/engine-join";
import {
  buildEpochCutoverRoot,
  confirmEpochCutoverFinalCard,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  prepareEpochCutover,
  sendEpochCutoverActivation,
} from "../src/sync/epoch-cutover";
import {
  RETAINED_UNRECOVERED_META_KEY,
  type RetainedUnrecoveredRecord,
} from "../src/sync/epoch-join-guard";
import { admissionKeyFor } from "../src/sync/epoch-ns";
import { AdmissionSoftLimitReservedError } from "../src/sync/outbox";
import { memDisk, ossRemote, setupE1Vault } from "./epoch-round2-helpers";
import {
  cloneVaultSession,
  restoreFakeRemote,
  restoreStateStore,
  snapshotFakeRemote,
  snapshotStateStore,
} from "./helpers/v2-fixture";

type SeedSnap = {
  remote: ReturnType<typeof snapshotFakeRemote>;
  state: Awaited<ReturnType<typeof snapshotStateStore>>;
  session: Awaited<ReturnType<typeof setupE1Vault>>["session"];
  diskFiles: Array<[string, { data: Uint8Array; mtimeMs: number }]>;
  password: string;
};

let nearSoftLimitSnap: SeedSnap;

async function cloneSeededVault() {
  const remote = restoreFakeRemote(nearSoftLimitSnap.remote, ossRemote);
  const st = await restoreStateStore(
    nearSoftLimitSnap.state,
    `r3-sl-${crypto.randomUUID()}`
  );
  const session = cloneVaultSession(nearSoftLimitSnap.session);
  const disk = memDisk();
  for (const [k, val] of nearSoftLimitSnap.diskFiles) {
    disk.files.set(k, { data: val.data.slice(0), mtimeMs: val.mtimeMs });
  }
  const engine = await SyncEngine.open(
    remote,
    st,
    session,
    disk as never,
    false
  );
  return {
    remote,
    st,
    session,
    engine,
    disk,
    password: nearSoftLimitSnap.password,
  };
}

describe("dot 第 3 轮 P1-2：准入软限预留前置与残余容量受限 Outbox 保全（64 KiB mock 软限）", () => {
  beforeAll(async () => {
    const v = await setupE1Vault("pw-soft-seed");
    for (let i = 0; i < 220; i++) {
      const st = (
        await readAdmission({
          remote: v.remote,
          state: v.st,
          session: v.session,
        })
      ).state;
      if (st.lastOffset >= 49500) break;
      await v.engine.push(
        "seed-" + i + ".md",
        utf8("seed-body-" + i),
        2000 + i
      );
    }
    const afterOffset = (
      await readAdmission({ remote: v.remote, state: v.st, session: v.session })
    ).state.lastOffset;
    expect(afterOffset).toBeGreaterThanOrEqual(49500);
    expect(afterOffset).toBeLessThan(54000);
    nearSoftLimitSnap = {
      remote: snapshotFakeRemote(v.remote),
      state: await snapshotStateStore(v.st),
      session: cloneVaultSession(v.session),
      diskFiles: [...v.disk.files.entries()].map(([k, val]) => [
        k,
        { data: val.data.slice(0), mtimeMs: val.mtimeMs },
      ]),
      password: v.password,
    };
    v.st.close();
  }, 30_000);

  it("接近软限时新 push 在 Outbox 落盘前抛 AdmissionSoftLimitReservedError 且 Outbox 保持 0", async () => {
    const v = await cloneSeededVault();
    let reached = false;
    for (let i = 0; i < 220; i++) {
      try {
        await v.engine.push("f-" + i + ".md", utf8("body-" + i), 1000 + i);
      } catch (err) {
        expect(err).toBeInstanceOf(AdmissionSoftLimitReservedError);
        reached = true;
        break;
      }
    }
    expect(reached).toBe(true);
    expect(await v.st.outbox()).toHaveLength(0);
    const st = (
      await readAdmission({ remote: v.remote, state: v.st, session: v.session })
    ).state;
    expect(st.lastOffset).toBeLessThan(64 * 1024);
    expect(st.lastOffset).toBeGreaterThan(48 * 1024);
  }, 30_000);

  it("软限临近（>= limit-16KiB）存在已冻结未 admit Outbox 时 C7 走保全例外不清零，切 E2 并 join 保全原文", async () => {
    const v = await cloneSeededVault();
    const beforeOffset = (
      await readAdmission({ remote: v.remote, state: v.st, session: v.session })
    ).state.lastOffset;
    expect(beforeOffset).toBeGreaterThanOrEqual(49500);
    expect(beforeOffset).toBeLessThan(54000);

    const origAppend = v.remote.appendObject!.bind(v.remote);
    let injected = false;
    v.remote.appendObject = async (key, pos, body, signal) => {
      if (!injected && key === admissionKeyFor()) {
        injected = true;
        throw new Error("injected admit append failure near soft limit");
      }
      return origAppend(key, pos, body, signal);
    };
    await expect(
      v.engine.push("victim.md", utf8("VICTIM-UNADMITTED-EXACT-BYTES"), 5000)
    ).rejects.toThrow("injected admit append failure");
    v.remote.appendObject = origAppend;
    expect(injected).toBe(true);
    const ob = await v.st.outbox();
    expect(ob).toHaveLength(1);
    expect(ob[0].commitBytesSha256).toBeTruthy();
    expect(ob[0].seq).toBe(
      ((
        await readAdmission({
          remote: v.remote,
          state: v.st,
          session: v.session,
        })
      ).state.admittedSeq[v.engine.deviceId] ?? 0) + 1
    );

    const prep = await prepareEpochCutover({
      remote: v.remote,
      state: v.st,
      session: v.session,
      newPassword: "pw-soft-e2",
      stage1SecretsConfirmed: true,
    });
    expect(await v.st.outbox()).toHaveLength(1);
    await freezeEpochCutover({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: "pw-soft-e2",
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    const rb = await buildEpochCutoverRoot({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: "pw-soft-e2",
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    await confirmEpochCutoverFinalCard({
      state: v.st,
      password: "pw-soft-e2",
      secretKeyEncoded: prep.secretKeyEncoded,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: "pw-soft-e2",
      secretKeyEncoded: prep.secretKeyEncoded,
      confirmFinalCardBackedUp: true,
    });
    await sendEpochCutoverActivation({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: "pw-soft-e2",
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    const uE2 = await (await import("../src/sync/vault-v2")).unlockVaultV2({
      remote: v.remote,
      state: v.st,
      password: "pw-soft-e2",
      recoveryCard: rb.finalCardJson,
    });
    const engE2 = await SyncEngine.open(
      v.remote,
      v.st,
      uE2.session,
      v.disk as never,
      false
    );
    const jr = await joinEpoch({
      engine: engE2,
      password: "pw-soft-e2",
      secretKeyEncoded: prep.secretKeyEncoded,
      priorSession: v.session,
      confirmDeletes: true,
    });
    expect(jr.status).toBe("completed");
    const onDisk = v.disk.files.get("victim.md");
    const retained = v.st.getRetainedUnrecovered();
    let inRetained = false;
    for (const r of retained) {
      const bytes = await v.st.readRetainedBytes(r, "inline");
      if (bytes && decode(bytes) === "VICTIM-UNADMITTED-EXACT-BYTES") {
        inRetained = true;
        break;
      }
    }
    const inConflicts = v.st
      .getConflicts()
      .some(
        (c) =>
          (c.current?.inlineBase64 &&
            decode(from64(c.current.inlineBase64)) ===
              "VICTIM-UNADMITTED-EXACT-BYTES") ||
          (c.other?.inlineBase64 &&
            decode(from64(c.other.inlineBase64)) ===
              "VICTIM-UNADMITTED-EXACT-BYTES")
      );
    const onDiskMatch =
      onDisk && decode(onDisk.data) === "VICTIM-UNADMITTED-EXACT-BYTES";
    expect(Boolean(onDiskMatch || inRetained || inConflicts)).toBe(true);
  }, 30_000);
});
