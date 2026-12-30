import { expect, test } from "vitest";
import { RemoteError, requestRetryPolicy, retry } from "../src/remote/store";

test("only reads and content addressed puts retry timeouts", async () => {
  const hash = "a".repeat(64);
  for (const [method, key, expected] of [
    ["GET", "wugan/vault.json", "read"],
    ["HEAD", "wugan/vault.json", "read"],
    ["PROPFIND", "wugan/", "read"],
    ["PUT", `wugan/blobs/${hash}`, "content"],
    ["PUT", `wugan/snapshots/123-device-${hash}.json.gz.enc`, "content"],
    ["PUT", "wugan/vault.json", "write"],
    ["PUT", "wugan/heads/device.json", "write"],
    ["DELETE", `wugan/blobs/${hash}`, "write"],
    ["POST", "", "write"],
  ] as const) {
    const policy = requestRetryPolicy(method, key);
    expect(policy).toBe(expected);
    let attempts = 0;
    await expect(
      retry(
        async () => {
          attempts++;
          throw new RemoteError(408);
        },
        undefined,
        0,
        policy
      )
    ).rejects.toThrow();
    expect(attempts).toBe(expected === "write" ? 1 : 4);
  }
});

test("read retries transient server and network failures", async () => {
  let attempts = 0;
  const result = await retry(
    async () => {
      attempts++;
      if (attempts === 1) throw new RemoteError(502);
      if (attempts === 2) throw new TypeError("fetch failed");
      return "ok";
    },
    undefined,
    0,
    "read"
  );
  expect(result).toBe("ok");
  expect(attempts).toBe(3);
});

test("writes and unknown errors do not gain retries", async () => {
  let attempts = 0;
  await expect(
    retry(
      async () => {
        attempts++;
        throw new RemoteError(500);
      },
      undefined,
      0
    )
  ).rejects.toThrow();
  expect(attempts).toBe(1);
  await expect(
    retry(
      async () => {
        throw new Error("invalid response");
      },
      undefined,
      0,
      "read"
    )
  ).rejects.toThrow("invalid response");
});

test("read retry respects cancellation", async () => {
  const controller = new AbortController();
  let attempts = 0;
  await expect(
    retry(
      async () => {
        attempts++;
        controller.abort();
        throw new RemoteError(504);
      },
      controller.signal,
      0,
      "read"
    )
  ).rejects.toThrow();
  expect(attempts).toBe(1);
});
