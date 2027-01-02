import type { Plugin } from "obsidian";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { type Bytes, utf8 } from "../src/crypto/bytes";
import { createVault } from "../src/crypto/keys";
import { parseSecretKey } from "../src/crypto/secret-key";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import type { RemoteStore } from "../src/remote/store";
import { connect } from "../src/sync/vault";
import { vaultV2GenesisPath } from "../src/sync/vault-v2";
import type { RecoveryCardInfo } from "../src/ui/recovery-card-modal";
import { publicSettings, type Settings } from "../src/ui/settings";
import { restoreFiles } from "../tools/export";

type ButtonRec = { click: () => void; disabled: () => boolean };
type ModalCtx = {
  inputs: Array<(v: string) => void>;
  buttons: Map<string, ButtonRec>;
  closed: boolean;
};

const h = vi.hoisted(() => ({
  notices: [] as string[],
  modals: [] as Array<{
    ctx: {
      inputs: Array<(v: string) => void>;
      buttons: Map<string, unknown>;
      closed: boolean;
    };
  }>,
}));

let activeCtx: ModalCtx | undefined;

vi.mock("obsidian", () => {
  class ModalMock {
    ctx: ModalCtx = { inputs: [], buttons: new Map(), closed: false };
    contentEl = {
      createEl: () => ({
        createEl() {
          return this;
        },
      }),
      empty: () => {},
    };
    setTitle() {}
    open() {
      activeCtx = this.ctx;
      h.modals.push({ ctx: this.ctx });
      (this as { onOpen?: () => void }).onOpen?.();
      activeCtx = undefined;
    }
    close() {
      if (!this.ctx.closed) {
        this.ctx.closed = true;
        (this as { onClose?: () => void }).onClose?.();
      }
    }
  }
  return {
    ItemView: class {},
    Modal: ModalMock,
    Notice: class {
      constructor(m?: unknown) {
        h.notices.push(String(m ?? ""));
      }
    },
    Platform: {
      isDesktop: false,
      isMobile: false,
      isWin: true,
      isMacOS: false,
      isLinux: false,
      isIosApp: false,
      isAndroidApp: false,
    },
    PluginSettingTab: class {},
    Setting: class {
      private ctx?: ModalCtx;
      constructor() {
        this.ctx = activeCtx;
      }
      setName() {
        return this;
      }
      setDesc() {
        return this;
      }
      addText(fn: (t: unknown) => void) {
        let change: ((v: string) => void) | undefined;
        const input = {
          value: "",
          inputEl: {
            type: "",
            placeholder: "",
            focus() {},
            addEventListener() {},
          },
          onChange(cb: (v: string) => void) {
            change = cb;
            return input;
          },
          setValue(v: string) {
            input.value = v;
            change?.(v);
            return input;
          },
        };
        fn(input);
        this.ctx?.inputs.push((v: string) => change?.(v));
        return this;
      }
      addButton(fn: (b: unknown) => void) {
        let label = "";
        let disabled = false;
        const ctx = this.ctx;
        const button = {
          setButtonText(v: string) {
            label = v;
            if (ctx && label)
              ctx.buttons.set(
                label,
                entry as unknown as {
                  click: () => void;
                  disabled: () => boolean;
                }
              );
            return button;
          },
          setCta() {
            return button;
          },
          setWarning() {
            return button;
          },
          setDisabled(d: boolean) {
            disabled = d;
            return button;
          },
          onClick(cb: () => void) {
            button._cb = cb;
            return button;
          },
          _cb: () => {},
        };
        const entry = { click: () => button._cb(), disabled: () => disabled };
        fn(button);
        if (ctx && label) ctx.buttons.set(label, entry);
        return this;
      }
    },
    requestUrl: async () => {
      throw new Error("network disabled in test");
    },
  };
});

import { Controller } from "../src/ui/controller";

const creds = { accessKeyId: "AK", secretAccessKey: "SK" };

function makeRemote(kind: "oss" | "s3") {
  return Object.assign(
    new FakeRemoteStore(),
    kind === "oss"
      ? {
          supportsAppendObject: true,
          supportsPutIfMatch: false,
          bucketVersioning: async () => "disabled" as const,
        }
      : { supportsAppendObject: false, supportsPutIfMatch: true }
  );
}

function makeController(
  state: StateStore,
  appId: string,
  remote: RemoteStore,
  settings: Settings
) {
  const app = {
    appId,
    vault: {
      configDir: ".obsidian",
      adapter: {},
      getFiles: () => [],
      getAbstractFileByPath: () => null,
    },
  };
  const plugin = {
    app,
    loadData: vi.fn(async () => settings),
    saveData: vi.fn(async () => {}),
  } as unknown as Plugin;
  const controller = new Controller(plugin, appId, state);
  const internal = controller as unknown as {
    settings: Settings;
    credentials: typeof creds;
    store: (...args: unknown[]) => RemoteStore;
    engine?: { session: { protocolVersion?: number } };
    restore: () => Promise<void>;
  };
  internal.settings = settings;
  internal.credentials = { ...creds };
  internal.store = () => remote;
  return { controller, internal };
}

function settingsFor(kind: "oss" | "s3"): Settings {
  return publicSettings({
    provider: kind === "oss" ? "oss" : "s3",
    endpoint:
      kind === "oss"
        ? "https://oss-cn-hangzhou.aliyuncs.com"
        : "https://s3.test",
    region: kind === "oss" ? "cn-hangzhou" : "us-east-1",
    bucket: "bucket",
    root: "",
  });
}

function topModal() {
  const open = h.modals.map((m) => m.ctx).filter((c) => !c.closed);
  const ctx = open[open.length - 1] as ModalCtx | undefined;
  if (!ctx) throw new Error("no open modal");
  return ctx;
}

async function runPrompt(values: string[], buttonLabel = "确认") {
  await vi.waitFor(
    () => {
      const ctx = topModal();
      if (!ctx.buttons.has(buttonLabel)) throw new Error("button not ready");
    },
    { timeout: 5000 }
  );
  const ctx = topModal();
  values.forEach((v, i) => {
    const setter = ctx.inputs[i];
    if (!setter) throw new Error(`missing input ${i}`);
    setter(v);
  });
  const btn = ctx.buttons.get(buttonLabel);
  if (!btn) throw new Error(`missing button ${buttonLabel}`);
  btn.click();
  await vi.waitFor(
    () => {
      if (!ctx.closed)
        throw new Error(
          `prompt still open: ${h.notices.slice(-3).join(" | ")}`
        );
    },
    { timeout: 15000 }
  );
}

beforeEach(() => {
  h.notices.length = 0;
  h.modals.length = 0;
});

describe("v1 与导出回归", () => {
  test("v1 connect 不产生任何 v2 对象，且拒绝触碰 v2 创世或共存前缀", async () => {
    const remote = makeRemote("s3");
    const s = await connect(remote, "pw");
    expect(s.protocolVersion).toBe(1);
    expect(await remote.get("wugan/vault.json")).not.toBeNull();
    expect(
      remote.calls.some(
        (c) =>
          (c.method === "put" || c.method === "appendObject") &&
          (c.key.includes("vault-v2") || c.key.includes("key-wrap-v2"))
      )
    ).toBe(false);
    expect(await remote.get("wugan/vault-v2.json")).toBeNull();
    expect(remote.calls.some((c) => c.key.includes("key-wrap-v2"))).toBe(false);
    expect(await remote.head("wugan/vault-v2.json")).toBeNull();
    await expect(connect(remote, "pw")).resolves.toBeDefined();
    await remote.put(
      "wugan/vault-v2.json",
      utf8("{}").buffer as ArrayBuffer,
      "application/json"
    );
    await expect(connect(remote, "pw")).rejects.toThrow("拒绝按 v1");
  });

  test("restoreFiles 支持 v2（口令+SK 内存解包）且 v1 原签名不变", async () => {
    const remote = makeRemote("s3");
    const v1 = await createVault("v1pw");
    await connect(remote, "v1pw");
    const st = await StateStore.open(`exp-seed-${crypto.randomUUID()}`);
    await st.setKeys(v1.keys);
    void st;
    const filesV1 = await restoreFiles(remote, "v1pw");
    expect(filesV1.size).toBe(0);

    const { commitPreparedVaultV2, prepareVaultV2Draft } = await import(
      "../src/sync/vault-v2"
    );
    const remote2 = makeRemote("s3");
    const st2 = await StateStore.open(`exp-v2-seed-${crypto.randomUUID()}`);
    const { draft: prepDraft } = await prepareVaultV2Draft({
      state: st2,
      password: "v2pw",
      updateMode: "if-match-object",
    });
    const out = await commitPreparedVaultV2({
      remote: remote2,
      state: st2,
      password: "v2pw",
    });
    const { SyncEngine } = await import("../src/sync/engine");
    const mem = new Map<string, { data: Bytes; mtimeMs: number }>();
    const engine = await SyncEngine.open(remote2, st2, out.session, {
      async read(p: string) {
        return mem.get(p) ?? null;
      },
      async apply(op, data) {
        if (op.kind === "delete") mem.delete(op.path);
        else if (op.kind === "put" && data)
          mem.set(op.path, { data, mtimeMs: op.mtimeMs });
      },
    });
    engine.writeBlockedReason = undefined;
    await engine.push("notes/hello.md", utf8("hello 2skd"), 12345);
    const sk = prepDraft.secretKeyEncoded;
    st2.close();

    await expect(restoreFiles(remote2, "v2pw")).rejects.toThrow("Secret Key");
    await expect(
      restoreFiles(remote2, "wrong-pw", { secretKeyText: sk })
    ).rejects.toThrow();
    const files = await restoreFiles(remote2, "v2pw", { secretKeyText: sk });
    expect(new TextDecoder().decode(files.get("notes/hello.md")?.data)).toBe(
      "hello 2skd"
    );
    expect((await parseSecretKey(sk)).encoded).toBe(sk);
  });

  test("v1-only 仓库连接时停止常规同步：取消升级零远端写，确认后原地升级 v2，不支持条件写后端拒绝", async () => {
    const remote = makeRemote("s3");
    await connect(remote, "v1pw");
    const putsBefore = remote.calls.filter(
      (c) => c.method === "put" || c.method === "appendObject"
    ).length;

    const stCancel = await StateStore.open(
      `v1-gate-cancel-${crypto.randomUUID()}`
    );
    const settings = settingsFor("s3");
    const cancelCtrl = makeController(
      stCancel,
      `app-${crypto.randomUUID()}`,
      remote,
      settings
    ).controller;
    cancelCtrl.confirmV2RecoveryCard = async () => false;
    await expect(cancelCtrl.enable(settings, creds, "v1pw")).rejects.toThrow(
      "已取消升级老库到 2SKD"
    );
    expect(await remote.get(vaultV2GenesisPath)).toBeNull();
    expect(
      remote.calls.filter(
        (c) => c.method === "put" || c.method === "appendObject"
      ).length
    ).toBe(putsBefore);
    stCancel.close();

    // 不支持条件写（If-Match）的后端无法原地升级，直接拒绝且零远端写
    const roRemote = makeRemote("s3");
    await connect(roRemote, "v1pw");
    roRemote.supportsPutIfMatch = false;
    const roPutsBefore = roRemote.calls.filter(
      (c) => c.method === "put" || c.method === "appendObject"
    ).length;
    const stRo = await StateStore.open(`v1-gate-ro-${crypto.randomUUID()}`);
    const roCtrl = makeController(
      stRo,
      `app-${crypto.randomUUID()}`,
      roRemote,
      settings
    ).controller;
    await expect(roCtrl.enable(settings, creds, "v1pw")).rejects.toThrow(
      "已停止 v1 常规同步"
    );
    expect(
      roRemote.calls.filter(
        (c) => c.method === "put" || c.method === "appendObject"
      ).length
    ).toBe(roPutsBefore);
    stRo.close();

    // 确认升级后原地升级为 v2，保留 vault.json 锚点
    const stOk = await StateStore.open(`v1-gate-ok-${crypto.randomUUID()}`);
    const okCtrl = makeController(
      stOk,
      `app-${crypto.randomUUID()}`,
      remote,
      settings
    ).controller;
    okCtrl.confirmV2RecoveryCard = async () => true;
    await okCtrl.enable(settings, creds, "v1pw");
    expect(internalProtocol(okCtrl)).toBe(2);
    expect(await remote.get(vaultV2GenesisPath)).not.toBeNull();
    expect(await remote.get("wugan/vault.json")).not.toBeNull();
    expect(await stOk.getProtocolVersion()).toBe(2);
    await okCtrl.lock();
    stOk.close();
  });
});

describe("Controller 2SKD 生命周期", () => {
  for (const kind of ["oss", "s3"] as const) {
    test(`${kind}: 默认建库需恢复卡确认、本地加密保存 SK 可免输、改密/轮换RK/恢复/降级全链路`, async () => {
      const remote = makeRemote(kind);
      const settings = settingsFor(kind);
      const state = await StateStore.open(
        `ctrl-v2-main-${crypto.randomUUID()}`
      );
      const appId = `app-${crypto.randomUUID()}`;
      const { controller } = makeController(state, appId, remote, settings);

      let cancelFirst = true;
      let seenCard: RecoveryCardInfo | undefined;
      let draftBeforeCommit: unknown;
      controller.confirmV2RecoveryCard = async (info) => {
        seenCard = info;
        draftBeforeCommit = await state.getV2InitDraft();
        if (cancelFirst) {
          cancelFirst = false;
          return false;
        }
        return true;
      };

      // 取消时不写创世且清空草稿
      await expect(controller.enable(settings, creds, "pw1")).rejects.toThrow(
        "已取消创建"
      );
      expect(await remote.get(vaultV2GenesisPath)).toBeNull();
      expect(await state.getV2InitDraft()).toBeUndefined();

      // 确认后建库成功，弹窗时已落本地加密草稿
      await controller.enable(settings, creds, "pw1");
      expect(draftBeforeCommit).toBeDefined();
      expect(seenCard?.secretKey.startsWith("WGN1-")).toBe(true);
      expect(seenCard?.recoveryKey?.startsWith("WGR1-")).toBe(true);
      expect(await remote.get("wugan/vault.json")).toBeNull();
      expect(await remote.get(vaultV2GenesisPath)).not.toBeNull();
      expect(await state.getProtocolVersion()).toBe(2);
      const pin = await state.getV2VaultPin();
      expect(pin?.vaultId).toBe(seenCard?.vaultId);
      const rk1 = String(seenCard?.recoveryKey);
      const sk1 = String(seenCard?.secretKey);

      // 锁定后本机只输口令即可解锁（自动取本地加密保存的 SecretKey）
      await controller.lock();
      expect(await state.getV2InitDraft()).toBeUndefined();
      await controller.enable(settings, creds, "pw1");
      expect(internalProtocol(controller)).toBe(2);

      // v2 改密：走真实 Prompt，keyVersion 递增到 2，新口令可解锁、旧口令失败
      const changing = controller.changePassword();
      void changing;
      await runPrompt(["pw1", "pw2", "pw2"]);
      await controller.lock();
      await expect(controller.enable(settings, creds, "pw1")).rejects.toThrow();
      await controller.enable(settings, creds, "pw2");
      const stEff = await (
        await import("../src/sync/vault-v2")
      ).readEffectiveV2(remote);
      expect(stEff?.keyVersion).toBe(2);

      // 轮换 RecoveryKey：先出卡展示新 RK，确认后写入；新 RK 可用于忘口令恢复
      const rotating = controller.rotateRecoveryKeyV2();
      void rotating;
      await runPrompt(["pw2"]);
      // 轮换流程先弹口令 Prompt，确认后还会出恢复卡 Modal（已被覆写为立即确认并记录）
      await vi.waitFor(
        async () => {
          const eff = await (
            await import("../src/sync/vault-v2")
          ).readEffectiveV2(remote);
          if ((eff?.keyVersion ?? 0) < 3) throw new Error("not rotated yet");
        },
        { timeout: 15000 }
      );
      const lastCard = seenCard as RecoveryCardInfo | undefined;
      const rk2 = String(lastCard?.recoveryKey);
      expect(rk2).not.toBe(rk1);

      // 用新 RK + SK 做忘口令恢复（即使旧口令已忘）
      const recovering = controller.recoverPasswordV2();
      void recovering;
      await runPrompt([rk2, "pw3", "pw3"]);
      await controller.lock();
      await controller.enable(settings, creds, "pw3");
      expect(
        (await (await import("../src/sync/vault-v2")).readEffectiveV2(remote))
          ?.keyVersion
      ).toBe(4);

      // 新设备无本地 SK：不传 SK 拒绝、传 SK 成功；远端共存 v1 时 fail-closed
      const freshState = await StateStore.open(
        `ctrl-v2-fresh-${crypto.randomUUID()}`
      );
      const fresh = makeController(
        freshState,
        appId,
        remote,
        settings
      ).controller;
      await expect(fresh.enable(settings, creds, "pw3")).rejects.toThrow(
        "Secret Key"
      );
      await fresh.enable(settings, creds, "pw3", { secretKeyText: sk1 });
      expect(await freshState.getV2VaultPin()).toBeDefined();
      await fresh.lock();

      await remote.put(
        "wugan/vault.json",
        utf8("{}").buffer as ArrayBuffer,
        "application/json"
      );
      await expect(fresh.enable(settings, creds, "pw3")).rejects.toThrow(
        "同时存在"
      );
      await freshState.close();

      // 本机已钉扎 v2 时，远端删除 v2 创世只留下 v1 也绝不降级
      await remote.delete("wugan/vault.json");
      await remote.delete(vaultV2GenesisPath);
      await expect(controller.enable(settings, creds, "pw3")).rejects.toThrow(
        /拒绝回退 v1|远端不存在 v2 创世/
      );
      await controller.lock();
      state.close();
    }, 30_000);
  }
});

function internalProtocol(c: Controller) {
  return (
    c as unknown as { engine?: { session: { protocolVersion?: number } } }
  ).engine?.session.protocolVersion;
}
