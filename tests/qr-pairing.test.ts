import type { App, Plugin } from "obsidian";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  type ConfigBundle,
  encryptConfig,
  exportConfig,
} from "../src/ui/config-transfer";
import {
  decodePairingPayload,
  decodeQrImageData,
  encodePairingPayload,
  encodeQrMatrix,
  extractPairingText,
  isPairingPayload,
  QR_MAX_BYTES,
  QR_PAIR_PREFIX,
  qrMatrixPath,
  renderQrImageData,
} from "../src/ui/qr-pairing";

const mockEnv = vi.hoisted(() => {
  type FakeButton = {
    text: string;
    disabled: boolean;
    handler?: () => void;
    setButtonText: (t: string) => FakeButton;
    setClass: (c: string) => FakeButton;
    setCta: () => FakeButton;
    setWarning: () => FakeButton;
    setDisabled: (d: boolean) => FakeButton;
    setTooltip: () => FakeButton;
    onClick: (fn: () => void) => FakeButton;
  };
  type FakeNode = {
    tag: string;
    text: string;
    cls: Set<string>;
    children: FakeNode[];
    value: string;
    type: string;
    placeholder: string;
    rows: number;
    muted: boolean;
    playsInline: boolean;
    srcObject: unknown;
    videoWidth: number;
    videoHeight: number;
    classList: {
      add: (...c: string[]) => void;
      remove: (...c: string[]) => void;
      contains: (c: string) => boolean;
    };
    createEl: (
      tag: string,
      opts?: { text?: string; cls?: string; attr?: Record<string, string> }
    ) => FakeNode;
    createDiv: (opts?: { text?: string; cls?: string }) => FakeNode;
    createSpan: (opts?: { text?: string; cls?: string }) => FakeNode;
    setText: (t: string) => void;
    focus: () => void;
    empty: () => void;
    toggle: (on?: boolean) => void;
    toggleClass: (c: string, on: boolean) => void;
    setAttribute: (k: string, v: string) => void;
    play: () => Promise<void>;
    addEventListener: () => void;
  };
  const makeNode = (
    tag: string,
    opts?: { text?: string; cls?: string }
  ): FakeNode => {
    const cls = new Set((opts?.cls ?? "").split(/\s+/).filter(Boolean));
    const node: FakeNode = {
      tag,
      text: opts?.text ?? "",
      cls,
      children: [],
      value: "",
      type: "",
      placeholder: "",
      rows: 0,
      muted: false,
      playsInline: false,
      srcObject: null,
      videoWidth: 0,
      videoHeight: 0,
      classList: {
        add: (...cs) => {
          for (const c of cs) cls.add(c);
        },
        remove: (...cs) => {
          for (const c of cs) cls.delete(c);
        },
        contains: (c) => cls.has(c),
      },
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
      setText(t) {
        node.text = t;
      },
      focus() {},
      empty() {
        node.children.length = 0;
        node.text = "";
      },
      toggle() {},
      toggleClass(c, on) {
        if (on) cls.add(c);
        else cls.delete(c);
      },
      setAttribute() {},
      play: async () => {},
      addEventListener() {},
    };
    return node;
  };
  const recordedButtons: FakeButton[] = [];
  const makeButton = (): FakeButton => {
    const b: FakeButton = {
      text: "",
      disabled: false,
      setButtonText(t) {
        b.text = t;
        return b;
      },
      setClass: () => b,
      setCta: () => b,
      setWarning: () => b,
      setDisabled(d) {
        b.disabled = d;
        return b;
      },
      setTooltip: () => b,
      onClick(fn) {
        b.handler = fn;
        return b;
      },
    };
    recordedButtons.push(b);
    return b;
  };
  class MockSetting {
    settingEl = makeNode("div");
    descEl = makeNode("div");
    nameEl = makeNode("div");
    controlEl = makeNode("div");
    name = "";
    desc = "";
    constructor(container?: FakeNode) {
      container?.children.push(this.settingEl);
    }
    setName(n: string) {
      this.name = n;
      return this;
    }
    setDesc(d: string) {
      this.desc = d;
      return this;
    }
    setHeading() {
      return this;
    }
    setClass() {
      return this;
    }
    addButton(cb: (b: FakeButton) => unknown) {
      const b = makeButton();
      cb(b);
      return this;
    }
    addText(
      cb: (t: {
        inputEl: FakeNode;
        setValue: (v: string) => unknown;
        setPlaceholder: (p: string) => unknown;
        setDisabled: (d: boolean) => unknown;
        onChange: (fn: (v: string) => void) => unknown;
      }) => unknown
    ) {
      const t = {
        inputEl: makeNode("input"),
        setValue: (v: string) => {
          t.inputEl.value = v;
          return t;
        },
        setPlaceholder: (p: string) => {
          t.inputEl.placeholder = p;
          return t;
        },
        setDisabled: () => t,
        onChange: () => t,
      };
      cb(t);
      return this;
    }
    addTextArea(
      cb: (t: {
        inputEl: FakeNode;
        setValue: (v: string) => unknown;
        setPlaceholder: (p: string) => unknown;
        setDisabled: (d: boolean) => unknown;
        onChange: (fn: (v: string) => void) => unknown;
      }) => unknown
    ) {
      return this.addText(cb);
    }
    addToggle(
      cb: (t: {
        setValue: () => unknown;
        setDisabled: () => unknown;
        onChange: () => unknown;
      }) => unknown
    ) {
      const t = {
        setValue: () => t,
        setDisabled: () => t,
        onChange: () => t,
      };
      cb(t);
      return this;
    }
    addDropdown(
      cb: (d: {
        addOption: () => unknown;
        addOptions: () => unknown;
        setValue: () => unknown;
        setDisabled: () => unknown;
        onChange: () => unknown;
      }) => unknown
    ) {
      const d = {
        addOption: () => d,
        addOptions: () => d,
        setValue: () => d,
        setDisabled: () => d,
        onChange: () => d,
      };
      cb(d);
      return this;
    }
  }
  return { recordedButtons, makeNode, MockSetting };
});
const { recordedButtons } = mockEnv;

vi.mock("obsidian", () => ({
  Modal: class {
    modalEl = mockEnv.makeNode("div");
    contentEl = mockEnv.makeNode("div");
    title = "";
    setTitle(t: string) {
      this.title = t;
    }
    close() {
      this.onClose();
    }
    onOpen() {}
    onClose() {}
  },
  Notice: class {},
  Platform: { isMobile: false },
  PluginSettingTab: class {
    containerEl = mockEnv.makeNode("div");
    constructor(
      public app: App,
      public plugin: Plugin
    ) {}
    display() {}
  },
  Setting: mockEnv.MockSetting,
}));

import { QrPairImportModal } from "../src/ui/qr-pairing-modal";
import { type Actions, SettingsTab } from "../src/ui/settings";

const baseSettings = {
  provider: "oss" as const,
  endpoint: "https://oss-cn-hangzhou.aliyuncs.com",
  bucket: "notes-bucket",
  region: "cn-hangzhou",
  root: "vault",
  background: true,
  virtualHost: true,
};
const baseCredentials = {
  accessKeyId: "AKID-secret-id",
  secretAccessKey: "SK-secret-value",
};

afterEach(() => {
  recordedButtons.length = 0;
  vi.unstubAllGlobals();
});

describe("qr-pairing encoding and decoding", () => {
  test("encrypted payload round-trips compactly and hides credentials and local keys", async () => {
    const scope = {
      ignorePrefixes: ["archive"],
      allowPaths: ["archive/keep.md"],
      ignoreSuffixes: [".tmp"],
      maxFileSizeMb: 50,
      mobileMaxTextKb: 256,
      mobileMaxAttachmentMb: 5,
      syncObsidianConfig: false,
      configGroups: { desktop: ["appearance.json" as const], mobile: [] },
    };
    const plain = exportConfig(
      {
        ...baseSettings,
        ...scope,
        pluginIds: { desktop: ["secret-plugin"], mobile: [] },
        deviceId: "local-device-id",
      } as typeof baseSettings,
      baseCredentials
    );
    const fullEncrypted = await encryptConfig(plain, "pair-code-123");
    const payload = await encodePairingPayload(plain, "pair-code-123");

    expect(payload.startsWith(QR_PAIR_PREFIX)).toBe(true);
    expect(payload.length).toBeLessThan(fullEncrypted.length);
    expect(payload.length).toBeLessThanOrEqual(QR_MAX_BYTES);
    expect(payload).not.toContain(baseCredentials.accessKeyId);
    expect(payload).not.toContain(baseCredentials.secretAccessKey);
    expect(payload).not.toContain(baseSettings.bucket);
    expect(payload).not.toContain("local-device-id");
    expect(payload).not.toContain("secret-plugin");
    expect(isPairingPayload(payload)).toBe(true);

    const decoded = await decodePairingPayload(payload, "pair-code-123");
    expect(decoded).toEqual({
      settings: { ...baseSettings, ...scope },
      credentials: baseCredentials,
    });
  });

  test("full QR pixel round-trip including inverted dark-mode image", async () => {
    const plain = exportConfig(baseSettings, baseCredentials);
    const payload = await encodePairingPayload(plain, "matrix-pass");
    const matrix = encodeQrMatrix(payload);

    expect(matrix.size).toBeGreaterThan(21);
    expect(qrMatrixPath(matrix).length).toBeGreaterThan(0);

    // 4-module white quiet zone on all edges
    for (let i = 0; i < matrix.size; i++) {
      expect(matrix.data[0]?.[i]).toBe(false);
      expect(matrix.data[3]?.[i]).toBe(false);
      expect(matrix.data[matrix.size - 1]?.[i]).toBe(false);
      expect(matrix.data[i]?.[0]).toBe(false);
      expect(matrix.data[i]?.[matrix.size - 1]).toBe(false);
    }

    const image = renderQrImageData(matrix, 4);
    expect(decodeQrImageData(image)).toBe(payload);

    // Invert RGB channels to simulate dark-mode screenshot
    const inverted = new Uint8ClampedArray(image.data);
    for (let i = 0; i < inverted.length; i += 4) {
      inverted[i] = 255 - (inverted[i] ?? 0);
      inverted[i + 1] = 255 - (inverted[i + 1] ?? 0);
      inverted[i + 2] = 255 - (inverted[i + 2] ?? 0);
    }
    expect(
      decodeQrImageData({
        data: inverted,
        width: image.width,
        height: image.height,
      })
    ).toBe(payload);

    const bundle = await decodePairingPayload(payload, "matrix-pass");
    expect(bundle).toEqual({
      settings: baseSettings,
      credentials: baseCredentials,
    });
  });

  test("accepts encrypted JSON fallback and obsidian:// pair URI extraction", async () => {
    const plain = exportConfig(baseSettings, baseCredentials);
    const payload = await encodePairingPayload(plain, "uri-pass");
    const uri = `obsidian://wugan-sync?pair=${encodeURIComponent(payload)}`;
    expect(extractPairingText(uri)).toBe(payload);
    expect(isPairingPayload(uri)).toBe(true);
    expect(await decodePairingPayload(uri, "uri-pass")).toEqual({
      settings: baseSettings,
      credentials: baseCredentials,
    });

    const encryptedJson = await encryptConfig(plain, "json-pass");
    expect(isPairingPayload(encryptedJson)).toBe(true);
    expect(await decodePairingPayload(encryptedJson, "json-pass")).toEqual({
      settings: baseSettings,
      credentials: baseCredentials,
    });
  });

  test("rejects empty password, wrong password, tampering, plaintext, and oversized payloads", async () => {
    const plain = exportConfig(baseSettings, baseCredentials);
    await expect(encodePairingPayload(plain, "")).rejects.toThrow("配对口令");

    const payload = await encodePairingPayload(plain, "good-pass");
    await expect(decodePairingPayload(payload, "")).rejects.toThrow("配对口令");
    await expect(decodePairingPayload(payload, "bad-pass")).rejects.toThrow(
      "口令不正确"
    );

    // Flip a character inside the encoded ciphertext (avoid unused base64url tail bits)
    const idx = QR_PAIR_PREFIX.length + 40;
    const ch = payload[idx];
    const flipped =
      payload.slice(0, idx) + (ch === "A" ? "B" : "A") + payload.slice(idx + 1);
    await expect(decodePairingPayload(flipped, "good-pass")).rejects.toThrow();

    await expect(
      decodePairingPayload(`${QR_PAIR_PREFIX}abc`, "good-pass")
    ).rejects.toThrow("配对码格式不正确");

    // Plaintext unencrypted config must be rejected in QR pairing flow
    expect(isPairingPayload(plain)).toBe(false);
    await expect(decodePairingPayload(plain, "any")).rejects.toThrow(
      "未识别到有效的加密配对码"
    );

    const hugePlain = exportConfig(
      {
        ...baseSettings,
        ignorePrefixes: Array.from(
          { length: 120 },
          (_, i) => `very/long/ignored/directory/prefix/item-${i}`
        ),
      },
      baseCredentials
    );
    await expect(encodePairingPayload(hugePlain, "pass")).rejects.toThrow(
      "超出二维码容量"
    );
  });
});

describe("cross-platform QR pairing UI", () => {
  test("关闭后重新打开窗口不接收上次解密结果", async () => {
    const payload = await encodePairingPayload(
      exportConfig(baseSettings, baseCredentials),
      "temp-password"
    );
    const submit = vi.fn();
    const modal = new QrPairImportModal({} as App, submit);
    modal.onOpen();
    const control = modal as unknown as {
      scannedPayload: string;
      password: string;
      attemptImport: () => Promise<void>;
    };
    control.password = "temp-password";
    control.scannedPayload = payload;
    const done = control.attemptImport();
    modal.onClose();
    modal.onOpen();
    await done;
    expect(submit).not.toHaveBeenCalled();
    modal.onClose();
  });
  test("stops all camera tracks when QrPairImportModal closes mid-scan", async () => {
    const stop = vi.fn();
    const fakeStream = {
      getTracks: () => [{ stop }],
    } as unknown as MediaStream;
    const getUserMedia = vi.fn(async () => fakeStream);

    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
    vi.stubGlobal("window", {
      setInterval: vi.fn(() => 1),
      clearInterval: vi.fn(),
      setTimeout: vi.fn(() => 1),
    });
    vi.stubGlobal("document", {
      createElement: () => ({
        getContext: () => ({
          drawImage: () => {},
          getImageData: () => ({
            data: new Uint8ClampedArray(4),
            width: 1,
            height: 1,
          }),
        }),
      }),
    });

    const received: ConfigBundle[] = [];
    const modal = new QrPairImportModal({} as App, (b) => received.push(b));
    modal.onOpen();

    const camBtn = recordedButtons.find((b) =>
      b.text.includes("开启摄像头扫码")
    );
    expect(camBtn).toBeDefined();
    camBtn?.handler?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    modal.onClose();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(received).toHaveLength(0);
  });

  test.each([true, false])(
    "exposes both QR generate and scan buttons when desktop=%s",
    (desktop) => {
      recordedButtons.length = 0;
      const actions = {
        desktop,
        isLocked: () => true,
        settings: { ...baseSettings },
        credentials: { ...baseCredentials },
        enable: async () => {},
        testConnection: async () => ({ ok: true, message: "ok" }),
        lock: async () => {},
        changePassword: () => {},
        clean: () => {},
        applyScope: async () => {},
        clearIsolationBlock: async () => {},
        resetLocalIndex: async () => {},
        unbindRemote: async () => {},
        statusSummary: () => "未解锁",
      } as unknown as Actions;

      const tab = new SettingsTab({} as App, {} as Plugin, actions);
      tab.display();
      const labels = recordedButtons.map((b) => b.text);
      expect(labels).toContain("导出配置");
      expect(labels).toContain("导入配置");
      expect(labels).toContain("生成配对二维码");
      expect(labels).toContain("扫码导入配对");

      // Also verify the declarative SettingDefinitionItem path
      const defs = (
        tab as unknown as {
          getSettingDefinitions: () => Array<{
            type?: string;
            id?: string;
            name?: string;
            items?: Array<{
              id?: string;
              name?: string;
              render?: (s: unknown) => void;
            }>;
            render?: (s: unknown) => void;
          }>;
        }
      ).getSettingDefinitions();
      const flat = defs.flatMap((d) =>
        d.type === "group" ? (d.items ?? []) : [d]
      );
      const transfer = flat.find(
        (d) => d.id === "config-transfer" || d.name === "配置迁移"
      );
      expect(transfer).toBeDefined();
      recordedButtons.length = 0;
      transfer?.render?.(new mockEnv.MockSetting());
      const defLabels = recordedButtons.map((b) => b.text);
      expect(defLabels).toContain("导出配置");
      expect(defLabels).toContain("导入配置");
      expect(defLabels).toContain("生成配对二维码");
      expect(defLabels).toContain("扫码导入配对");
    }
  );
});
