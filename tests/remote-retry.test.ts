import { expect, test } from "vitest";
import { RemoteError, retry } from "../src/remote/store";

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
    true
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
      true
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
      true
    )
  ).rejects.toThrow();
  expect(attempts).toBe(1);
});
