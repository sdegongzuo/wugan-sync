import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { sleep } from "./cdp.mjs";
import {
  clearNotices,
  closeAllModals,
  runObsidian,
  syncAndWait,
} from "./obsidian-e2e.mjs";

const { values } = parseArgs({
  args: process.argv.slice(2).filter((x) => x !== "--"),
  options: {
    out: { type: "string", default: ".e2e-visual" },
    "skip-build": { type: "boolean" },
  },
});
const out = resolve(values.out);
const shots = [];
const pane = ".wugan-status-view";
const modal = ".modal";
const longName =
  "项目复盘与下一阶段计划-跨设备同步时需要完整显示的超长中文文件名-设计评审会议纪要与行动清单.md";

async function scenario(a, b) {
  await a.bringToFront();
  await a.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 1100,
    deviceScaleFactor: 2,
    mobile: false,
  });
  const command = async (id, page = a) => {
    await page.call((id) => {
      window.app.commands.executeCommandById(`wugan-sync:${id}`);
    }, id);
    await sleep(350);
  };
  const check = async (sel, ...texts) => {
    const content = await a.call(
      (s) => document.querySelector(s)?.textContent,
      sel
    );
    for (const t of texts)
      assert(
        content?.includes(t),
        `${sel} 缺少 ${t} | ${content?.slice(0, 550)}`
      );
  };
  const click = async (sel) =>
    a.call((s) => {
      document.querySelector(s).click();
    }, sel);
  const shot = async (name, title, selector, focus) => {
    await clearNotices(a);
    if (focus)
      await a.call(
        (s) =>
          document
            .querySelector(s)
            .scrollIntoView({ block: "center", behavior: "instant" }),
        focus
      );
    await sleep(220);
    const file = `${name}.png`;
    await a.screenshot(join(out, file), selector);
    shots.push(
      `<figure><figcaption>${title}</figcaption><a href="${file}"><img src="${file}" alt="${title}"></a></figure>`
    );
    console.log("✓", title);
  };
  await a.call(async () => {
    const v = window.app.vault;
    for (const name of ["周报", "草稿", "旧备忘"])
      await v.create(`${name}.md`, name);
  });
  await syncAndWait(a);
  await command("open-status-pane");
  const skipped = async () =>
    a.call(() =>
      Number(
        document
          .querySelector(".wugan-status-view")
          .textContent.match(/已跳过（(\d+)）/)?.[1] ?? 0
      )
    );
  const baseline = await skipped();
  await b.call(async () => {
    await window.app.vault.create("来自另一台设备.md", "远端");
  });
  await syncAndWait(b);
  await command("open-status-pane", b);
  await command("open-sync-status", b);
  await b.call(() => {
    document.querySelector(".modal .wugan-log-clear").click();
  });
  await b.waitFor(
    () =>
      [".modal", ".wugan-status-view"].every((s) =>
        document.querySelector(s)?.textContent.includes("暂无同步记录")
      ),
    [],
    { label: "desktop modal and sidebar log clear" }
  );
  await closeAllModals(b);
  await a.call(async () => {
    const v = window.app.vault;
    await v.modify(v.getAbstractFileByPath("周报.md"), "更新周报");
    await v.rename(v.getAbstractFileByPath("草稿.md"), "定稿.md");
    await v.delete(v.getAbstractFileByPath("旧备忘.md"));
    await v.create("读书笔记.md", "新增");
    await v.create("本机缓存.tmp", "忽略");
  });
  await syncAndWait(a);
  await syncAndWait(a);
  await command("open-sync-status");
  const tags = [
    "↑ 新增",
    "↑ 更新",
    "↑ 重命名",
    "↑ 删除",
    "↓ 新增",
    `未同步 / 已跳过（${baseline + 1}）`,
    "已是最新",
  ];
  await check(modal, ...tags);
  await shot("01-modal", "同步明细与空闲检查", modal);
  await closeAllModals(a);
  await command("open-status-pane");
  await check(pane, ...tags);
  await shot("02-sidebar", "桌面侧边栏与跳过计数", pane);
  await a.call(async (name) => {
    for (let i = 1; i <= 8; i++)
      await window.app.vault.create(
        i === 8 ? name : `会议记录-${i}.md`,
        "记录"
      );
  }, longName);
  await syncAndWait(a);
  const more = `${pane} .wugan-log-more`;
  await check(more, "展开其余 5 项");
  await shot("03-fold", "批量变更折叠", pane, more);
  await click(`${more} summary`);
  await check(`${more}[open]`, "展开其余");
  await shot("04-expand", "批量变更展开", pane, more);
  for (let i = 1; i <= 18; i++) {
    await a.call(async (n) => {
      await window.app.vault.create(`工作日志-${n}.md`, "记录");
    }, i);
    await syncAndWait(a);
  }
  await a.call(async () => {
    const p = window.app.plugins;
    await p.disablePlugin("wugan-sync");
    await p.enablePlugin("wugan-sync");
  });
  await command("open-status-pane");
  const load = `${pane} .wugan-log-load-more`;
  await check(load, "显示更多");
  await check(pane, "清空", "工作日志-18.md");
  await shot("05-page", "重载后的首屏分页", pane, load);
  await click(load);
  await check(pane, ...tags.slice(0, 5), longName);
  await shot(
    "06-history",
    "加载更多后的早期同步记录",
    pane,
    `${pane} .wugan-log-entry:last-child`
  );
  await a.call(async (name) => {
    await window.app.vault.modify(
      window.app.vault.getAbstractFileByPath(name),
      "修改"
    );
  }, longName);
  await syncAndWait(a);
  await a.emulateMobile();
  await a.waitFor(
    () =>
      window.app?.workspace?.layoutReady &&
      !!window.app.commands.commands["wugan-sync:open-status-pane"],
    [],
    { label: "mobile plugin" }
  );
  await sleep(700);
  await command("open-status-pane");
  await a.waitFor(
    (s, name) => {
      const el = document.querySelector(s);
      return el?.textContent === name && el.getBoundingClientRect().width > 0;
    },
    [`${pane} .wugan-log-change-path`, longName],
    { label: "mobile recent activity" }
  );
  await a.call((s) => {
    document.querySelector(s).scrollTop = 0;
  }, pane);
  await shot("07-mobile", "手机竖屏状态页");
  const overflow = await a.call((s) => {
    const el = document.querySelector(s);
    return el.scrollWidth > el.clientWidth + 1;
  }, `${pane} .wugan-log-change-path`);
  await shot(
    "08-mobile-log",
    "手机最近动态与长路径",
    undefined,
    `${pane} .wugan-log-change-path`
  );
  assert(!overflow, "手机长路径超出可用宽度，请查看第 8 张截图");
  await click(`${pane} .wugan-log-clear`);
  await check(pane, "暂无同步记录");
  await shot("09-clear", "清空记录", undefined, `${pane} .wugan-log-header`);
  assert.deepEqual([...a.exceptions, ...b.exceptions], []);
}
await mkdir(out, { recursive: true });
await runObsidian({ scenario, settings: { ignoreSuffixes: [".tmp"] } });
await writeFile(
  join(out, "index.html"),
  `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>无感同步 · 视觉验收</title>
<style>body{background:#f1f4f8;color:#192f45;font:16px system-ui;margin:4vw}main{display:flex;gap:24px;flex-wrap:wrap}figure{margin:0}figcaption{padding:12px 0;font-weight:600}img{max-width:90vw;max-height:80vh;box-shadow:0 3px 15px #192f4520}</style>
<h1>无感同步 · 视觉验收</h1><p>桌面与手机竖屏模拟 · 点击查看原图</p><main>${shots.join("")}</main></html>`
);
console.log(join(out, "index.html"));
