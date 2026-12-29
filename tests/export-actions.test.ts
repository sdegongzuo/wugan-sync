import { afterEach, expect, test, vi } from "vitest";
import { copyToClipboard, exportTextFile } from "../src/ui/export-actions";

afterEach(() => {
  vi.unstubAllGlobals();
});

test("copyToClipboard handles missing navigator.clipboard without throwing", async () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("document", undefined);
  await expect(copyToClipboard("text")).resolves.toBe(false);
});

test("copyToClipboard falls back when clipboard write rejects", async () => {
  vi.stubGlobal("navigator", {
    clipboard: { writeText: () => Promise.reject(new Error("denied")) },
  });
  vi.stubGlobal("document", undefined);
  await expect(copyToClipboard("text")).resolves.toBe(false);
});

test("copyToClipboard uses clipboard API when available", async () => {
  let copied = "";
  vi.stubGlobal("navigator", {
    clipboard: {
      writeText: async (value: string) => {
        copied = value;
      },
    },
  });
  await expect(copyToClipboard("hello")).resolves.toBe(true);
  expect(copied).toBe("hello");
});

test("mobile export falls back to clipboard when sharing is unavailable", async () => {
  let copied = "";
  vi.stubGlobal("navigator", {
    clipboard: {
      writeText: async (value: string) => {
        copied = value;
      },
    },
  });
  await expect(exportTextFile("{}", "config.json", true)).resolves.toBe(
    "copied"
  );
  expect(copied).toBe("{}");
});

test("mobile export reports manual fallback when sharing and copy fail", async () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("document", undefined);
  await expect(exportTextFile("{}", "config.json", true)).resolves.toBe(
    "manual"
  );
});

test("mobile export uses share sheet when files can be shared", async () => {
  let shared: unknown;
  vi.stubGlobal("navigator", {
    canShare: () => true,
    share: async (data: unknown) => {
      shared = data;
    },
  });
  await expect(exportTextFile("{}", "config.json", true)).resolves.toBe(
    "shared"
  );
  expect(shared).toBeTruthy();
});

test("desktop export reports copied when browser download fails", async () => {
  let copied = "";
  vi.stubGlobal("navigator", {
    clipboard: {
      writeText: async (value: string) => {
        copied = value;
      },
    },
  });
  vi.stubGlobal("document", undefined);
  await expect(exportTextFile("{}", "config.json", false)).resolves.toBe(
    "copied"
  );
  expect(copied).toBe("{}");
});
