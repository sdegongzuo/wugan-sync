import jsQR from "jsqr";
import { encode as encodeQr, type QrCodeGenerateResult } from "uqr";
import {
  type ConfigBundle,
  decryptConfig,
  ENCRYPTED_CONFIG_FORMAT,
  encryptConfig,
  importConfig,
  isEncryptedConfig,
} from "./config-transfer";

export const QR_PAIR_PREFIX = "wugan-pair:v1:";
export const QR_MAX_BYTES = 2200;
const SALT_LEN = 16;
const IV_LEN = 12;
const TAG_LEN = 16;
const KDF_ITERATIONS = 600_000;

function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += String.fromCharCode(b);
  return btoa(out);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9\-_]+$/.test(text)) {
    throw new Error("配对码格式不正确或已损坏");
  }
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  const rem = padded.length % 4;
  if (rem === 1) throw new Error("配对码格式不正确或已损坏");
  const withPad = rem === 0 ? padded : padded + "=".repeat(4 - rem);
  try {
    return fromBase64(withPad);
  } catch {
    throw new Error("配对码格式不正确或已损坏");
  }
}

export function extractPairingText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.toLowerCase().startsWith("obsidian://")) {
    try {
      const url = new URL(trimmed);
      const param = url.searchParams.get("pair");
      if (param) return param.trim();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

export function isPairingPayload(raw: string): boolean {
  const text = extractPairingText(raw);
  return text.startsWith(QR_PAIR_PREFIX) || isEncryptedConfig(text);
}

export async function encodePairingPayload(
  plainConfigJson: string,
  password: string
): Promise<string> {
  if (!password) throw new Error("请输入配对口令");
  importConfig(plainConfigJson);
  const compactPlain = JSON.stringify(JSON.parse(plainConfigJson));
  const encryptedJson = await encryptConfig(compactPlain, password);
  const parsed = JSON.parse(encryptedJson) as {
    salt: string;
    iv: string;
    ciphertext: string;
  };
  const salt = fromBase64(parsed.salt);
  const iv = fromBase64(parsed.iv);
  const ciphertext = fromBase64(parsed.ciphertext);
  if (salt.length !== SALT_LEN || iv.length !== IV_LEN) {
    throw new Error("生成加密配对数据失败");
  }
  const packed = new Uint8Array(salt.length + iv.length + ciphertext.length);
  packed.set(salt, 0);
  packed.set(iv, salt.length);
  packed.set(ciphertext, salt.length + iv.length);
  const payload = `${QR_PAIR_PREFIX}${toBase64Url(packed)}`;
  if (payload.length > QR_MAX_BYTES) {
    throw new Error(
      `配对数据超出二维码容量（当前 ${payload.length} 字节，上限 ${QR_MAX_BYTES} 字节），请精简同步范围规则或改用「导出配置」JSON 文件`
    );
  }
  return payload;
}

export async function decodePairingPayload(
  rawText: string,
  password: string
): Promise<ConfigBundle> {
  const text = extractPairingText(rawText);
  if (!text) throw new Error("请先扫码、选择二维码图片或粘贴配对文本");
  if (text.startsWith(QR_PAIR_PREFIX)) {
    if (!password) throw new Error("请输入配对口令");
    const packed = fromBase64Url(text.slice(QR_PAIR_PREFIX.length));
    if (packed.length < SALT_LEN + IV_LEN + TAG_LEN) {
      throw new Error("配对码格式不正确或已损坏");
    }
    const salt = packed.slice(0, SALT_LEN);
    const iv = packed.slice(SALT_LEN, SALT_LEN + IV_LEN);
    const ciphertext = packed.slice(SALT_LEN + IV_LEN);
    const reconstructed = JSON.stringify({
      format: ENCRYPTED_CONFIG_FORMAT,
      version: 1,
      kdf: "PBKDF2-SHA256",
      iterations: KDF_ITERATIONS,
      salt: toBase64(salt),
      iv: toBase64(iv),
      ciphertext: toBase64(ciphertext),
    });
    return decryptConfig(reconstructed, password);
  }
  if (isEncryptedConfig(text)) {
    if (!password) throw new Error("请输入配对口令");
    return decryptConfig(text, password);
  }
  throw new Error("未识别到有效的加密配对码，请扫描由无感同步生成的配对二维码");
}

export function encodeQrMatrix(payload: string): QrCodeGenerateResult {
  if (!payload) throw new Error("二维码内容不能为空");
  if (payload.length > QR_MAX_BYTES) {
    throw new Error(
      `配对数据超出二维码容量（当前 ${payload.length} 字节，上限 ${QR_MAX_BYTES} 字节）`
    );
  }
  return encodeQr(payload, {
    ecc: payload.length <= 1200 ? "M" : "L",
    border: 4,
  });
}

export function qrMatrixPath(matrix: QrCodeGenerateResult): string {
  const parts: string[] = [];
  for (let y = 0; y < matrix.size; y++) {
    const row = matrix.data[y];
    if (!row) continue;
    for (let x = 0; x < matrix.size; x++) {
      if (row[x]) parts.push(`M${x},${y}h1v1h-1z`);
    }
  }
  return parts.join("");
}

export function renderQrSvg(
  container: HTMLElement,
  matrix: QrCodeGenerateResult
): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = container.ownerDocument.createElementNS(ns, "svg");
  svg.setAttribute("xmlns", ns);
  svg.setAttribute("viewBox", `0 0 ${matrix.size} ${matrix.size}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "加密配对二维码");
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.classList.add("wugan-qr-svg");

  const bg = container.ownerDocument.createElementNS(ns, "rect");
  bg.setAttribute("width", String(matrix.size));
  bg.setAttribute("height", String(matrix.size));
  bg.setAttribute("fill", "#ffffff");
  svg.appendChild(bg);

  const path = container.ownerDocument.createElementNS(ns, "path");
  path.setAttribute("d", qrMatrixPath(matrix));
  path.setAttribute("fill", "#000000");
  svg.appendChild(path);

  container.appendChild(svg);
  return svg;
}

export function decodeQrImageData(imageData: {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}): string | null {
  const result = jsQR(imageData.data, imageData.width, imageData.height, {
    inversionAttempts: "attemptBoth",
  });
  return result?.data ?? null;
}

export function renderQrImageData(
  matrix: QrCodeGenerateResult,
  scale = 4
): { data: Uint8ClampedArray; width: number; height: number } {
  const s = Math.max(1, Math.floor(scale));
  const width = matrix.size * s;
  const height = matrix.size * s;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < matrix.size; y++) {
    const row = matrix.data[y];
    for (let x = 0; x < matrix.size; x++) {
      const value = row?.[x] ? 0 : 255;
      for (let dy = 0; dy < s; dy++) {
        for (let dx = 0; dx < s; dx++) {
          const idx = ((y * s + dy) * width + (x * s + dx)) * 4;
          data[idx] = value;
          data[idx + 1] = value;
          data[idx + 2] = value;
          data[idx + 3] = 255;
        }
      }
    }
  }
  return { data, width, height };
}
