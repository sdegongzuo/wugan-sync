import { describe, expect, it } from "vitest";
import { utf8 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { type EpochBoxRecord, isEpochBoxRecord } from "../src/sync/epoch-box";
import {
  buildEpochCutoverRoot,
  CUTOVER_BOX_META_KEY,
  confirmEpochCutoverFinalCard,
  enterEpochCutoverCommitting,
  freezeEpochCutover,
  prepareEpochCutover,
  sendEpochCutoverActivation,
} from "../src/sync/epoch-cutover";
import { unlockVaultV2 } from "../src/sync/vault-v2";
import { openFreshE2Device, setupE1Vault } from "./epoch-round2-helpers";

describe("真实 600k PBKDF2 端到端切钥冒烟", () => {
  it("EpochBoxRecord.iterations === 600_000 且 E1→E2 切钥与新设备解锁通过", async () => {
    const newPw = "pw-real-kdf-e2";
    const v = await setupE1Vault("pw-real-kdf-e1");
    await v.engine.push("smoke.md", utf8("real-600k-smoke"), 100);
    const prep = await prepareEpochCutover({
      remote: v.remote,
      state: v.st,
      session: v.session,
      newPassword: newPw,
      stage1SecretsConfirmed: true,
    });
    expect(prep.secretKeyEncoded.startsWith("WGN1-")).toBe(true);
    const box = await v.st.getMeta<unknown>(CUTOVER_BOX_META_KEY);
    expect(isEpochBoxRecord(box)).toBe(true);
    expect((box as EpochBoxRecord).iterations).toBe(600_000);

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
    await confirmEpochCutoverFinalCard({
      state: v.st,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
      confirmedByUser: true,
    });
    await enterEpochCutoverCommitting({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
      confirmFinalCardBackedUp: true,
    });
    await sendEpochCutoverActivation({
      remote: v.remote,
      state: v.st,
      sourceSession: v.session,
      password: newPw,
      secretKeyEncoded: prep.secretKeyEncoded,
    });
    const e2Dev = await openFreshE2Device(v.remote, root.finalCardJson, newPw);
    const reopenState = await StateStore.open(
      `real-kdf-reopen-${crypto.randomUUID()}`
    );
    try {
      const unlocked = await unlockVaultV2({
        remote: v.remote,
        state: reopenState,
        password: newPw,
        recoveryCard: root.finalCardJson,
      });
      expect(unlocked.session.epoch).toBe(2);
      expect(e2Dev.session.vaultId).toBe(v.session.vaultId);
    } finally {
      reopenState.close();
      e2Dev.st.close();
      v.st.close();
    }
  }, 60_000);
});
