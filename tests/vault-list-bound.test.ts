import { expect, test, vi } from "vitest";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { connect } from "../src/sync/vault";

test("initialization checks one object and rereads a concurrent winner", async () => {
  const remote = new FakeRemoteStore();
  const winner = await connect(remote, "pw");
  const get = remote.get.bind(remote);
  vi.spyOn(remote, "get")
    .mockImplementationOnce(async () => null)
    .mockImplementation(get);
  const list = vi.spyOn(remote, "list");
  const result = await connect(remote, "pw");
  expect(result.vaultId).toBe(winner.vaultId);
  expect(list).toHaveBeenCalledWith(
    "wugan/",
    expect.objectContaining({ maxKeys: 1 })
  );
});

test("initialization rejects a nonempty repository without metadata", async () => {
  const remote = new FakeRemoteStore();
  await remote.put(
    "wugan/unrelated",
    new ArrayBuffer(1),
    "application/octet-stream"
  );
  const list = vi.spyOn(remote, "list");
  await expect(connect(remote, "pw")).rejects.toThrow("Missing vault metadata");
  expect(list).toHaveBeenCalledWith(
    "wugan/",
    expect.objectContaining({ maxKeys: 1 })
  );
});
