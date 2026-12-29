declare module "node:vm" {
  export function runInNewContext(
    code: string,
    contextObject?: Record<string, unknown>,
    options?: { filename?: string }
  ): unknown;
}
