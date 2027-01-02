import type { App } from "obsidian";
import { describe, expect, test, vi } from "vitest";
import {
  formatBytes,
  formatEta,
  formatProgressBar,
  ProgressThrottler,
  progressBytesText,
  progressHeadline,
  progressPercent,
  progressSpeedEtaText,
  SpeedMeter,
  type SyncProgress,
} from "../src/core/progress";
import { CHUNK_SIZE } from "../src/core/schema";
import { sha256 } from "../src/crypto/bytes";
import { StateStore } from "../src/local/state-store";
import { FakeRemoteStore } from "../src/remote/fake-store";
import { Cycle } from "../src/sync/cycle";
import { SyncEngine } from "../src/sync/engine";
import { Scheduler } from "../src/sync/scheduler";
import { createEnvelopeKeysOnly } from "./helpers/v2-fixture";

const { FakeEl, FakeSetting } = vi.hoisted(() => {
  class FakeEl {
    tag: string;
    textContent = "";
    title = "";
    disabled = false;
    open = false;
    isConnected = true;
    style: { width?: string } = {};
    classes = new Set<string>();
    children: FakeEl[] = [];
    listeners = new Map<string, Array<() => void>>();
    ontoggle?: () => void;

    constructor(tag: string) {
      this.tag = tag;
    }
    addClass(...names: string[]) {
      for (const raw of names)
        for (const n of raw.split(/\s+/).filter(Boolean)) this.classes.add(n);
    }
    removeClass(name: string) {
      this.classes.delete(name);
    }
    setText(text: string) {
      this.textContent = text;
    }
    empty() {
      this.children = [];
      this.textContent = "";
    }
    remove() {
      this.isConnected = false;
    }
    addEventListener(event: string, fn: () => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
    }
    click() {
      for (const fn of this.listeners.get("click") ?? []) fn();
    }
    createEl(tag: string, opts?: { text?: string; cls?: string }) {
      const el = new FakeEl(tag);
      if (opts?.text) el.textContent = opts.text;
      if (opts?.cls) el.addClass(opts.cls);
      this.children.push(el);
      return el;
    }
    createDiv(opts?: { text?: string; cls?: string }) {
      return this.createEl("div", opts);
    }
    findAll(predicate: (el: FakeEl) => boolean): FakeEl[] {
      const out: FakeEl[] = [];
      const visit = (node: FakeEl) => {
        if (predicate(node)) out.push(node);
        for (const child of node.children) visit(child);
      };
      visit(this);
      return out;
    }
  }
  class FakeButton {
    buttonEl = new FakeEl("button");
    private onClickFn?: () => void;
    setButtonText(text: string) {
      this.buttonEl.setText(text);
      return this;
    }
    setCta() {
      this.buttonEl.addClass("mod-cta");
      return this;
    }
    setWarning() {
      this.buttonEl.addClass("mod-warning");
      return this;
    }
    setDisabled(v: boolean) {
      this.buttonEl.disabled = v;
      return this;
    }
    onClick(fn: () => void) {
      this.onClickFn = fn;
      this.buttonEl.addEventListener("click", () => this.onClickFn?.());
      return this;
    }
  }
  class FakeSetting {
    settingEl = new FakeEl("div");
    descEl = new FakeEl("div");
    constructor(parent: FakeEl) {
      parent.children.push(this.settingEl);
      this.settingEl.children.push(this.descEl);
    }
    setName(name: string) {
      this.settingEl.createEl("div", { text: name });
      return this;
    }
    setDesc(desc: string) {
      this.descEl.setText(desc);
      return this;
    }
    addButton(cb: (b: FakeButton) => unknown) {
      const b = new FakeButton();
      cb(b);
      this.settingEl.children.push(b.buttonEl);
      return this;
    }
  }
  return { FakeEl, FakeSetting };
});

vi.mock("obsidian", () => ({
  Modal: class {
    contentEl = new FakeEl("div");
    setTitle() {}
    close() {}
  },
  Notice: class {
    setMessage() {}
    hide() {}
  },
  Setting: FakeSetting,
  ItemView: class {
    contentEl = new FakeEl("div");
  },
}));

import { StatusPanel } from "../src/ui/status-modal";

describe("progress formatting and speed estimation", () => {
  test("formats headline, bytes, speed, ETA, and percentage bar", () => {
    const p: SyncProgress = {
      phase: "pull",
      transferState: "transferring",
      done: 327,
      total: 1280,
      bytesDone: 186 * 1024 * 1024,
      bytesTotal: 358 * 1024 * 1024,
      speedBps: 2.4 * 1024 * 1024,
      etaSeconds: 72,
      currentFile: "附件/项目资料.pdf",
      chunkDone: 8,
      chunkTotal: 12,
    };
    expect(progressHeadline(p)).toBe("正在下载 · 327 / 1,280 个文件");
    expect(progressPercent(p)).toBe(52);
    expect(formatProgressBar(52, 16)).toBe("████████░░░░░░░░");
    expect(progressBytesText(p)).toBe("已传输 186 MB / 358 MB");
    expect(progressSpeedEtaText(p)).toBe("当前速度 2.4 MB/s · 预计剩余 72 秒");
    expect(formatBytes(0)).toBe("0 B");
    expect(formatEta(135)).toBe("2 分 15 秒");
  });

  test("SpeedMeter smooths throughput and ProgressThrottler preserves key transitions", () => {
    const meter = new SpeedMeter({ alpha: 0.5, minIntervalMs: 100 });
    meter.reset(0, 0);
    const s1 = meter.sample(1024 * 1024, 5 * 1024 * 1024, 1000);
    expect(s1.speedBps).toBeCloseTo(1024 * 1024, -2);
    expect(s1.etaSeconds).toBe(4);

    const throttler = new ProgressThrottler(100);
    const base: SyncProgress = {
      phase: "push",
      done: 0,
      total: 2,
      currentFile: "a.pdf",
      chunkDone: 1,
      chunkTotal: 3,
    };
    expect(throttler.shouldEmit(base, 0)).toBe(true);
    expect(throttler.shouldEmit({ ...base, chunkDone: 2 }, 50)).toBe(false);
    expect(throttler.shouldEmit({ ...base, chunkDone: 3 }, 60)).toBe(true);
    expect(
      throttler.shouldEmit({ ...base, currentFile: "b.pdf", chunkDone: 0 }, 70)
    ).toBe(true);
  });
});

describe("chunk progress and breakpoint resume", () => {
  test("reports resuming state and skips already-uploaded chunks on retry", async () => {
    const keys = await createEnvelopeKeysOnly();
    const meta = { vaultId: crypto.randomUUID() };
    const session = { keys, vaultId: meta.vaultId };
    const remote = new FakeRemoteStore();
    const state = await StateStore.open("prog-resume");
    const files = new Map<
      string,
      { data: Uint8Array<ArrayBuffer>; mtimeMs: number }
    >();
    const big = new Uint8Array(new ArrayBuffer(CHUNK_SIZE * 2 + 1234));
    big[0] = 42;
    big[CHUNK_SIZE] = 99;
    big[CHUNK_SIZE * 2] = 77;
    files.set("附件/大文档.pdf", { data: big, mtimeMs: 1 });

    const disk = {
      list: () =>
        [...files].map(([path, v]) => ({
          path,
          size: v.data.length,
          mtimeMs: v.mtimeMs,
        })),
      async read(path: string) {
        const v = files.get(path);
        return v ? { data: v.data, mtimeMs: v.mtimeMs } : null;
      },
      size: (path: string) => files.get(path)?.data.length ?? null,
      async apply(
        op: Parameters<SyncEngine["disk"]["apply"]>[0],
        data?: Uint8Array<ArrayBuffer>,
        expected?: string | null
      ) {
        if (op.kind === "rename") return;
        const cur = files.get(op.path);
        if (
          expected !== undefined &&
          (cur ? await sha256(cur.data) : null) !== expected
        )
          throw new Error("Local file changed");
        if (op.kind === "delete") files.delete(op.path);
        else if (data) files.set(op.path, { data, mtimeMs: op.mtimeMs });
      },
    };

    const engine = await SyncEngine.open(remote, state, session, disk);
    const cycle = new Cycle(engine, disk);

    let chunkPuts = 0;
    const origPut = remote.put.bind(remote);
    remote.put = async (key, body, contentType, opts) => {
      if (opts?.chunk) {
        chunkPuts++;
        if (chunkPuts === 2) throw new Error("network interrupted");
      }
      return origPut(key, body, contentType, opts);
    };

    await expect(cycle.run(new AbortController().signal)).rejects.toThrow(
      "network interrupted"
    );
    const outboxAfterFail = await state.outbox();
    expect(outboxAfterFail).toHaveLength(1);
    const uploadedBefore = outboxAfterFail[0].blobs[0].uploadedIndices.length;
    expect(uploadedBefore).toBeGreaterThanOrEqual(1);
    expect(uploadedBefore).toBeLessThan(3);

    remote.put = origPut;
    let reuploadedChunks = 0;
    remote.put = async (key, body, contentType, opts) => {
      if (opts?.chunk) reuploadedChunks++;
      return origPut(key, body, contentType, opts);
    };

    const events: SyncProgress[] = [];
    await cycle.run(new AbortController().signal, (p) => events.push(p));
    // Only remaining chunks should be uploaded (already checkpointed ones are skipped)
    expect(reuploadedChunks).toBe(3 - uploadedBefore);
    expect(
      events.some(
        (e) =>
          e.transferState === "resuming" &&
          e.resumedChunks === uploadedBefore &&
          e.currentFile === "附件/大文档.pdf" &&
          e.chunkTotal === 3
      )
    ).toBe(true);

    // Verify pull side emits chunk progress too
    const state2 = await StateStore.open("prog-pull");
    const files2 = new Map<
      string,
      { data: Uint8Array<ArrayBuffer>; mtimeMs: number }
    >();
    const disk2 = {
      list: () => [],
      async read(path: string) {
        const v = files2.get(path);
        return v ? { data: v.data, mtimeMs: v.mtimeMs } : null;
      },
      size: (path: string) => files2.get(path)?.data.length ?? null,
      async apply(
        op: Parameters<SyncEngine["disk"]["apply"]>[0],
        data?: Uint8Array<ArrayBuffer>
      ) {
        if (op.kind === "put" && data)
          files2.set(op.path, { data, mtimeMs: op.mtimeMs });
      },
    };
    const engine2 = await SyncEngine.open(remote, state2, session, disk2);
    const pullEvents: SyncProgress[] = [];
    await engine2.pull(new AbortController().signal, undefined, (p) =>
      pullEvents.push(p)
    );
    expect(
      pullEvents.some(
        (e) =>
          e.phase === "pull" &&
          e.currentFile === "附件/大文档.pdf" &&
          e.chunkTotal === 3 &&
          e.chunkDone === 3
      )
    ).toBe(true);

    state.close();
    state2.close();
  });
});

describe("StatusPanel progress card and scheduler pause/retry", () => {
  test("renders transferring, retrying, resuming, and paused states with buttons", () => {
    const root = new FakeEl("div");
    const pauseSync = vi.fn();
    const resumeSync = vi.fn();
    const panel = new StatusPanel(
      {} as App,
      root as unknown as HTMLElement,
      {
        locked: false,
        syncing: true,
        stateText: "⟳ 下载 327/1,280",
        stateTitle: "",
        provider: "S3",
        remote: "bucket",
        conflicts: [],
        log: [],
        progress: {
          phase: "pull",
          transferState: "transferring",
          done: 327,
          total: 1280,
          bytesDone: 186 * 1024 * 1024,
          bytesTotal: 358 * 1024 * 1024,
          speedBps: 2.4 * 1024 * 1024,
          etaSeconds: 72,
          currentFile: "附件/项目资料.pdf",
          chunkDone: 8,
          chunkTotal: 12,
        },
      },
      {
        diagnostics: async () => [],
        allowFile: async () => {},
        prioritize: () => {},
        overwriteFile: async () => {},
        sync: () => {},
        pauseSync,
        resumeSync,
        openSettings: () => {},
        lock: () => {},
        unlock: () => {},
        openFile: () => {},
        resolveConflict: () => {},
        resolveRetained: async () => {},
        overwriteConflict: async () => {},
        overwriteAllConflicts: () => {},
      }
    );

    const texts = () =>
      root.findAll((el) => !!el.textContent).map((el) => el.textContent);
    expect(texts()).toContain("正在下载 · 327 / 1,280 个文件");
    expect(texts()).toContain("52%");
    expect(texts()).toContain("已传输 186 MB / 358 MB");
    expect(texts()).toContain("当前速度 2.4 MB/s · 预计剩余 72 秒");
    expect(texts()).toContain("当前文件：附件/项目资料.pdf");
    expect(texts()).toContain("分片进度：8 / 12");
    root
      .findAll((el) => el.tag === "button" && el.textContent === "暂停")[0]
      .click();
    expect(pauseSync).toHaveBeenCalledTimes(1);

    // Paused state shows resume button
    panel.update({
      locked: false,
      syncing: false,
      paused: true,
      stateText: "⏸ 同步已暂停",
      stateTitle: "",
      provider: "S3",
      remote: "bucket",
      conflicts: [],
      log: [],
      progress: {
        phase: "push",
        transferState: "paused",
        done: 1,
        total: 3,
      },
    });
    const resumeBtn = root.findAll(
      (el) => el.tag === "button" && el.textContent === "继续同步（断点续传）"
    )[0];
    expect(resumeBtn).toBeTruthy();
    resumeBtn.click();
    expect(resumeSync).toHaveBeenCalledTimes(1);

    // Retrying state shows countdown
    panel.update({
      locked: false,
      syncing: false,
      stateText: "↻ 12s 后重试",
      stateTitle: "",
      provider: "S3",
      remote: "bucket",
      conflicts: [],
      log: [],
      progress: {
        phase: "push",
        transferState: "retrying",
        retryInSeconds: 12,
        retryAttempt: 2,
      },
    });
    expect(texts()).toContain("等待重试 · 12 秒后重试（第 2 次）");
    panel.destroy();
  });

  test("Scheduler pauseByUser suppresses background runs until resumeByUser", async () => {
    const state = await StateStore.open("sched-pause");
    let runs = 0;
    const scheduler = new Scheduler(
      "sched-pause",
      state,
      async () => {
        runs++;
      },
      () => true,
      true,
      false
    );
    scheduler.pauseByUser();
    expect(scheduler.isPausedByUser).toBe(true);
    await scheduler.now();
    expect(runs).toBe(0);
    await scheduler.resumeByUser();
    expect(scheduler.isPausedByUser).toBe(false);
    expect(runs).toBe(1);
    await scheduler.stop();
    state.close();
  });
});
