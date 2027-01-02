import type { Op } from "../../src/core/schema";
import { type Bytes, decode, sha256, utf8 } from "../../src/crypto/bytes";
import type { Disk } from "../../src/sync/engine";

export type MemDiskEntry = { data: Bytes; mtimeMs: number };

export function createSimpleMemDisk() {
  const files = new Map<string, MemDiskEntry>();
  return {
    files,
    async read(p: string) {
      return files.get(p) ?? null;
    },
    async size(p: string) {
      return files.get(p)?.data.length ?? null;
    },
    async apply(
      op: {
        kind: string;
        path?: string;
        from?: string;
        to?: string;
        mtimeMs?: number;
      },
      content?: Bytes
    ) {
      if (op.kind === "delete" && op.path) files.delete(op.path);
      else if (op.kind === "rename" && op.from && op.to) {
        const f = files.get(op.from);
        if (f) {
          files.delete(op.from);
          files.set(op.to, f);
        }
      } else if (op.kind === "put" && op.path && content) {
        files.set(op.path, { data: content, mtimeMs: op.mtimeMs ?? 0 });
      }
    },
  };
}

export function createHookedMemDisk(initial?: [string, string][]) {
  const files = new Map<string, MemDiskEntry>();
  if (initial) {
    for (const [p, t] of initial) {
      files.set(p, { data: utf8(t), mtimeMs: 1000 });
    }
  }
  const hooks: { beforeApply?: (op: Op) => Promise<void> } = {};
  return {
    files,
    hooks,
    ignored: (p: string) => p.startsWith(".obsidian/"),
    exceedsLimit: (_s: number, _p?: string) => false,
    size: async (p: string) => files.get(p)?.data.length ?? null,
    list: () =>
      [...files.entries()].map(([path, v]) => ({
        path,
        size: v.data.length,
        mtimeMs: v.mtimeMs,
      })),
    assertOutboundAllowed: () => {},
    async read(p: string) {
      return files.get(p) ?? null;
    },
    async apply(op: Op, content?: Bytes, expected?: string | null) {
      if (expected !== undefined) {
        const cur = files.get(op.kind === "rename" ? op.to : op.path);
        const curSha = cur ? await sha256(cur.data) : null;
        if (curSha !== expected) throw new Error("Local file changed");
      }
      await hooks.beforeApply?.(op);
      if (op.kind === "delete") files.delete(op.path);
      else if (op.kind === "rename") {
        const f = files.get(op.from);
        if (f) {
          files.delete(op.from);
          files.set(op.to, f);
        }
      } else if (content) {
        files.set(op.path, { data: content, mtimeMs: op.mtimeMs });
      }
    },
  };
}

export function createAuditMemDisk(files: Map<string, MemDiskEntry>): Disk & {
  read: NonNullable<Disk["read"]>;
  size: NonNullable<Disk["size"]>;
  list: () => { path: string; size: number; mtimeMs: number }[];
} {
  return {
    list() {
      return [...files.entries()].map(([path, file]) => ({
        path,
        size: file.data.length,
        mtimeMs: file.mtimeMs,
      }));
    },
    async size(path) {
      return files.get(path)?.data.length ?? null;
    },
    async read(path) {
      const f = files.get(path);
      return f ? { data: f.data.slice(), mtimeMs: f.mtimeMs } : null;
    },
    async apply(op, data) {
      if (op.kind === "put") {
        if (!data) throw new Error("missing data");
        files.set(op.path, { data: data.slice(), mtimeMs: op.mtimeMs });
      } else if (op.kind === "delete") {
        files.delete(op.path);
      } else {
        const f = files.get(op.from);
        if (!f) throw new Error("missing rename source");
        files.delete(op.from);
        files.set(op.to, f);
      }
    },
  };
}

export function createTextDisk(files: Map<string, string>) {
  return {
    files,
    async read(path: string) {
      const text = files.get(path);
      return text === undefined ? null : { data: utf8(text), mtimeMs: 1 };
    },
    async apply(op: Op, data?: Bytes) {
      if (op.kind === "put") {
        if (!data) throw new Error("missing content");
        files.set(op.path, decode(data));
      } else if (op.kind === "delete") files.delete(op.path);
      else {
        const text = files.get(op.from);
        if (text === undefined) throw new Error("missing rename source");
        files.delete(op.from);
        files.set(op.to, text);
      }
    },
  };
}
