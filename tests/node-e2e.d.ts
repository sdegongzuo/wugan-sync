declare const process: {
  execPath: string;
  env: Record<string, string | undefined>;
};

declare module "node:child_process" {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { env?: Record<string, string | undefined> },
    callback: (error: Error | null, stdout: string, stderr: string) => void
  ): void;
}

declare module "node:fs/promises" {
  export interface Dirent {
    name: string;
    isDirectory(): boolean;
  }
  export function access(path: string): Promise<void>;
  export function mkdtemp(prefix: string): Promise<string>;
  export function readdir(
    path: string,
    options: { withFileTypes: true }
  ): Promise<Dirent[]>;
  export function readFile(path: string): Promise<Uint8Array>;
  export function rm(
    path: string,
    options?: { recursive?: boolean; force?: boolean }
  ): Promise<void>;
  export function writeFile(path: string, data: string): Promise<void>;
}

declare module "node:os" {
  export function tmpdir(): string;
}

declare module "node:path" {
  export function join(...paths: string[]): string;
  export function relative(from: string, to: string): string;
  export function resolve(...paths: string[]): string;
}

declare module "node:util" {
  export function promisify<A, B, C, R>(
    fn: (a: A, b: B, c: C, cb: (err: Error | null, res: R) => void) => void
  ): (a: A, b: B, c: C) => Promise<R>;
}
