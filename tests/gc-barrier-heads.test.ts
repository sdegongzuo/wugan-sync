import { expect, test, vi } from "vitest";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { hasMissingTargets } from "../src/sync/outbox";

test.each([2, 4] as const)(
  "GC barrier bounds HEAD requests at %i",
  async (width) => {
    const remote = new FakeRemoteStore();
    let active = 0;
    let peak = 0;
    const head = vi.spyOn(remote, "head").mockImplementation(async (key) => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return { key, etag: "e", size: 1, modifiedAtMs: 1 };
    });
    const ids = new Set(Array.from({ length: 9 }, (_, i) => `${i}`));
    expect(await hasMissingTargets({ remote, chunkWidth: width }, ids)).toBe(
      false
    );
    expect(head).toHaveBeenCalledTimes(9);
    expect(peak).toBe(width);
    expect(active).toBe(0);
  }
);

test.each(["error", "abort", "missing"] as const)(
  "GC barrier drains requests on %s",
  async (mode) => {
    const remote = new FakeRemoteStore();
    const controller = new AbortController();
    let active = 0;
    const head = vi.spyOn(remote, "head").mockImplementation(async (key) => {
      active++;
      try {
        if (key.endsWith("/0")) {
          if (mode === "error") throw new Error("head failed");
          if (mode === "abort") controller.abort();
          if (mode === "missing") return null;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { key, etag: "e", size: 1, modifiedAtMs: 1 };
      } finally {
        active--;
      }
    });
    const result = hasMissingTargets(
      { remote, chunkWidth: 2 },
      new Set(["0", "1", "2"]),
      controller.signal
    );
    if (mode === "missing") expect(await result).toBe(true);
    else await expect(result).rejects.toThrow();
    expect(active).toBe(0);
    expect(head).toHaveBeenCalledTimes(2);
  }
);
