import { writeFile } from "node:fs/promises";
import { createServer } from "node:net";

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export class CdpPage {
  constructor(wsUrl, meta) {
    this.wsUrl = wsUrl;
    this.meta = meta;
    this.nextId = 1;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.ws = null;
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (err) => reject(err));
      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(String(event.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(JSON.stringify(msg.error)));
          else res(msg.result);
          return;
        }
        if (msg.method === "Runtime.exceptionThrown") {
          const d = msg.params?.exceptionDetails;
          this.exceptions.push(
            d?.exception?.description || d?.text || JSON.stringify(d)
          );
        } else if (
          msg.method === "Runtime.consoleAPICalled" &&
          msg.params?.type === "error"
        ) {
          const text = (msg.params.args ?? [])
            .map((a) => a.value ?? a.description ?? "")
            .join(" ");
          if (text) this.consoleErrors.push(text);
        }
      });
      ws.addEventListener("close", () => {
        for (const { reject: rej } of this.pending.values()) {
          rej(new Error("CDP connection closed"));
        }
        this.pending.clear();
      });
    });
    await this.send("Runtime.enable");
    await this.send("Page.enable");
  }

  send(method, params = {}) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("CDP socket not open"));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result?.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text ||
          JSON.stringify(result.exceptionDetails)
      );
    }
    return result?.result?.value;
  }

  async call(fn, ...args) {
    const serialized = args.map((arg) => JSON.stringify(arg)).join(",");
    return this.eval(`(${fn.toString()})(${serialized})`);
  }

  async waitFor(fn, args = [], options = {}) {
    const timeoutMs = options.timeoutMs ?? 20_000;
    const intervalMs = options.intervalMs ?? 200;
    const label = options.label ?? "condition";
    const deadline = Date.now() + timeoutMs;
    let lastError = null;
    while (Date.now() < deadline) {
      try {
        const value = await this.call(fn, ...args);
        if (value) return value;
      } catch (err) {
        lastError = err;
      }
      await sleep(intervalMs);
    }
    const status = await this.call(() => {
      const docs = new Set([document]);
      for (const d of [
        window.app?.setting?.containerEl?.ownerDocument,
        window.app?.setting?.activeTab?.containerEl?.ownerDocument,
        window.activeDocument,
      ]) {
        if (d) docs.add(d);
      }
      const docList = [...docs];
      return {
        status: Array.from(document.querySelectorAll(".status-bar-item"))
          .map((el) => el.textContent?.trim())
          .filter(Boolean),
        modals: docList.flatMap((d) =>
          Array.from(d.querySelectorAll(".modal-title")).map((el) =>
            el.textContent?.trim()
          )
        ),
        notices: docList.flatMap((d) =>
          Array.from(d.querySelectorAll(".notice")).map((el) =>
            el.textContent?.trim()
          )
        ),
        activeTab: window.app?.setting?.activeTab?.id ?? null,
        visibility: document.visibilityState,
        focused: document.hasFocus(),
      };
    }).catch(() => null);
    throw new Error(
      `Timed out waiting for ${label} (${timeoutMs}ms)` +
        (lastError ? `; lastError=${lastError.message}` : "") +
        (status ? `; ui=${JSON.stringify(status)}` : "") +
        (this.exceptions.length
          ? `; exceptions=${JSON.stringify(this.exceptions)}`
          : "")
    );
  }

  async emulateMobile() {
    await this.call(async () => {
      await window.app.emulateMobile(true);
    });
    await this.send("Emulation.setDeviceMetricsOverride", {
      width: 390,
      height: 844,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await this.waitFor(
      () => document.body.classList.contains("is-mobile") && innerWidth === 390,
      [],
      { label: "mobile viewport" }
    );
  }

  async screenshot(path, selector) {
    const clip = await this.call(async (sel) => {
      await document.fonts.ready;
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      );
      if (!sel) return null;
      const el = document.querySelector(sel);
      const rect = el?.getBoundingClientRect();
      if (!rect?.width || !rect.height)
        throw new Error(`Invisible target: ${sel}`);
      return {
        x: rect.x + scrollX,
        y: rect.y + scrollY,
        width: rect.width,
        height: rect.height,
        scale: 1,
      };
    }, selector ?? null);
    const { data } = await this.send("Page.captureScreenshot", {
      format: "png",
      ...(clip ? { clip, captureBeyondViewport: true } : {}),
    });
    await writeFile(path, Buffer.from(data, "base64"));
  }

  async bringToFront() {
    await this.send("Page.bringToFront");
  }

  close() {
    try {
      this.ws?.close();
    } catch {}
  }
}

export async function waitForObsidianPages(
  port,
  expectedCount,
  timeoutMs = 30_000
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (response.ok) {
        const targets = await response.json();
        const pages = targets.filter(
          (t) =>
            t.type === "page" &&
            typeof t.url === "string" &&
            t.url.includes("obsidian.md") &&
            t.webSocketDebuggerUrl
        );
        if (pages.length >= expectedCount) {
          const clients = [];
          for (const target of pages) {
            const client = new CdpPage(target.webSocketDebuggerUrl, target);
            await client.connect();
            clients.push(client);
          }
          return clients;
        }
      }
    } catch {}
    await sleep(300);
  }
  throw new Error(
    `Timed out waiting for ${expectedCount} Obsidian CDP pages on port ${port}`
  );
}
