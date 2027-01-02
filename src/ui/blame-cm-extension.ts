import {
  type ChangeSet,
  type Extension,
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Text,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  GutterMarker,
  gutter,
  WidgetType,
} from "@codemirror/view";
import {
  BLAME_FLAG_UNKNOWN,
  type LineOrigin,
  makeEditOrigin,
} from "../core/blame";
import {
  BLAME_SEMANTIC_HINT,
  blameColorClass,
  blameFlagBadge,
  blameFlagText,
  canJumpToHistory,
  describeBlameOrigin,
  formatBlameFullTime,
  formatBlameShortDate,
  sameBlameRun,
} from "./blame-renderer";

export type BlameEditorData = {
  path: string;
  deviceId: string;
  origins: LineOrigin[];
  estimated: boolean;
  expectedDocRev?: number;
};

export type BlameExtensionHost = {
  label: (deviceId: string) => string;
  openHistoryVersion: (
    path: string,
    target: { deviceId: string; seq: number }
  ) => void;
  isMobile: boolean;
  isInlineEnabled: () => boolean;
  isGutterVisible: () => boolean;
};

export const setBlameDataEffect = StateEffect.define<BlameEditorData | null>();
export const setBlameGutterVisibleEffect = StateEffect.define<boolean>();
export const setBlameInlineEnabledEffect = StateEffect.define<boolean>();

// 2. Monotonic per-view document revision so stale async blame reads never overwrite edited lines.
export const blameDocRevField = StateField.define<number>({
  create: () => 0,
  update(rev, tr) {
    return tr.docChanged ? rev + 1 : rev;
  },
});

export function getBlameDocRev(view: EditorView): number {
  return view.state?.field?.(blameDocRevField, false) ?? 0;
}

type BlameFieldState = {
  path: string | null;
  deviceId: string;
  origins: LineOrigin[];
  estimated: boolean;
  gutterVisible: boolean;
  inlineEnabled: boolean;
};

// 1. Incrementally shift blame line attributions across CM6 doc changes in O(changed hunks), never mutating doc.
export function applyDocChangesToOrigins(
  oldOrigins: readonly LineOrigin[],
  changes: ChangeSet,
  oldDoc: Text,
  newDoc: Text,
  unsavedOrigin: LineOrigin
): LineOrigin[] {
  if (!oldOrigins.length) return [];
  if (oldOrigins.length !== oldDoc.lines) {
    return Array.from({ length: newDoc.lines }, () => unsavedOrigin);
  }
  const out: LineOrigin[] = [];
  let oldLineCursor = 0;
  changes.iterChanges((fromA, toA, fromB, toB) => {
    const startLineA = oldDoc.lineAt(fromA).number - 1;
    const endLineA = oldDoc.lineAt(toA).number - 1;
    const startLineB = newDoc.lineAt(fromB).number - 1;
    const endLineB = newDoc.lineAt(toB).number - 1;
    while (oldLineCursor < startLineA && oldLineCursor < oldOrigins.length) {
      out.push(oldOrigins[oldLineCursor++]);
    }
    if (startLineB < out.length) {
      out[startLineB] = unsavedOrigin;
    }
    const fillEnd = Math.min(endLineB, newDoc.lines - 1);
    while (out.length <= fillEnd) {
      out.push(unsavedOrigin);
    }
    if (endLineA + 1 > oldLineCursor) {
      oldLineCursor = endLineA + 1;
    }
  });
  while (oldLineCursor < oldOrigins.length) {
    out.push(oldOrigins[oldLineCursor++]);
  }
  if (out.length !== newDoc.lines) {
    // Safety fallback if unexpected boundary rounding occurred.
    const next = new Array<LineOrigin>(newDoc.lines);
    for (let i = 0; i < newDoc.lines; i++) {
      next[i] = out[i] ?? unsavedOrigin;
    }
    return next;
  }
  return out;
}

class InlineBlameWidget extends WidgetType {
  constructor(
    private text: string,
    private colorClass: string
  ) {
    super();
  }
  eq(other: InlineBlameWidget): boolean {
    return this.text === other.text && this.colorClass === other.colorClass;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = `wugan-blame-inline ${this.colorClass}`;
    span.textContent = `  ${this.text}`;
    span.setAttribute("aria-hidden", "true");
    return span;
  }
  ignoreEvent(): boolean {
    return true;
  }
}

let activePopover: HTMLElement | null = null;
let popoverCleanup: (() => void) | null = null;

export function closeBlamePopover(): void {
  popoverCleanup?.();
  popoverCleanup = null;
  activePopover?.remove();
  activePopover = null;
}

function showBlamePopover(
  anchor: HTMLElement,
  origin: LineOrigin,
  path: string | null,
  estimated: boolean,
  host: BlameExtensionHost
): void {
  closeBlamePopover();
  const pop = document.createElement("div");
  pop.className = "wugan-blame-popover";
  const who =
    origin.flag === BLAME_FLAG_UNKNOWN || !origin.deviceId
      ? "未知 / 早期历史"
      : host.label(origin.deviceId);
  const title = document.createElement("div");
  title.className = "wugan-blame-popover-title";
  title.textContent = `${who}${estimated ? "（~推算）" : ""}`;
  pop.appendChild(title);

  const meta = document.createElement("div");
  meta.className = "wugan-blame-popover-meta";
  const shortId = origin.deviceId ? `#${origin.deviceId.slice(0, 8)}` : "";
  const seqText = origin.seq > 0 ? `#${origin.seq}` : "未保存";
  meta.textContent = [
    shortId,
    formatBlameFullTime(origin.tsSec),
    seqText,
    blameFlagText(origin.flag, origin.epoch),
  ]
    .filter(Boolean)
    .join(" · ");
  pop.appendChild(meta);

  const hint = document.createElement("div");
  hint.className = "wugan-blame-popover-hint";
  hint.textContent = BLAME_SEMANTIC_HINT;
  pop.appendChild(hint);

  if (path && canJumpToHistory(origin)) {
    const btn = document.createElement("button");
    btn.className = "mod-cta wugan-blame-popover-btn";
    btn.textContent = "查看此版本历史";
    btn.onclick = (e) => {
      e.stopPropagation();
      closeBlamePopover();
      host.openHistoryVersion(path, {
        deviceId: origin.deviceId,
        seq: origin.seq,
      });
    };
    pop.appendChild(btn);
  }

  document.body.appendChild(pop);
  const rect = anchor.getBoundingClientRect();
  const top = Math.min(window.innerHeight - 180, Math.max(8, rect.bottom + 6));
  const left = Math.min(window.innerWidth - 300, Math.max(8, rect.left));
  pop.setCssProps({
    "--wugan-popover-top": `${top}px`,
    "--wugan-popover-left": `${left}px`,
  });
  activePopover = pop;

  const onOutside = (ev: MouseEvent) => {
    if (!pop.contains(ev.target as Node) && ev.target !== anchor) {
      closeBlamePopover();
    }
  };
  const timer = window.setTimeout(() => {
    document.addEventListener("click", onOutside, true);
  }, 0);
  popoverCleanup = () => {
    window.clearTimeout(timer);
    document.removeEventListener("click", onOutside, true);
  };
}

class BlameGutterMarker extends GutterMarker {
  constructor(
    private origin: LineOrigin,
    private continued: boolean,
    private estimated: boolean,
    private path: string | null,
    private host: BlameExtensionHost
  ) {
    super();
  }
  eq(other: BlameGutterMarker): boolean {
    return (
      this.continued === other.continued &&
      this.estimated === other.estimated &&
      this.path === other.path &&
      sameBlameRun(this.origin, other.origin)
    );
  }
  toDOM(): HTMLElement {
    const el = document.createElement("div");
    const colorCls = blameColorClass(this.origin);
    el.className = `wugan-blame-cm-cell ${colorCls}${this.continued ? " is-continued" : ""}${this.host.isMobile ? " is-mobile" : ""}`;
    if (!this.continued) {
      const labelSpan = document.createElement("span");
      labelSpan.className = "wugan-blame-cm-label";
      const who =
        this.origin.flag === BLAME_FLAG_UNKNOWN || !this.origin.deviceId
          ? "未知"
          : this.host.label(this.origin.deviceId);
      const badge = blameFlagBadge(this.origin.flag, this.estimated);
      if (this.host.isMobile) {
        labelSpan.textContent = `${who.slice(0, 1)}${badge}`;
      } else {
        const shortWho = who.length > 8 ? `${who.slice(0, 8)}…` : who;
        const date =
          this.origin.seq === 0
            ? "未保存"
            : formatBlameShortDate(this.origin.tsSec);
        labelSpan.textContent = badge
          ? `${shortWho} ${date} ${badge}`
          : `${shortWho} ${date}`;
      }
      el.appendChild(labelSpan);
    }
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      showBlamePopover(el, this.origin, this.path, this.estimated, this.host);
    });
    if (!this.host.isMobile) {
      el.addEventListener("mouseenter", () => {
        const who =
          this.origin.flag === BLAME_FLAG_UNKNOWN || !this.origin.deviceId
            ? "未知 / 早期历史"
            : this.host.label(this.origin.deviceId);
        el.title = `${who} · ${formatBlameFullTime(this.origin.tsSec)} · ${this.origin.seq > 0 ? `#${this.origin.seq}` : "未保存"} · 点击查看详情`;
      });
    }
    return el;
  }
}

export function createBlameEditorExtension(
  host: BlameExtensionHost
): Extension {
  const field = StateField.define<BlameFieldState>({
    create: () => ({
      path: null,
      deviceId: "",
      origins: [],
      estimated: false,
      gutterVisible: host.isGutterVisible(),
      inlineEnabled: host.isInlineEnabled(),
    }),
    update(value, tr) {
      let next = value;
      const startDocRev = tr.startState.field(blameDocRevField, false) ?? 0;
      for (const e of tr.effects) {
        if (e.is(setBlameDataEffect)) {
          if (!e.value) {
            next = {
              ...next,
              path: null,
              origins: [],
              estimated: false,
            };
          } else if (
            (e.value.expectedDocRev !== undefined &&
              e.value.expectedDocRev !== startDocRev) ||
            e.value.origins.length !== tr.startState.doc.lines
          ) {
            // Drop stale or line-count-mismatched async blame payload instead of misaligning lines.
            continue;
          } else {
            next = {
              ...next,
              path: e.value.path,
              deviceId: e.value.deviceId,
              origins: e.value.origins,
              estimated: e.value.estimated,
            };
          }
        } else if (e.is(setBlameGutterVisibleEffect)) {
          next = { ...next, gutterVisible: e.value };
        } else if (e.is(setBlameInlineEnabledEffect)) {
          next = { ...next, inlineEnabled: e.value };
        }
      }
      if (tr.docChanged && next.origins.length) {
        const unsaved = makeEditOrigin(next.deviceId, 0, Date.now());
        next = {
          ...next,
          origins: applyDocChangesToOrigins(
            next.origins,
            tr.changes,
            tr.startState.doc,
            tr.state.doc,
            unsaved
          ),
        };
      }
      return next;
    },
  });

  const inlineDecorations = EditorView.decorations.compute(
    [field, "selection"],
    (state): DecorationSet => {
      const data = state.field(field);
      if (!data.inlineEnabled || !data.origins.length) {
        return Decoration.none;
      }
      const head = state.selection.main.head;
      const line = state.doc.lineAt(head);
      const origin = data.origins[line.number - 1];
      if (!origin) return Decoration.none;
      const text = describeBlameOrigin(origin, host.label, data.estimated);
      const builder = new RangeSetBuilder<Decoration>();
      builder.add(
        line.to,
        line.to,
        Decoration.widget({
          widget: new InlineBlameWidget(text, blameColorClass(origin)),
          side: 1,
        })
      );
      return builder.finish();
    }
  );

  const blameGutter = gutter({
    class: "wugan-blame-cm-gutter",
    lineMarker(view, line) {
      const data = view.state.field(field);
      if (!data.gutterVisible || !data.origins.length) return null;
      const lineInfo = view.state.doc.lineAt(line.from);
      const idx = lineInfo.number - 1;
      const origin = data.origins[idx];
      if (!origin) return null;
      const prev = idx > 0 ? data.origins[idx - 1] : undefined;
      const continued = prev !== undefined && sameBlameRun(prev, origin);
      return new BlameGutterMarker(
        origin,
        continued,
        data.estimated,
        data.path,
        host
      );
    },
    lineMarkerChange(update) {
      return (
        update.docChanged ||
        update.startState.field(field) !== update.state.field(field)
      );
    },
  });

  return [blameDocRevField, field, inlineDecorations, blameGutter];
}

export function dispatchBlameData(
  view: EditorView,
  data: BlameEditorData | null
): void {
  view.dispatch({
    effects: setBlameDataEffect.of(data),
  });
}

export function dispatchBlameGutterVisible(
  view: EditorView,
  visible: boolean
): void {
  view.dispatch({
    effects: setBlameGutterVisibleEffect.of(visible),
  });
}

export function dispatchBlameInlineEnabled(
  view: EditorView,
  enabled: boolean
): void {
  view.dispatch({
    effects: setBlameInlineEnabledEffect.of(enabled),
  });
}
