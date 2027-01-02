import { expect, test } from "vitest";
import { type Bytes, utf8 } from "../src/crypto/bytes";
import type { Transport } from "../src/remote/s3-store";
import { WebDavStore } from "../src/remote/webdav-store";

test("WebDavStore enforces chunk lane concurrency and handles abort while queued", async () => {
  const mkStore = (mobile: boolean, handler: Transport) =>
    new WebDavStore(
      {
        endpoint: "https://dav.test/files/",
        root: "vault",
        accessKeyId: "u",
        secretAccessKey: "p",
        mobile,
      },
      handler
    );

  const checkLimit = async (mobile: boolean, expectedMax: number) => {
    let activePuts = 0;
    let peakPuts = 0;
    const remote = mkStore(mobile, async (req) => {
      if (req.method === "PUT") {
        activePuts++;
        peakPuts = Math.max(peakPuts, activePuts);
        await new Promise((r) => setTimeout(r, 15));
        activePuts--;
        const headers: Record<string, string> = { etag: '"e"' };
        return { status: 201, headers, arrayBuffer: new ArrayBuffer(0) };
      }
      const headers: Record<string, string> = {
        etag: '"e"',
        "content-length": "4",
        "last-modified": "Tue, 29 Dec 2026 05:00:00 GMT",
      };
      return {
        status: 200,
        headers,
        arrayBuffer: new ArrayBuffer(0),
      };
    });
    const body = utf8("1234").buffer;
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        remote.put(`wugan/blobs/${i}`, body, "application/octet-stream", {
          chunk: true,
        })
      )
    );
    expect(peakPuts).toBeLessThanOrEqual(expectedMax);
    expect(peakPuts).toBeGreaterThan(1);
  };

  await checkLimit(true, 2);
  await checkLimit(false, 4);

  // Abort while queued behind mobile chunk lane
  const waiters: Array<() => void> = [];
  const abortRemote = mkStore(true, async (req) => {
    if (req.method === "PUT") {
      await new Promise<void>((r) => waiters.push(r));
      const headers: Record<string, string> = { etag: '"e"' };
      return { status: 201, headers, arrayBuffer: new ArrayBuffer(0) };
    }
    const headers: Record<string, string> = {
      etag: '"e"',
      "content-length": "4",
      "last-modified": "Tue, 29 Dec 2026 05:00:00 GMT",
    };
    return {
      status: 200,
      headers,
      arrayBuffer: new ArrayBuffer(0),
    };
  });
  const body = utf8("1234").buffer;
  const p1 = abortRemote.put(
    "wugan/blobs/1",
    body,
    "application/octet-stream",
    { chunk: true }
  );
  const p2 = abortRemote.put(
    "wugan/blobs/2",
    body,
    "application/octet-stream",
    { chunk: true }
  );
  const ac = new AbortController();
  const p3 = abortRemote.put(
    "wugan/blobs/3",
    body,
    "application/octet-stream",
    {
      chunk: true,
      signal: ac.signal,
    }
  );
  ac.abort();
  await expect(p3).rejects.toMatchObject({ name: "AbortError" });
  while (waiters.length) waiters.shift()?.();
  await Promise.all([p1, p2]);
});

