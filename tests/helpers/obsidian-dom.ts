export type RecordedControl =
  | { kind: "text"; name: string; change: (v: string) => void }
  | { kind: "toggle"; name: string; set: (v: boolean) => void }
  | { kind: "button"; label: string; click: () => void; disabled: boolean }
  | { kind: "dropdown"; name: string; change: (v: string) => void };

export class FakeEl {
  tag: string;
  children: FakeEl[] = [];
  textContent = "";
  cls = "";
  title = "";
  type = "";
  value = "";
  placeholder = "";
  hidden = false;
  rows = 1;
  disabled = false;
  open = false;
  isConnected = true;
  classes = new Set<string>();
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<() => void>>();
  ownerDocument = { body: {} };
  ontoggle?: () => void;

  constructor(
    tagOrRoot: string | boolean = "div",
    private readonly onRootEmpty?: () => void
  ) {
    this.tag = typeof tagOrRoot === "string" ? tagOrRoot : "div";
    this.isRoot = tagOrRoot === true;
  }

  readonly isRoot: boolean;

  createEl(
    tag: string,
    opts?: {
      text?: string;
      cls?: string;
      attr?: Record<string, string>;
      type?: string;
      placeholder?: string;
    }
  ) {
    const c = new FakeEl(tag);
    if (opts?.text !== undefined) c.textContent = String(opts.text);
    if (opts?.cls) c.addClass(opts.cls);
    if (opts?.type) c.type = opts.type;
    if (opts?.placeholder) c.placeholder = opts.placeholder;
    if (opts?.attr) {
      for (const [k, v] of Object.entries(opts.attr)) c.setAttribute(k, v);
    }
    this.children.push(c);
    return c;
  }

  createDiv(opts?: {
    text?: string;
    cls?: string;
    attr?: Record<string, string>;
  }) {
    return this.createEl("div", opts);
  }

  createSpan(opts?: {
    text?: string;
    cls?: string;
    attr?: Record<string, string>;
  }) {
    return this.createEl("span", opts);
  }

  empty() {
    this.children = [];
    this.textContent = "";
    if (this.isRoot) this.onRootEmpty?.();
  }

  remove() {
    this.isConnected = false;
  }

  setText(t: string) {
    this.textContent = t;
  }

  addClass(...names: string[]) {
    for (const raw of names) {
      for (const name of raw.split(/\s+/).filter(Boolean)) {
        this.classes.add(name);
      }
    }
    this.cls = [...this.classes].join(" ");
    return this;
  }

  removeClass(...names: string[]) {
    for (const name of names) this.classes.delete(name);
    this.cls = [...this.classes].join(" ");
    return this;
  }

  toggleClass(name: string, val?: boolean) {
    const add = val ?? !this.classes.has(name);
    if (add) this.classes.add(name);
    else this.classes.delete(name);
    this.cls = [...this.classes].join(" ");
    return this;
  }

  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }

  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }

  setAttr(k: string, v: string) {
    this.attrs.set(k, v);
  }

  closest() {
    return this;
  }

  querySelector() {
    return null;
  }

  setCssProps(props: Record<string, string>) {
    Object.assign(this.style, props);
  }

  setCssStyles(styles: Record<string, string>) {
    Object.assign(this.style, styles);
  }

  addEventListener(event: string, fn: () => void) {
    const list = this.listeners.get(event) ?? [];
    list.push(fn);
    this.listeners.set(event, list);
  }

  click() {
    for (const fn of this.listeners.get("click") ?? []) fn();
  }

  findAll(pred: (el: FakeEl) => boolean): FakeEl[] {
    const out: FakeEl[] = [];
    if (pred(this)) out.push(this);
    for (const c of this.children) out.push(...c.findAll(pred));
    return out;
  }

  collectText(): string {
    return [this.textContent, ...this.children.map((c) => c.collectText())]
      .filter(Boolean)
      .join("\n");
  }

  allText(): string {
    if (!this.isConnected) return "";
    let s = this.textContent;
    for (const c of this.children) {
      if (!c.isConnected) continue;
      s += `\n${c.allText()}`;
    }
    return s;
  }
}

export type ObsidianUiHarness = {
  controls: RecordedControl[];
  notices: string[];
  modals: unknown[];
  reset(): void;
  textControl(namePart: string): { change: (v: string) => void };
  toggleControl(namePart: string): { set: (v: boolean) => void };
  buttonControl(labelPart: string): { click: () => void; disabled: boolean };
  module: Record<string, unknown>;
};

export function createObsidianUiHarness(): ObsidianUiHarness {
  const controls: RecordedControl[] = [];
  const notices: string[] = [];
  const modals: unknown[] = [];

  const clearControls = () => {
    controls.length = 0;
  };

  class Modal {
    modalEl = new FakeEl("div");
    contentEl = new FakeEl(true, clearControls);
    title = "";
    constructor(_app?: unknown) {
      modals.push(this);
    }
    setTitle(t: string) {
      this.title = t;
    }
    open() {
      this.onOpen();
    }
    close() {
      this.onClose();
    }
    onOpen() {}
    onClose() {}
  }

  class Notice {
    constructor(msg?: unknown) {
      notices.push(String(msg));
    }
    hide() {}
    setMessage(msg?: unknown) {
      if (msg !== undefined) notices.push(String(msg));
    }
  }

  class Setting {
    private name = "";
    constructor(private readonly el: FakeEl) {}
    setName(n: string) {
      this.name = String(n);
      return this;
    }
    setDesc(_d?: unknown) {
      return this;
    }
    setHeading() {
      return this;
    }
    setClass(_cls: string) {
      return this;
    }
    addText(cb: (t: unknown) => void) {
      let onC: (v: string) => void = () => {};
      const t = {
        inputEl: {
          type: "text",
          value: "",
          style: {} as Record<string, string>,
          focus: () => {},
          addEventListener: () => {},
        },
        onChange(c: (v: string) => void) {
          onC = c;
          return t;
        },
        setValue(v: string) {
          t.inputEl.value = v;
          return t;
        },
        setPlaceholder() {
          return t;
        },
        setDisabled() {
          return t;
        },
      };
      controls.push({
        kind: "text",
        name: this.name,
        change: (v: string) => onC(v),
      });
      cb(t);
      return this;
    }
    addTextArea(cb: (t: unknown) => void) {
      return this.addText(cb);
    }
    addToggle(cb: (tg: unknown) => void) {
      let onC: (v: boolean) => void = () => {};
      const tg = {
        value: false,
        setValue(v: boolean) {
          tg.value = v;
          return tg;
        },
        onChange(c: (v: boolean) => void) {
          onC = c;
          return tg;
        },
        setDisabled() {
          return tg;
        },
      };
      controls.push({
        kind: "toggle",
        name: this.name,
        set: (v: boolean) => onC(v),
      });
      cb(tg);
      return this;
    }
    addDropdown(cb: (dd: unknown) => void) {
      let onC: (v: string) => void = () => {};
      const dd = {
        value: "",
        addOption() {
          return dd;
        },
        setValue(v: string) {
          dd.value = v;
          return dd;
        },
        onChange(c: (v: string) => void) {
          onC = c;
          return dd;
        },
      };
      controls.push({
        kind: "dropdown",
        name: this.name,
        change: (v: string) => onC(v),
      });
      cb(dd);
      return this;
    }
    addButton(cb: (b: unknown) => void) {
      let onC: () => void = () => {};
      const rec: Extract<RecordedControl, { kind: "button" }> = {
        kind: "button",
        label: "",
        disabled: false,
        click: () => onC(),
      };
      const b = {
        buttonEl: this.el.createEl("button"),
        setButtonText(label: string) {
          rec.label = label;
          return b;
        },
        setCta() {
          return b;
        },
        setWarning() {
          return b;
        },
        setDisabled(d: boolean) {
          rec.disabled = d;
          return b;
        },
        onClick(c: () => void) {
          onC = c;
          return b;
        },
      };
      controls.push(rec);
      cb(b);
      return this;
    }
  }

  return {
    controls,
    notices,
    modals,
    reset() {
      controls.length = 0;
      notices.length = 0;
      modals.length = 0;
    },
    textControl(namePart: string) {
      const c = controls.find(
        (x): x is Extract<RecordedControl, { kind: "text" }> =>
          x.kind === "text" && x.name.includes(namePart)
      );
      if (!c) {
        throw new Error(
          `text control not found: ${namePart} in ${JSON.stringify(controls.map((x) => (x.kind === "button" ? x.label : x.name)))}`
        );
      }
      return { change: c.change };
    },
    toggleControl(namePart: string) {
      const c = controls.find(
        (x): x is Extract<RecordedControl, { kind: "toggle" }> =>
          x.kind === "toggle" && x.name.includes(namePart)
      );
      if (!c) throw new Error(`toggle control not found: ${namePart}`);
      return { set: c.set };
    },
    buttonControl(labelPart: string) {
      const c = controls.find(
        (x): x is Extract<RecordedControl, { kind: "button" }> =>
          x.kind === "button" && x.label.includes(labelPart)
      );
      if (!c) {
        throw new Error(
          `button not found: ${labelPart} labels=${JSON.stringify(
            controls.filter((x) => x.kind === "button").map((x) => x.label)
          )}`
        );
      }
      return { click: c.click, disabled: c.disabled };
    },
    module: {
      Modal,
      Notice,
      Setting,
      Platform: { isMobile: false, isDesktop: true },
      normalizePath: (p: string) => p.replace(/\\/g, "/"),
      setIcon: () => {},
      requestUrl: async () => {
        throw new Error("unexpected requestUrl");
      },
    },
  };
}

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function waitIdle(modal: unknown, timeoutMs = 5_000) {
  const start = Date.now();
  for (;;) {
    const m = modal as Record<string, unknown>;
    if (!m.busy) {
      await sleep(15);
      if (!(modal as Record<string, unknown>).busy) return;
    }
    if (Date.now() - start > timeoutMs) throw new Error("modal busy timeout");
    await sleep(25);
  }
}
