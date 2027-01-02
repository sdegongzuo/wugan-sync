import { normalizeSyncPath } from "../core/path";
import type { Bytes } from "../crypto/bytes";
import type { CaseAliases } from "../local/state-store";
import type { Disk } from "./engine";

export type PhysicalReadResult =
  | { kind: "present"; data: Bytes; mtimeMs: number }
  | { kind: "absent" }
  | { kind: "foreign"; owner: string }
  | { kind: "unknown" };

const foldOf = (p: string) => normalizeSyncPath(p).foldPath;

// 16-13 全局物理路径所有权裁决表：区分别名物理归属（isForeign）与分配避让预留（isReserved），并记录逻辑路径拥有的物理路径。
export class PhysicalOwnershipTable {
  private readonly aliasOwnerByFold = new Map<string, string>();
  private readonly reservedFolds = new Set<string>();
  private readonly physByLogical = new Map<string, string>();

  static build(args: {
    caseAliases: CaseAliases;
    protectedPaths?: Iterable<string>;
  }): PhysicalOwnershipTable {
    const t = new PhysicalOwnershipTable();
    for (const [lp, entry] of Object.entries(args.caseAliases)) {
      const phys = normalizeSyncPath(entry.localPath).path;
      t.aliasOwnerByFold.set(foldOf(phys), lp);
      t.physByLogical.set(lp, phys);
      t.reservedFolds.add(foldOf(phys));
    }
    for (const rawP of args.protectedPaths ?? []) {
      t.reservedFolds.add(foldOf(rawP));
    }
    return t;
  }

  ownerOf(physPath: string): string | undefined {
    return this.aliasOwnerByFold.get(foldOf(physPath));
  }

  isReserved(physPath: string): boolean {
    return this.reservedFolds.has(foldOf(physPath));
  }

  physPathFor(logicalPath: string): string | undefined {
    return this.physByLogical.get(logicalPath);
  }

  isForeign(logicalPath: string, physPath: string): boolean {
    const o = this.aliasOwnerByFold.get(foldOf(physPath));
    return o !== undefined && o !== logicalPath;
  }

  resolvePhysicalForRead(logicalPath: string): string | null {
    const lp = normalizeSyncPath(logicalPath).path;
    const owned = this.physByLogical.get(logicalPath);
    if (owned) return this.isForeign(lp, owned) ? null : owned;
    const fold = foldOf(lp);
    if (this.aliasOwnerByFold.has(fold)) return null;
    if (this.reservedFolds.has(fold)) return null;
    return lp;
  }

  setLogicalPhys(logicalPath: string, physPath: string): void {
    const next = normalizeSyncPath(physPath).path;
    const prev = this.physByLogical.get(logicalPath);
    if (prev && foldOf(prev) !== foldOf(next)) {
      const pf = foldOf(prev);
      if (this.aliasOwnerByFold.get(pf) === logicalPath) {
        this.aliasOwnerByFold.delete(pf);
        this.reservedFolds.delete(pf);
      }
    }
    this.aliasOwnerByFold.set(foldOf(next), logicalPath);
    this.reservedFolds.add(foldOf(next));
    this.physByLogical.set(logicalPath, next);
  }

  clearLogicalPhys(logicalPath: string): void {
    const prev = this.physByLogical.get(logicalPath);
    this.physByLogical.delete(logicalPath);
    if (prev) {
      const pf = foldOf(prev);
      if (this.aliasOwnerByFold.get(pf) === logicalPath) {
        this.aliasOwnerByFold.delete(pf);
        this.reservedFolds.delete(pf);
      }
    }
  }

  async reserveFree(
    logicalPath: string,
    preferred: string,
    nextCandidate: (base: string, attempt: number) => string,
    isFree: (candidate: string) => Promise<boolean>
  ): Promise<string> {
    for (let i = 0; i < 1000; i++) {
      const cand = i === 0 ? preferred : nextCandidate(preferred, i);
      if (this.isReserved(cand)) continue;
      if (!(await isFree(cand))) continue;
      this.aliasOwnerByFold.set(foldOf(cand), logicalPath);
      this.reservedFolds.add(foldOf(cand));
      return cand;
    }
    throw new Error("分配物理路径失败：候选均被占用");
  }

  async readForLogical(
    logicalPath: string,
    baseDisk: Disk,
    ignored?: (path: string) => boolean
  ): Promise<PhysicalReadResult> {
    const lp = normalizeSyncPath(logicalPath).path;
    const phys = this.physByLogical.get(logicalPath) ?? lp;
    const owner = this.aliasOwnerByFold.get(foldOf(phys));
    if (owner !== undefined && owner !== lp) return { kind: "foreign", owner };
    const target = this.resolvePhysicalForRead(logicalPath);
    if (!target || ignored?.(lp) || !baseDisk.read) return { kind: "unknown" };
    const f = await baseDisk.read(target);
    if (!f) return { kind: "absent" };
    return { kind: "present", data: f.data, mtimeMs: f.mtimeMs };
  }
}
