import { expect, test } from "vitest";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError } from "../src/remote/store";
import { inspectTarget } from "../src/sync/connectivity";

test("inspectTarget distinguishes empty, existing and unrelated targets", async () => {
  const remote = new FakeRemoteStore();
  expect(await inspectTarget(remote)).toBe("empty");
  await remote.put("wugan/stray", new ArrayBuffer(1), "text/plain");
  expect(await inspectTarget(remote)).toBe("unrelated");
  await remote.put("wugan/vault.json", new ArrayBuffer(1), "application/json");
  expect(await inspectTarget(remote)).toBe("existing");
});

test("inspectTarget requires list permission and checks vault only for nonempty prefixes", async () => {
  const remote = new FakeRemoteStore();
  await remote.put("other/key", new ArrayBuffer(0), "text/plain");
  remote.calls.length = 0;
  expect(await inspectTarget(remote)).toBe("empty");
  expect(remote.calls.map((c) => c.method)).toEqual(["list"]);
  await remote.put("wugan/a", new ArrayBuffer(0), "text/plain");
  remote.calls.length = 0;
  expect(await inspectTarget(remote)).toBe("unrelated");
  expect(remote.calls.map((c) => c.method)).toEqual(["list", "head", "head"]);
  remote.before = (call) => {
    if (call.method === "list") throw new Error("denied");
  };
  await expect(inspectTarget(remote)).rejects.toThrow("denied");
  const controller = new AbortController();
  controller.abort();
  await expect(inspectTarget(remote, controller.signal)).rejects.toThrow();
});

test("vault head failures propagate and missing vault remains unrelated", async () => {
  const remote = new FakeRemoteStore();
  await remote.put("wugan/a", new ArrayBuffer(0), "text/plain");
  expect(await inspectTarget(remote)).toBe("unrelated");
  remote.before = (call) => {
    if (call.method === "head") throw new RemoteError(403);
  };
  await expect(inspectTarget(remote)).rejects.toMatchObject({ status: 403 });
  remote.before = undefined;
  await remote.delete("wugan/a");
  await remote.put("wugan/vault.json", new ArrayBuffer(0), "application/json");
  remote.calls.length = 0;
  expect(await inspectTarget(remote)).toBe("existing");
  expect(remote.calls.map((c) => c.method)).toEqual(["list"]);
  await remote.delete("wugan/vault.json");
  await remote.put(
    "wugan/vault-v2.json",
    new ArrayBuffer(0),
    "application/json"
  );
  remote.calls.length = 0;
  expect(await inspectTarget(remote)).toBe("existing");
  expect(remote.calls.map((c) => c.method)).toEqual(["list"]);
});
