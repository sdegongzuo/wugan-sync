export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "number") {
    if (typeof value !== "number" || !Number.isSafeInteger(value))
      throw new Error("canonicalJson 仅接受安全整数");
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (t === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (t === "object" && value !== null) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null)
      throw new Error("canonicalJson 不接受非普通对象");
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const key of keys) {
      if (obj[key] === undefined)
        throw new Error(`canonicalJson 字段 ${key} 不得为 undefined`);
      parts.push(`${JSON.stringify(key)}:${canonicalJson(obj[key])}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new Error(`canonicalJson 不支持的类型: ${t}`);
}
