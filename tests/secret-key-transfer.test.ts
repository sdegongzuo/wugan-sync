import "fake-indexeddb/auto";
import { describe, expect, test, vi } from "vitest";

vi.mock("obsidian", async () => {
  const { createObsidianUiHarness } = await import("./helpers/obsidian-dom");
  return createObsidianUiHarness().module;
});

import { generateSecretKey } from "../src/crypto/secret-key";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import {
  commitPreparedVaultV2,
  prepareVaultV2Draft,
  readEffectiveV2,
} from "../src/sync/vault-v2";
import {
  decodeSecretKeyQrPayload,
  encodeSecretKeyQrPayload,
  importSecretKeyFromEncryptedPayload,
  parseSecretKeyFromRecoveryInput,
  SK_QR_PREFIX,
} from "../src/ui/secret-key-transfer";

describe("E1/E2+ Secret Key 恢复卡回填与加密二维码载荷", () => {
  test("解析 JSON（secretKey/secretKeyEncoded）、纯文本恢复卡与裸 WGN1 字符串", async () => {
    const sk = await generateSecretKey();
    expect(
      await parseSecretKeyFromRecoveryInput(
        JSON.stringify({ secretKey: sk.encoded })
      )
    ).toBe(sk.encoded);
    expect(
      await parseSecretKeyFromRecoveryInput(
        JSON.stringify({ secretKeyEncoded: sk.encoded })
      )
    ).toBe(sk.encoded);
    expect(
      await parseSecretKeyFromRecoveryInput(
        `wugan-sync 恢复卡\nSecretKey: ${sk.encoded}\nRecoveryKey: WGR1-XXX`
      )
    ).toBe(sk.encoded);
    expect(await parseSecretKeyFromRecoveryInput(`  ${sk.encoded}  `)).toBe(
      sk.encoded
    );
    await expect(
      parseSecretKeyFromRecoveryInput("没有密钥的文本")
    ).rejects.toThrow("未在内容中识别");
    await expect(parseSecretKeyFromRecoveryInput("{bad json")).rejects.toThrow(
      "JSON"
    );
  });

  test("加密二维码载荷往返正确；错误口令与篡改密文被拒绝", async () => {
    const sk = await generateSecretKey();
    const payload = {
      v: 1 as const,
      vaultId: "vault-1",
      genesisSha256: "a".repeat(64),
      secretKey: sk.encoded,
      epoch: 1,
    };
    const qr = await encodeSecretKeyQrPayload(payload, "temp-pass-123");
    expect(qr.startsWith(SK_QR_PREFIX)).toBe(true);

    const decoded = await decodeSecretKeyQrPayload(qr, "temp-pass-123");
    expect(decoded).toEqual(payload);

    await expect(decodeSecretKeyQrPayload(qr, "wrong-pass")).rejects.toThrow(
      "解密失败"
    );

    const idx = qr.length - 10;
    const flipped =
      qr.slice(0, idx) + (qr[idx] === "A" ? "B" : "A") + qr.slice(idx + 1);
    await expect(
      decodeSecretKeyQrPayload(flipped, "temp-pass-123")
    ).rejects.toThrow();
  });

  test("importSecretKeyFromEncryptedPayload 端到端校验目标仓库 vaultId / genesisSha256 / epoch", async () => {
    const remote = new FakeRemoteStore();
    remote.supportsPutIfMatch = true;
    const st = await StateStore.open(`sk-import-${crypto.randomUUID()}`);
    await prepareVaultV2Draft({
      state: st,
      password: "sync-password-1",
      updateMode: "if-match-object",
    });
    const out = await commitPreparedVaultV2({
      remote,
      state: st,
      password: "sync-password-1",
    });
    const skEncoded = await st.getV2SecretKey({
      vaultId: out.session.vaultId,
      genesisSha256: (await readEffectiveV2(remote))!.genesisSha256,
    });
    const eff = (await readEffectiveV2(remote))!;
    const qr = await encodeSecretKeyQrPayload(
      {
        v: 1,
        vaultId: eff.vaultId,
        genesisSha256: eff.genesisSha256,
        secretKey: skEncoded!,
        epoch: eff.epoch ?? 1,
      },
      "xfer-pw-9"
    );

    const imported = await importSecretKeyFromEncryptedPayload({
      remote,
      rawText: qr,
      password: "xfer-pw-9",
    });
    expect(imported.secretKey).toBe(skEncoded);

    const badVaultQr = await encodeSecretKeyQrPayload(
      {
        v: 1,
        vaultId: "other-vault",
        genesisSha256: eff.genesisSha256,
        secretKey: skEncoded!,
        epoch: 1,
      },
      "xfer-pw-9"
    );
    await expect(
      importSecretKeyFromEncryptedPayload({
        remote,
        rawText: badVaultQr,
        password: "xfer-pw-9",
      })
    ).rejects.toThrow("vaultId");

    const badEpochQr = await encodeSecretKeyQrPayload(
      {
        v: 1,
        vaultId: eff.vaultId,
        genesisSha256: eff.genesisSha256,
        secretKey: skEncoded!,
        epoch: 2,
        epochId: "e2-fake",
      },
      "xfer-pw-9"
    );
    await expect(
      importSecretKeyFromEncryptedPayload({
        remote,
        rawText: badEpochQr,
        password: "xfer-pw-9",
      })
    ).rejects.toThrow("纪元");
    st.close();
  });
});
