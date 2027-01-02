import { describe, expect, test, vi } from "vitest";

vi.mock("obsidian", async () => {
  const { createObsidianUiHarness } = await import("./helpers/obsidian-dom");
  return createObsidianUiHarness().module;
});

import { generateSecretKey } from "../src/crypto/secret-key";
import {
  decodeSecretKeyQrPayload,
  encodeSecretKeyQrPayload,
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

    const flipped = qr.slice(0, -1) + (qr.endsWith("A") ? "B" : "A");
    await expect(
      decodeSecretKeyQrPayload(flipped, "temp-pass-123")
    ).rejects.toThrow();
  });
});
