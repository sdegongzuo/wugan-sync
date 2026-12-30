import { parse } from "valibot";
import { expect, test, vi } from "vitest";
import { VaultMeta } from "../src/core/schema";
import { decode } from "../src/crypto/bytes";
import { unlock } from "../src/crypto/keys";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError } from "../src/remote/store";
import { changeVaultPassword, connect } from "../src/sync/vault";

const path = "wugan/vault.json";

async function setup(password = "old-pass") {
  const remote = new FakeRemoteStore();
  const session = await connect(remote, password);
  return { remote, session };
}

test("changeVaultPassword uses ifMatch on S3 and omits it on OSS", async () => {
  const s3 = await setup();
  const metaObj = await s3.remote.get(path);
  if (!metaObj) throw new Error("Missing vault metadata");
  const previous = parse(
    VaultMeta,
    JSON.parse(decode(new Uint8Array(metaObj.body)))
  );
  const s3Put = vi.spyOn(s3.remote, "put");
  const s3Result = await changeVaultPassword(
    s3.remote,
    s3.session,
    "old-pass",
    "new-pass"
  );
  expect(s3Put.mock.calls[0][3]?.ifMatch).toBeTruthy();
  expect(s3Result.crypto?.wrappedMasterKey).not.toBe(
    previous.crypto?.wrappedMasterKey
  );
  await expect(unlock(s3Result, "new-pass")).resolves.toBeDefined();
  await expect(unlock(s3Result, "old-pass")).rejects.toThrow();

  const oss = await setup();
  (oss.remote as { supportsPutIfMatch?: boolean }).supportsPutIfMatch = false;
  const ossPut = vi.spyOn(oss.remote, "put");
  const ossResult = await changeVaultPassword(
    oss.remote,
    oss.session,
    "old-pass",
    "new-pass"
  );
  expect(ossPut.mock.calls[0][3]?.ifMatch).toBeUndefined();
  await expect(unlock(ossResult, "new-pass")).resolves.toBeDefined();
});

test("changeVaultPassword reports concurrent modification on 409/412", async () => {
  for (const status of [409, 412]) {
    const { remote, session } = await setup();
    vi.spyOn(remote, "put").mockRejectedValueOnce(new RemoteError(status));
    await expect(
      changeVaultPassword(remote, session, "old-pass", "new-pass")
    ).rejects.toThrow("检测到其他设备刚修改了口令");
  }
});

test("ambiguous change timeout confirms applied write and does not replay", async () => {
  const { remote, session } = await setup();
  const original = remote.put.bind(remote);
  const put = vi
    .spyOn(remote, "put")
    .mockImplementation(async (key, body, type, options) => {
      await original(key, body, type, options);
      throw new Error("socket timeout");
    });
  const result = await changeVaultPassword(
    remote,
    session,
    "old-pass",
    "new-pass"
  );
  expect(put).toHaveBeenCalledTimes(1);
  await expect(unlock(result, "new-pass")).resolves.toBeDefined();
});

test("ambiguous change timeout without remote apply reports not applied", async () => {
  const { remote, session } = await setup();
  const put = vi
    .spyOn(remote, "put")
    .mockRejectedValueOnce(new RemoteError(503));
  await expect(
    changeVaultPassword(remote, session, "old-pass", "new-pass")
  ).rejects.toThrow("当前回读仍为旧口令，原请求最终结果未知");
  expect(put).toHaveBeenCalledTimes(1);
  const current = await connect(remote, "old-pass");
  expect(current.vaultId).toBe(session.vaultId);
  await expect(connect(remote, "new-pass")).rejects.toThrow();
});

test("ambiguous change timeout with unreadable probe reports unknown state", async () => {
  const { remote, session } = await setup();
  const originalGet = remote.get.bind(remote);
  let gets = 0;
  vi.spyOn(remote, "get").mockImplementation(async (key, options) => {
    gets++;
    if (gets > 1) throw new Error("network down");
    return originalGet(key, options);
  });
  const put = vi
    .spyOn(remote, "put")
    .mockRejectedValueOnce(new Error("socket timeout"));
  await expect(
    changeVaultPassword(remote, session, "old-pass", "new-pass")
  ).rejects.toThrow("无法确认远端改密结果");
  expect(put).toHaveBeenCalledTimes(1);
});
