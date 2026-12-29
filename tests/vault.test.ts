import type { App, Plugin } from "obsidian";
import { expect, test, vi } from "vitest";
import type { Op } from "../src/core/schema";
import { decode, sha256, utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import { StateStore } from "../src/local/state-store";
import { EditorGuard, VaultAdapter } from "../src/local/vault-adapter";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { type Disk, SyncEngine } from "../src/sync/engine";

test("composition and typing block remote changes", () => {
  vi.useFakeTimers();
  try {
    const g = new EditorGuard();
    g.composition(true);
    vi.advanceTimersByTime(5000);
    expect(() => g.check(false)).toThrow();
    g.composition(false);
    vi.advanceTimersByTime(799);
    expect(() => g.check(true)).toThrow();
    vi.advanceTimersByTime(1);
    g.check(true);
  } finally {
    vi.useRealTimers();
  }
});
test("vault.process refuses intervening edits", async () => {
  const file = { path: "n.md", stat: { mtime: 1 } };
  let text = "old";
  const app = {
    workspace: { getActiveFile: () => file },
    vault: {
      configDir: ".obsidian",
      getAbstractFileByPath: () => file,
      readBinary: async () => utf8(text).buffer,
      process: async (_: unknown, fn: (s: string) => string) => {
        text = "typed";
        text = fn(text);
      },
    },
  } as unknown as App;
  const d = new VaultAdapter(app);
  expect(d.ignored(".obsidian/config")).toBe(true);
  const blob = {
    kind: "single" as const,
    blobId: "0".repeat(64),
    plainSha256: "0".repeat(64),
    plainSize: 3,
    cipherSize: 37,
  };
  await expect(
    d.apply(
      { kind: "put", blob, path: "n.md", mtimeMs: 2 },
      utf8("new"),
      await sha256(utf8("old"))
    )
  ).rejects.toThrow("changed");
  expect(text).toBe("typed");
});
test("editor guard normalizes active path and ignores non-editor input", async () => {
  vi.useFakeTimers();
  try {
    const active = { path: "e\u0301.md" };
    const file = { path: "é.md", stat: { mtime: 1 } };
    const app = {
      workspace: { getActiveFile: () => active },
      vault: {
        configDir: ".obsidian",
        getAbstractFileByPath: () => file,
        readBinary: async () => utf8("old").buffer,
        on: () => ({}),
      },
    } as unknown as App;
    const d = new VaultAdapter(app);
    const handlers = new Map<string, (e: Event) => void>();
    const plugin = {
      registerDomEvent: (_: unknown, event: string, fn: (e: Event) => void) =>
        handlers.set(event, fn),
      registerEvent: () => {},
    } as unknown as Plugin;
    vi.stubGlobal("document", {});
    d.watch(plugin, () => {});
    const input = handlers.get("input");
    const beforeinput = handlers.get("beforeinput");
    const start = handlers.get("compositionstart");
    const end = handlers.get("compositionend");
    expect(handlers.has("keydown")).toBe(false);
    if (!input || !beforeinput || !start || !end)
      throw new Error("Missing handlers");
    const target = (editor: boolean) =>
      ({
        target: {
          closest: (s: string) => (editor && s === ".cm-editor" ? {} : null),
        },
      }) as unknown as Event;
    vi.setSystemTime(10_000);
    input(target(false));
    vi.setSystemTime(20_000);
    expect(() => d.guard.check(true)).not.toThrow();
    input(target(true));
    expect(() => d.guard.check(true)).toThrow("Editor busy");
    vi.setSystemTime(25_000);
    expect(() => d.guard.check(true)).not.toThrow();
    start(target(false));
    expect(() => d.guard.check(false)).not.toThrow();
    start(target(true));
    expect(() => d.guard.check(false)).toThrow("Editor busy");
    end(target(true));
    expect(() => d.guard.check(false)).not.toThrow();
    d.guard.input();
    const blob = {
      kind: "single" as const,
      blobId: "0".repeat(64),
      plainSha256: "0".repeat(64),
      plainSize: 3,
      cipherSize: 37,
    };
    await expect(
      d.apply({ kind: "put", blob, path: "é.md", mtimeMs: 2 }, utf8("new"))
    ).rejects.toThrow("Editor busy");
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
test("three independent edits converge without dropping characters", async () => {
  const remote = new FakeRemoteStore();
  const { keys, meta } = await createVault("pw");
  const session = { keys, vaultId: meta.vaultId };
  async function device(id: string) {
    const notes = new Map<string, string>();
    const disk: Disk = {
      async read(p) {
        const text = notes.get(p);
        return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
      },
      async apply(op: Op, data) {
        if (op.kind === "put" && data) notes.set(op.path, decode(data));
        else if (op.kind === "delete") notes.delete(op.path);
      },
    };
    const state = await StateStore.open(id);
    const e = await SyncEngine.open(remote, state, session, disk);
    return {
      notes,
      e,
      state,
      async edit(text: string) {
        notes.set("x.md", text);
        await e.push("x.md", utf8(text), 2);
      },
    };
  }
  const a = await device("one"),
    b = await device("two"),
    c = await device("three");
  await a.edit("甲。一。乙。二。丙。");
  await b.e.pull();
  await c.e.pull();
  await a.edit("甲改。一。乙。二。丙。");
  await b.edit("甲。一。乙改。二。丙。");
  await c.edit("甲。一。乙。二。丙改。");
  for (const d of [a, b, c]) {
    await d.e.pull();
    expect(d.notes.get("x.md")).toBe("甲改。一。乙改。二。丙改。");
    expect(d.notes.size).toBe(1);
    d.state.close();
  }
});
