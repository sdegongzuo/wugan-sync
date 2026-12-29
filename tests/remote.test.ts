import { expect, test } from "vitest";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { RemoteError, withTimeout } from "../src/remote/store";

test("one conditional writer, isolated bytes, ordered listing and matching ETag", async () => {
  const r = new FakeRemoteStore();
  const b = Uint8Array.of(1);
  const put = () => r.put("a", b.buffer, "text/plain", { createOnly: true });
  const results = await Promise.allSettled([put(), put()]);
  expect(results.map((x) => x.status)).toEqual(["fulfilled", "rejected"]);
  b[0] = 2;
  const first = await r.get("a");
  expect(first?.body).toEqual(Uint8Array.of(1).buffer);
  await r.put("a", b.buffer, "text/plain");
  await expect(r.get("a", { etag: first?.etag })).rejects.toMatchObject({
    status: 412,
  });
  for (const k of ["ac", "ab", "b"]) await r.put(k, b.buffer, "text/plain");
  expect((await r.list("a", { startAfter: "a" })).map((x) => x.key)).toEqual([
    "ab",
    "ac",
  ]);
});
test("conditional put requires matching ETag", async () => {
  const r = new FakeRemoteStore();
  const body = new Uint8Array([1]).buffer;
  const created = await r.put("k", body, "text/plain");
  await expect(
    r.put("k", body, "text/plain", { ifMatch: '"stale"' })
  ).rejects.toMatchObject({ status: 412 });
  await expect(
    r.put("missing", body, "text/plain", { ifMatch: created.etag })
  ).rejects.toMatchObject({ status: 412 });
  const updated = await r.put("k", body, "text/plain", {
    ifMatch: created.etag,
  });
  expect(updated.etag).not.toBe(created.etag);
});
test("withTimeout rejects hung requests and aborts", async () => {
  await expect(
    withTimeout(() => new Promise<void>(() => {}), 5)
  ).rejects.toMatchObject({ status: 408 });
  await expect(
    withTimeout(() => new Promise<void>(() => {}), 1000, AbortSignal.abort())
  ).rejects.toMatchObject({ name: "AbortError" });
});
test("retry throttle, lost response and cancel", async () => {
  const r = new FakeRemoteStore();
  const failures = [429, 503];
  r.before = () => {
    const status = failures.shift();
    if (status) throw new RemoteError(status);
  };
  await r.list("");
  expect(r.calls.length).toBe(3);
  r.after = ({ method }) => {
    if (method === "put") throw new Error("interrupted");
  };
  await expect(r.put("chunk", new ArrayBuffer(1), "binary")).rejects.toThrow(
    "interrupted"
  );
  expect(await r.head("chunk")).toBeTruthy();
  const controller = new AbortController();
  controller.abort();
  await expect(r.delete("chunk", controller.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(await r.head("chunk")).toBeTruthy();
});
