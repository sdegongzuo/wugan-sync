import {
  type App,
  type ButtonComponent,
  Modal,
  Notice,
  Setting,
} from "obsidian";
import type { ConfigBundle } from "./config-transfer";
import { copyToClipboard } from "./export-actions";
import { message } from "./messages";
import {
  decodePairingPayload,
  decodeQrImageData,
  encodePairingPayload,
  encodeQrMatrix,
  extractPairingText,
  renderQrSvg,
} from "./qr-pairing";

const CAMERA_SCAN_INTERVAL_MS = 160;
const CAMERA_MAX_DIM = 720;
const IMAGE_MAX_DIM = 1600;

export class QrPairExportModal extends Modal {
  private password = "";
  private currentPayload = "";
  private busy = false;
  private generation = 0;
  constructor(
    app: App,
    private plainText: string
  ) {
    super(app);
  }
  onOpen() {
    const generation = ++this.generation;
    this.setTitle("生成配对二维码");
    this.contentEl.createEl("p", {
      text: "桌面端与手机端均可生成配对二维码。在另一台设备的「扫码导入配对」中扫描二维码（或选择二维码截图/粘贴配对文本）即可导入连接与范围配置。",
    });
    this.contentEl.createEl("p", {
      cls: "wugan-qr-warning",
      text: "安全提示：二维码包含加密后的云存储凭据（不包含同步口令、2SKD Secret Key 与本地密钥）。请设置临时配对口令，勿将二维码截图发送至公共渠道或在不信任的屏幕共享中展示。",
    });

    const qrWrap = this.contentEl.createDiv({
      cls: "wugan-qr-container is-hidden",
    });
    const qrMeta = this.contentEl.createEl("p", {
      cls: "wugan-qr-meta is-hidden",
    });
    let copyButton: ButtonComponent | undefined;
    let passwordInput: HTMLInputElement | undefined;

    const resetQr = () => {
      this.currentPayload = "";
      qrWrap.empty();
      qrWrap.classList.add("is-hidden");
      qrMeta.setText("");
      qrMeta.classList.add("is-hidden");
      copyButton?.setDisabled(true);
    };

    new Setting(this.contentEl)
      .setName("临时配对口令")
      .setDesc(
        "使用 PBKDF2-SHA256 + AES-GCM 加密二维码内容。另一台设备扫码后需输入同一口令解密。"
      )
      .addText((t) => {
        passwordInput = t.inputEl;
        t.inputEl.type = "password";
        t.inputEl.placeholder = "请输入临时配对口令";
        t.onChange((v) => {
          this.password = v;
        });
      })
      .addButton((b) =>
        b
          .setButtonText("生成二维码")
          .setCta()
          .onClick(() => {
            if (this.busy) return;
            if (!this.password) {
              new Notice("请输入临时配对口令");
              passwordInput?.focus();
              return;
            }
            const password = this.password;
            this.busy = true;
            b.setDisabled(true);
            b.setButtonText("生成中…");
            resetQr();
            void encodePairingPayload(this.plainText, password)
              .then((payload) => {
                if (generation !== this.generation) return;
                const matrix = encodeQrMatrix(payload);
                this.currentPayload = payload;
                renderQrSvg(qrWrap, matrix);
                qrWrap.classList.remove("is-hidden");
                qrMeta.setText(
                  `已加密生成（QR 版本 ${matrix.version}，${payload.length} 字符）。如仓库启用 2SKD，新设备导入后仍需输入同步口令与 Secret Key。`
                );
                qrMeta.classList.remove("is-hidden");
                copyButton?.setDisabled(false);
                new Notice("配对二维码已生成");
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

    new Setting(this.contentEl)
      .addButton((b) => {
        copyButton = b;
        b.setButtonText("复制配对文本")
          .setDisabled(true)
          .onClick(() => {
            if (!this.currentPayload) return;
            void copyToClipboard(this.currentPayload).then((ok) => {
              if (generation !== this.generation) return;
              new Notice(
                ok ? "已复制加密配对文本到剪贴板" : "复制失败，请重试"
              );
            });
          });
      })
      .addButton((b) =>
        b.setButtonText("关闭").onClick(() => {
          this.close();
        })
      );

    passwordInput?.focus();
  }
  onClose() {
    this.generation++;
    this.busy = false;
    this.password = "";
    this.currentPayload = "";
    this.contentEl.empty();
  }
}

function fitSize(width: number, height: number, maxDim: number) {
  const longest = Math.max(width, height);
  if (longest <= maxDim || longest <= 0) return { width, height };
  const ratio = maxDim / longest;
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
}

async function decodeImageFile(file: File): Promise<string | null> {
  if (typeof createImageBitmap === "function") {
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await createImageBitmap(file);
      const size = fitSize(bitmap.width, bitmap.height, IMAGE_MAX_DIM);
      const canvas = document.createElement("canvas");
      canvas.width = size.width;
      canvas.height = size.height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, size.width, size.height);
      const imgData = ctx.getImageData(0, 0, size.width, size.height);
      return decodeQrImageData(imgData);
    } finally {
      bitmap?.close();
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("无法读取所选图片"));
      el.src = url;
    });
    const size = fitSize(
      img.naturalWidth || img.width,
      img.naturalHeight || img.height,
      IMAGE_MAX_DIM
    );
    const canvas = document.createElement("canvas");
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, size.width, size.height);
    const imgData = ctx.getImageData(0, 0, size.width, size.height);
    return decodeQrImageData(imgData);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export class QrPairImportModal extends Modal {
  private password = "";
  private scannedPayload = "";
  private busy = false;
  private closed = false;
  private generation = 0;
  private stream: MediaStream | null = null;
  private scanTimer: number | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private statusEl: HTMLElement | null = null;
  private pasteArea: HTMLTextAreaElement | null = null;
  private passwordInput: HTMLInputElement | null = null;
  private cameraButton: ButtonComponent | null = null;
  private importButton: ButtonComponent | null = null;
  constructor(
    app: App,
    private submit: (bundle: ConfigBundle) => void
  ) {
    super(app);
  }
  private setStatus(text: string) {
    this.statusEl?.setText(text);
  }
  private stopCamera() {
    if (this.scanTimer !== null) {
      window.clearInterval(this.scanTimer);
      this.scanTimer = null;
    }
    const stream = this.stream;
    this.stream = null;
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {}
      }
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
      this.videoEl.classList.add("is-hidden");
    }
    this.cameraButton?.setButtonText("开启摄像头扫码");
  }
  private handleDetected(text: string) {
    const cleaned = extractPairingText(text);
    this.stopCamera();
    this.scannedPayload = cleaned;
    if (this.pasteArea) this.pasteArea.value = cleaned;
    this.setStatus(
      `已识别配对码（${cleaned.length} 字符），请输入配对口令后点击「解密并导入」。`
    );
    this.passwordInput?.focus();
    new Notice("已识别二维码，请输入配对口令解密");
  }
  private async startCamera() {
    const generation = this.generation;
    if (this.closed) return;
    if (this.stream) {
      this.stopCamera();
      this.setStatus("已停止摄像头预览。");
      return;
    }
    const getUserMedia = navigator?.mediaDevices?.getUserMedia;
    if (typeof getUserMedia !== "function") {
      this.setStatus(
        "当前环境不支持应用内摄像头扫码，请改用「选择二维码图片 / 拍照」或「粘贴配对文本」。"
      );
      return;
    }
    this.setStatus("正在请求摄像头权限…");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
        audio: false,
      });
      if (this.closed || generation !== this.generation) {
        for (const track of stream.getTracks()) {
          try {
            track.stop();
          } catch {}
        }
        return;
      }
      this.stream = stream;
      const video = this.videoEl;
      if (!video) {
        this.stopCamera();
        return;
      }
      video.srcObject = stream;
      video.classList.remove("is-hidden");
      await video.play();
      if (generation !== this.generation || this.stream !== stream) return;
      this.cameraButton?.setButtonText("停止扫码");
      this.setStatus("请将配对二维码对准取景框…");
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) {
        this.stopCamera();
        this.setStatus("无法初始化画面解码器，请改用图片导入或粘贴配对文本。");
        return;
      }
      this.scanTimer = window.setInterval(() => {
        if (
          generation !== this.generation ||
          this.closed ||
          !this.stream ||
          !this.videoEl
        )
          return;
        const vw = this.videoEl.videoWidth;
        const vh = this.videoEl.videoHeight;
        if (!vw || !vh) return;
        const size = fitSize(vw, vh, CAMERA_MAX_DIM);
        canvas.width = size.width;
        canvas.height = size.height;
        ctx.drawImage(this.videoEl, 0, 0, size.width, size.height);
        const imgData = ctx.getImageData(0, 0, size.width, size.height);
        const decoded = decodeQrImageData(imgData);
        if (decoded) this.handleDetected(decoded);
      }, CAMERA_SCAN_INTERVAL_MS);
    } catch {
      if (generation !== this.generation) return;
      this.stopCamera();
      this.setStatus(
        "未能开启摄像头（可能未授权或无可用摄像头），请改用「选择二维码图片 / 拍照」或「粘贴配对文本」。"
      );
    }
  }
  private async handleImageFile(file: File) {
    const generation = this.generation;
    if (this.closed) return;
    this.setStatus("正在解析二维码图片…");
    try {
      const decoded = await decodeImageFile(file);
      if (generation !== this.generation) return;
      if (!decoded) {
        this.setStatus("未在图片中识别到二维码，请确保二维码清晰完整后重试。");
        new Notice("未在图片中识别到二维码");
        return;
      }
      this.handleDetected(decoded);
    } catch (err) {
      if (generation !== this.generation) return;
      const text = message(err);
      this.setStatus(text);
      new Notice(text);
    }
  }
  private async attemptImport() {
    const generation = this.generation;
    if (this.closed) return;
    if (this.busy) return;
    const raw = this.pasteArea?.value.trim() || this.scannedPayload;
    if (!raw) {
      new Notice("请先扫码、选择二维码图片或粘贴配对文本");
      return;
    }
    this.busy = true;
    this.importButton?.setDisabled(true);
    this.importButton?.setButtonText("解密中…");
    try {
      const bundle = await decodePairingPayload(raw, this.password);
      if (generation !== this.generation) return;
      this.stopCamera();
      this.submit(bundle);
      this.close();
    } catch (err) {
      if (generation !== this.generation) return;
      new Notice(message(err));
    } finally {
      if (generation === this.generation) {
        this.busy = false;
        this.importButton?.setDisabled(false);
        this.importButton?.setButtonText("解密并导入");
      }
    }
  }
  onOpen() {
    this.generation++;
    this.closed = false;
    this.setTitle("扫码导入配对");
    this.contentEl.createEl("p", {
      text: "桌面端与手机端均可扫码导入配对。支持摄像头实时扫码、选择二维码图片（或调用系统拍照）以及粘贴配对文本。",
    });

    new Setting(this.contentEl)
      .addButton((b) => {
        this.cameraButton = b;
        b.setButtonText("开启摄像头扫码").onClick(() => {
          void this.startCamera();
        });
      })
      .addButton((b) =>
        b.setButtonText("选择二维码图片 / 拍照").onClick(() => {
          const input = document.createElement("input");
          input.type = "file";
          input.accept = "image/*";
          input.addEventListener("change", () => {
            const file = input.files?.[0];
            if (!file) return;
            void this.handleImageFile(file);
          });
          input.click();
        })
      );

    const video = this.contentEl.createEl("video", {
      cls: "wugan-qr-video is-hidden",
    });
    video.muted = true;
    video.playsInline = true;
    this.videoEl = video;

    this.statusEl = this.contentEl.createEl("p", {
      cls: "wugan-qr-status",
      text: "请选择一种方式读取配对二维码。",
    });

    const pasteDetails = this.contentEl.createEl("details", {
      cls: "wugan-qr-paste",
    });
    pasteDetails.createEl("summary", { text: "或粘贴配对文本" });
    const area = pasteDetails.createEl("textarea", {
      cls: "wugan-config-text",
    });
    area.rows = 4;
    area.placeholder = "在此粘贴 wugan-pair:v1:... 或加密配置 JSON";
    this.pasteArea = area;

    new Setting(this.contentEl)
      .setName("配对口令")
      .setDesc("输入生成二维码时设置的临时配对口令。")
      .addText((t) => {
        this.passwordInput = t.inputEl;
        t.inputEl.type = "password";
        t.inputEl.placeholder = "请输入配对口令";
        t.onChange((v) => {
          this.password = v;
        });
      });

    new Setting(this.contentEl)
      .addButton((b) => {
        this.importButton = b;
        b.setButtonText("解密并导入")
          .setCta()
          .onClick(() => {
            void this.attemptImport();
          });
      })
      .addButton((b) =>
        b.setButtonText("关闭").onClick(() => {
          this.close();
        })
      );
  }
  onClose() {
    this.generation++;
    this.busy = false;
    this.closed = true;
    this.stopCamera();
    this.password = "";
    this.scannedPayload = "";
    this.videoEl = null;
    this.statusEl = null;
    this.pasteArea = null;
    this.passwordInput = null;
    this.cameraButton = null;
    this.importButton = null;
    this.contentEl.empty();
  }
}
