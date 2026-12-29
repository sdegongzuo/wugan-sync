import { type X2jOptions, XMLParser } from "fast-xml-parser";
import { SyntaxValidator } from "fast-xml-validator";

export type XmlRecord = Record<string, unknown>;
export function isRecord(value: unknown): value is XmlRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function parseXml(text: string, options: X2jOptions): unknown {
  if (/<!DOCTYPE/i.test(text)) throw new Error("Invalid XML response");
  try {
    SyntaxValidator.validate(text);
  } catch {
    throw new Error("Invalid XML response");
  }
  return new XMLParser(options).parse(text) as unknown;
}
export function xmlText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
