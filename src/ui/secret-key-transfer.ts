import {
  type App,
  type ButtonComponent,
  Modal,
  Notice,
  Setting,
} from "obsidian";
import { random, utf8 } from "../crypto/bytes";
import { pbkdf2Sha256AesKey } from "../crypto/pbkdf2";
import { parseSecretKey } from "../crypto/secret-key";
import type { RemoteStore } from "../remote/store";
import { readEffectiveV2 } from "../sync/vault-v2";
import { copyToClipboard } from "./export-actions";
import { message } from "./messages";
import { encodeQrMatrix, renderQrSvg } from "./qr-pairing";

export const SK_QR_PREFIX = "wugan-sk:v1:";
const SK_SALT_LEN = 16;
const SK_IV_LEN = 12;
const SK_TAG_LEN = 16;
const SK_KDF_ITERATIONS = 600_000;

export type SecretKeyTransferPayload = {
  v: 1;
  vaultId: string;
  genesisSha256: string;
  secretKey: string;
  epoch?: number;
  epochId?: string;
};

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9\-_]+$/.test(text)) {
    throw new Error("Secret Key 传输码格式不正确或已损坏");
  }
  const padded = text.replace(/-/g, "+").replace(/_/g, "/");
  const rem = padded.length % 4;
  if (rem === 1) throw new Error("Secret Key 传输码格式不正确或已损坏");
  const withPad = rem === 0 ? padded : padded + "=".repeat(4 - rem);
  const bin = atob(withPad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function parseSecretKeyFromRecoveryInput(
  raw: string
): Promise<string> {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("恢复卡内容为空");
  let candidate = "";
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof obj.secretKey === "string") candidate = obj.secretKey.trim();
      else if (typeof obj.secretKeyEncoded === "string")
        candidate = obj.secretKeyEncoded.trim();
    } catch {
      throw new Error("无法解析恢复卡 JSON 内容");
    }
  }
  if (!candidate) {
    const lineMatch =
      /(?:^|\n)\s*Secret\s*Key\s*[:：]\s*(WGN1-[A-Za-z0-9-]+)/i.exec(trimmed);
    if (lineMatch?.[1]) candidate = lineMatch[1].trim();
  }
  if (!candidate) {
    const tokenMatch = /\b(WGN1-[A-Za-z0-9-]+)\b/i.exec(trimmed);
    if (tokenMatch?.[1]) candidate = tokenMatch[1].trim();
  }
  if (!candidate) {
    throw new Error("未在内容中识别到有效的 Secret Key（WGN1-…）");
  }
  const parsed = await parseSecretKey(candidate);
  return parsed.encoded;
}

export async function encodeSecretKeyQrPayload(
  payload: SecretKeyTransferPayload,
  password: string
): Promise<string> {
  if (!password) throw new Error("请输入传输加密口令");
  await parseSecretKey(payload.secretKey);
  const salt = random(SK_SALT_LEN);
  const iv = random(SK_IV_LEN);
  const key = await pbkdf2Sha256AesKey(password, salt, SK_KDF_ITERATIONS);
  const plain = utf8(JSON.stringify(payload));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      plain as BufferSource
    )
  );
  const packed = new Uint8Array(salt.length + iv.length + ct.length);
  packed.set(salt, 0);
  packed.set(iv, salt.length);
  packed.set(ct, salt.length + iv.length);
  return `${SK_QR_PREFIX}${toBase64Url(packed)}`;
}

export async function decodeSecretKeyQrPayload(
  rawText: string,
  password: string
): Promise<SecretKeyTransferPayload> {
  const text = rawText.trim();
  if (!text.startsWith(SK_QR_PREFIX)) {
    throw new Error("未识别到有效的 Secret Key 加密传输码（wugan-sk:v1:…）");
  }
  if (!password) throw new Error("请输入传输解密口令");
  const packed = fromBase64Url(text.slice(SK_QR_PREFIX.length));
  if (packed.length < SK_SALT_LEN + SK_IV_LEN + SK_TAG_LEN) {
    throw new Error("Secret Key 传输码格式不正确或已损坏");
  }
  const salt = packed.slice(0, SK_SALT_LEN);
  const iv = packed.slice(SK_SALT_LEN, SK_SALT_LEN + SK_IV_LEN);
  const ct = packed.slice(SK_SALT_LEN + SK_IV_LEN);
  const key = await pbkdf2Sha256AesKey(password, salt, SK_KDF_ITERATIONS);
  let plainBuf: ArrayBuffer;
  try {
    plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource },
      key,
      ct as BufferSource
    );
  } catch {
    throw new Error("解密失败：口令不正确或二维码内容已损坏");
  }
  const parsed = JSON.parse(
    new TextDecoder().decode(plainBuf)
  ) as Partial<SecretKeyTransferPayload>;
  if (
    parsed.v !== 1 ||
    typeof parsed.vaultId !== "string" ||
    typeof parsed.genesisSha256 !== "string" ||
    typeof parsed.secretKey !== "string"
  ) {
    throw new Error("Secret Key 传输载荷字段不完整");
  }
  const verified = await parseSecretKey(parsed.secretKey);
  return {
    v: 1,
    vaultId: parsed.vaultId,
    genesisSha256: parsed.genesisSha256,
    secretKey: verified.encoded,
    ...(typeof parsed.epoch === "number" ? { epoch: parsed.epoch } : {}),
    ...(typeof parsed.epochId === "string" ? { epochId: parsed.epochId } : {}),
  };
}

export async function importSecretKeyFromEncryptedPayload(args: {
  remote: RemoteStore;
  rawText: string;
  password: string;
  signal?: AbortSignal;
}): Promise<SecretKeyTransferPayload> {
  const decoded = await decodeSecretKeyQrPayload(args.rawText, args.password);
  const st = await readEffectiveV2(args.remote, args.signal);
  if (!st) {
    throw new Error("未在目标远端检测到 2SKD（v2）仓库，已拒绝导入 Secret Key");
  }
  if (st.vaultId !== decoded.vaultId) {
    throw new Error(
      "传输载荷的仓库标识（vaultId）与当前目标仓库不一致，已拒绝导入"
    );
  }
  if (st.genesisSha256 !== decoded.genesisSha256) {
    throw new Error(
      "传输载荷的创世指纹（genesisSha256）与当前目标仓库不一致，已拒绝导入"
    );
  }
  const remoteEpoch = st.epoch ?? 1;
  const payloadEpoch = decoded.epoch ?? 1;
  if (
    payloadEpoch !== remoteEpoch ||
    (decoded.epochId ?? undefined) !== (st.epochId ?? undefined)
  ) {
    throw new Error(
      `传输载荷纪元（E${payloadEpoch}）与目标远端当前纪元（E${remoteEpoch}）不一致，已拒绝导入`
    );
  }
  return decoded;
}

export class SecretKeyExportModal extends Modal {
  private payload: SecretKeyTransferPayload | null;
  private qrPassword = "";
  private currentQrPayload = "";
  private busy = false;
  private generation = 0;
  private onCloseCleanup?: () => void;

  constructor(
    app: App,
    payload: SecretKeyTransferPayload,
    onCloseCleanup?: () => void
  ) {
    super(app);
    this.payload = payload;
    this.onCloseCleanup = onCloseCleanup;
  }

  onOpen() {
    const info = this.payload;
    if (!info) return;
    const generation = ++this.generation;
    this.setTitle("查看 / 扫码传输本机 Secret Key");
    this.contentEl.createEl("p", {
      cls: "wugan-qr-warning",
      text: "说明：本机仅保存当前纪元 Secret Key，不含 Recovery Key（不会伪造完整恢复卡）。Secret Key 是高权限解密材料，请勿截图发至公共渠道。",
    });
    this.contentEl.createEl("pre", {
      text: info.secretKey,
      cls: "wugan-card-pre",
    });

    new Setting(this.contentEl).addButton((b) =>
      b.setButtonText("复制 Secret Key").onClick(() => {
        void copyToClipboard(info.secretKey).then(
          (ok) =>
            new Notice(
              ok
                ? "已复制 Secret Key（注意：锁定同步无法自动清空系统剪贴板）"
                : "复制失败，请手动抄写"
            )
        );
      })
    );

    const techDetails = this.contentEl.createEl("details", {
      cls: "wugan-tech-details",
    });
    techDetails.createEl("summary", { text: "仓库指纹详情" });
    techDetails.createEl("pre", {
      text: `epoch: ${info.epoch ?? 1}${info.epochId ? ` (${info.epochId})` : ""}\nvaultId: ${info.vaultId}\ngenesisSha256: ${info.genesisSha256}`,
      cls: "wugan-log-detail",
    });

    const qrWrap = this.contentEl.createDiv({
      cls: "wugan-qr-container is-hidden",
    });
    const qrMeta = this.contentEl.createEl("p", {
      cls: "wugan-qr-meta is-hidden",
    });
    let copyQrBtn: ButtonComponent | undefined;

    new Setting(this.contentEl)
      .setName("加密传输二维码口令")
      .setDesc(
        "可设置临时口令（或复用同步口令），使用 PBKDF2-SHA256 + AES-GCM 加密生成二维码。"
      )
      .addText((t) => {
        t.inputEl.type = "password";
        t.inputEl.placeholder = "请输入加密口令";
        t.onChange((v) => {
          this.qrPassword = v;
        });
      })
      .addButton((b) =>
        b
          .setButtonText("生成二维码")
          .setCta()
          .onClick(() => {
            if (this.busy || !this.payload) return;
            if (!this.qrPassword) {
              new Notice("请输入加密口令");
              return;
            }
            this.busy = true;
            b.setDisabled(true);
            b.setButtonText("生成中…");
            qrWrap.empty();
            qrWrap.classList.add("is-hidden");
            void encodeSecretKeyQrPayload(this.payload, this.qrPassword)
              .then((encoded) => {
                if (generation !== this.generation) return;
                this.currentQrPayload = encoded;
                const matrix = encodeQrMatrix(encoded);
                renderQrSvg(qrWrap, matrix);
                qrWrap.classList.remove("is-hidden");
                qrMeta.setText(
                  `已生成加密二维码（QR 版本 ${matrix.version}，${encoded.length} 字符）。`
                );
                qrMeta.classList.remove("is-hidden");
                copyQrBtn?.setDisabled(false);
              })
              .catch((err: unknown) => {
                if (generation !== this.generation) return;
                new Notice(message(err));
              })
              .finally(() => {
                if (generation !== this.generation) return;
                this.busy = false;
                b.setDisabled(false);
                b.setButtonText("生成二维码");
              });
          })
      );

    new Setting(this.contentEl).addButton((b) => {
      copyQrBtn = b;
      b.setButtonText("复制加密传输文本")
        .setDisabled(true)
        .onClick(() => {
          if (!this.currentQrPayload) return;
          void copyToClipboard(this.currentQrPayload).then(
            (ok) => new Notice(ok ? "已复制加密传输文本" : "复制失败")
          );
        });
    });
  }

  onClose() {
    this.generation++;
    this.payload = null;
    this.qrPassword = "";
    this.currentQrPayload = "";
    this.contentEl.empty();
    const cleanup = this.onCloseCleanup;
    this.onCloseCleanup = undefined;
    cleanup?.();
  }
}
