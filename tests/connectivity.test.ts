import { expect, test } from "vitest";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { inspectTarget } from "../src/sync/connectivity";

test("inspectTarget distinguishes empty, existing and unrelated targets", async () => {
  const remote = new FakeRemoteStore();
  expect(await inspectTarget(remote)).toBe("empty");
  await remote.put("wugan/stray", new ArrayBuffer(1), "text/plain");
  expect(await inspectTarget(remote)).toBe("unrelated");
  await remote.put("wugan/vault.json", new ArrayBuffer(1), "application/json");
  expect(await inspectTarget(remote)).toBe("existing");
});
