import { expect, test } from "vitest";
import { createVault } from "../src/crypto/keys";
import { verifyRunningPassword } from "../src/sync/vault";
import { sameTarget } from "../src/ui/same-target";
import type { Settings } from "../src/ui/settings";

const settings = {
  provider: "oss",
  endpoint: "https://example.com",
  bucket: "bucket",
  region: "region",
  root: "root",
  virtualHost: true,
} as Settings;
const credentials = { accessKeyId: "key", secretAccessKey: "secret" };

test("running password preflight rejects wrong vault, password and cancellation", async () => {
  const { meta } = await createVault("correct");
  await expect(
    verifyRunningPassword(meta, meta.vaultId, "correct")
  ).resolves.toBeUndefined();
  await expect(
    verifyRunningPassword(meta, meta.vaultId, "wrong")
  ).rejects.toThrow();
  await expect(verifyRunningPassword(meta, "other", "correct")).rejects.toThrow(
    "仓库标识不一致"
  );
  const controller = new AbortController();
  controller.abort();
  await expect(
    verifyRunningPassword(meta, meta.vaultId, "correct", controller.signal)
  ).rejects.toMatchObject({ name: "AbortError" });
});

test("same target requires identical connection and credentials", () => {
  expect(
    sameTarget(
      settings,
      { ...settings, background: false },
      credentials,
      credentials
    )
  ).toBe(true);
  for (const change of [
    { provider: "s3" as const },
    { endpoint: "https://other.example" },
    { bucket: "other" },
    { region: "other" },
    { root: "other" },
    { virtualHost: false },
  ])
    expect(
      sameTarget(settings, { ...settings, ...change }, credentials, credentials)
    ).toBe(false);
  expect(
    sameTarget(settings, settings, credentials, {
      ...credentials,
      secretAccessKey: "other",
    })
  ).toBe(false);
  expect(
    sameTarget(settings, settings, credentials, {
      ...credentials,
      accessKeyId: "other",
    })
  ).toBe(false);
});
