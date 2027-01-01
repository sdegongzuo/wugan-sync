import type { App } from "obsidian";
import { expect, test, vi } from "vitest";
import type { ConflictEntry } from "../src/core/schema";
import { canConcatConflict, type LoadedConflict } from "../src/sync/conflicts";

type FakeNode = {
  tag: string;
  text: string;
  cls: Set<string>;
  children: FakeNode[];
  value: string;
  disabled: boolean;
  onclick?: () => void;
  createEl: (tag: string, opts?: { text?: string; cls?: string }) => FakeNode;
  createDiv: (opts?: { text?: string; cls?: string }) => FakeNode;
  createSpan: (opts?: { text?: string; cls?: string }) => FakeNode;
  addClass: (c: string) => void;
  toggleClass: (c: string, on: boolean) => void;
  setText: (t: string) => void;
  empty: () => void;
};

function makeNode(
  tag: string,
  opts?: { text?: string; cls?: string }
): FakeNode {
  const node: FakeNode = {
    tag,
    text: opts?.text ?? "",
    cls: new Set((opts?.cls ?? "").split(/\s+/).filter(Boolean)),
    children: [],
    value: "",
    disabled: false,
    createEl(childTag, childOpts) {
      const child = makeNode(childTag, childOpts);
      node.children.push(child);
      return child;
    },
    createDiv(childOpts) {
      return node.createEl("div", childOpts);
    },
    createSpan(childOpts) {
      return node.createEl("span", childOpts);
    },
    addClass(c) {
      for (const part of c.split(/\s+/).filter(Boolean)) node.cls.add(part);
    },
    toggleClass(c, on) {
      if (on) node.addClass(c);
      else node.cls.delete(c);
    },
    setText(t) {
      node.text = t;
    },
    empty() {
      node.children.length = 0;
      node.text = "";
    },
  };
  return node;
}

function collectNodes(root: FakeNode): FakeNode[] {
  const out = [root];
  for (const child of root.children) out.push(...collectNodes(child));
  return out;
}

vi.mock("obsidian", () => ({
  Modal: class {
    modalEl = makeNode("div");
    contentEl = makeNode("div");
    title = "";
    setTitle(t: string) {
      this.title = t;
    }
    close() {}
  },
  Notice: class {},
}));

import { ConflictModal } from "../src/ui/conflict-modal";

function makeEntry(path: string): ConflictEntry {
  return {
    id: `c-${path}`,
    path,
    kind: "edit",
    mode: "local-held",
    current: {
      deviceId: "dev-a",
      seq: 1,
      createdAtMs: 1_700_000_000_000,
      plainSize: 12,
      plainSha256: "a".repeat(64),
      blob: {
        kind: "single",
        blobId: "b".repeat(64),
        plainSize: 12,
        plainSha256: "a".repeat(64),
        cipherSize: 40,
      },
    },
    other: {
      deviceId: "dev-b",
      seq: 2,
      createdAtMs: 1_700_000_001_000,
      plainSize: 12,
      plainSha256: "c".repeat(64),
      blob: {
        kind: "single",
        blobId: "d".repeat(64),
        plainSize: 12,
        plainSha256: "c".repeat(64),
        cipherSize: 40,
      },
    },
    detectedAtMs: 1_700_000_002_000,
  };
}

async function mountAndCollect(path: string) {
  const entry = makeEntry(path);
  const currentText = '{"a":1}';
  const otherText = '{"b":2}';
  const loaded: LoadedConflict = {
    entry,
    isText: true,
    canConcat: canConcatConflict({ entry, isText: true }),
    currentBytes: new TextEncoder().encode(currentText),
    otherBytes: new TextEncoder().encode(otherText),
    currentText,
    otherText,
  };
  const modal = new ConflictModal({} as App, entry, "dev-a", {
    load: async () => loaded,
    resolve: async () => {},
    openFile: () => {},
  });
  modal.onOpen();
  // Flush loadInto microtask
  await Promise.resolve();
  await Promise.resolve();
  const root = (modal as unknown as { contentEl: FakeNode }).contentEl;
  const all = collectNodes(root);
  const buttons = all.filter((n) => n.tag === "button").map((n) => n.text);
  const texts = all.map((n) => n.text);
  return { buttons, texts };
}

test.each(["config.json", "board.canvas", "meta.yaml"])(
  "ConflictModal hides concat buttons and shows structured hint for %s",
  async (path) => {
    const { buttons, texts } = await mountAndCollect(path);
    expect(buttons).not.toContain("上下拼接两版");
    expect(buttons).not.toContain("填入两版拼接");
    expect(buttons).toContain("保留当前版");
    expect(buttons).toContain("采用另一版");
    expect(
      texts.some((t) => t.includes("结构化格式，不支持上下拼接两版"))
    ).toBe(true);
  }
);

test.each(["note.md", "plain.txt"])(
  "ConflictModal keeps concat buttons for %s",
  async (path) => {
    const { buttons, texts } = await mountAndCollect(path);
    expect(buttons).toContain("上下拼接两版");
    expect(buttons).toContain("填入两版拼接");
    expect(
      texts.some((t) => t.includes("结构化格式，不支持上下拼接两版"))
    ).toBe(false);
  }
);
