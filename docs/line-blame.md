# 行级设备归属（Line Blame）设计（v2 定稿）

> 状态：**已实现（Phase 0–3 全部落地，`recordLineBlame` 默认开启写入）**。本文定义行级设备归属的完整架构、协议演进与实施计划。
>
> 演进说明：v1 曾设计为“独立异步 `blame/` 侧车 + 黑盒后处理 + 静态只读侧边栏”。经源码逐条复核与第一性原理评审，v2 升级为 **Commit 内嵌紧凑归属（0 额外云端请求、0 热接力断链）+ 第 6 张按需 IDB 表 `blame` + Provenance-aware 合并器 + Patience Diff + CodeMirror 6 原位只读扩展**。实现 Phase 1 时须同步更新 §9.3 所列协议与工程约定项。

---

## 1. 背景、目标与边界

### 1.1 现状与不足

- `HistoryModal`（`src/ui/history-modal.ts`）已支持查看单篇笔记的云端历史列表（时间、操作类型、设备昵称、`#seq`、大小），并提供「全文预览」「与当前版对比」「与上一版对比」三个标签页。
- `pathHistory`（`src/sync/history.ts`）按因果顺序折叠 commit，并通过 `owner`/`lastOwner` identity 链跨 `rename` 追踪文件生命周期。
- 局限：只能知道**哪个设备发布了某个整文件版本**，无法在日常编辑或查看历史时直接得知「每一行最后是哪台设备、在什么时候、以什么方式写入的」。

### 1.2 核心目标

1. **原位无感查看 + 历史精准溯源**：在当前笔记的 CodeMirror 6 编辑器内即可原位查看每行归属（光标行尾轻提示 + 一键切换只读 Gutter 色条），点击直跳对应云端历史版本；`HistoryModal` 同步支持任意历史版本的逐行归属查看。
2. **归属精确且诚实**：
   - 普通编辑归实际修改设备；
   - 自动合并由合并器原位产出每行精确出处（不靠事后猜），新拼出的行如实标注合并设备改写；
   - 历史恢复（覆盖或副本）保留原版作者；
   - 跨纪元行保留原纪元信息，无法归属的老历史显式标「推算」或「未知」。
3. **零云端写放大、零热接力断链、离线可用**：
   - 每次推送 commit 新增 **0 次远端 PUT、0 次额外碎片对象**；
   - 查看当前笔记归属 **0 次网络请求、0ms 秒开、完全离线可用**；
   - 跨设备快速接力或离线连续编辑 **永不断链**。
4. **绝不干扰正文同步与编辑安全**：
   - 归属计算/校验异常自动降级跳过，绝不阻塞正文 commit、head、admission 与冲突处理；
   - 编辑器扩展严格只读（纯视图层装饰），绝不向文档插入字符、绝不修改正文、绝不干扰 IME 组合。

### 1.3 非目标与硬边界

- 不引入 git 二进制或 `isomorphic-git`；`src/` 严禁引入任何 Node.js / Electron 专属 API。
- 精确单位是**设备**而非自然人；同一台设备上多人操作或外部编辑器修改被扫描后，归属均为本机 `deviceId`。
- **信任模型**：全库共享对称密钥、无每设备非对称签名私钥，因此行归属与 `commit.deviceId` 同源，属于**可信设备间的自报声明**，不能防已持库密钥的恶意设备伪造作者；UI 与文档不得宣称密码学不可抵赖证明。
- UI 严禁直接赋值 `el.style.*`（统一使用 CSS 类、`setCssProps` 或 `setCssStyles`）；严禁正则 lookbehind。

---

## 2. 核心架构决策与取舍（AAA 方案）

### 2.1 为什么将归属直接内嵌进 `Commit`，而非独立 `blame/` 异步侧车

v1 的独立异步侧车（`blame/<deviceId>/<seq12>.json.gz.enc`）虽然零改动旧 schema，但存在三个无法消除的架构硬伤：

1. **跨端热接力竞态断链**：侧车异步晚于 Commit/Head 上传，而无感同步主打“切回设备 500ms 看到最新并继续写”。对端拉到新 commit 立刻改字推送时，上游侧车可能仍未上传完（404）或本地未缓存，导致归属链频繁断裂。
2. **+33% 云端写放大与碎片对象翻倍**：在“停笔 600ms 即推”的高频小提交模型下，每次保存多 1 次 PUT，且一年新增数万个侧车碎片对象，推高对象存储请求费与 List 开销。
3. **重型异步状态机债**：需要维护 `blame:pending` 持久化队列、指数退避重试、409 回读验签、队列淘汰、`epoch-sweep` 清扫白名单与 `gc-manager` 存储统计改造。

**v2 决策（A）**：将紧凑 RLE 归属作为可选字段 `blame?: CommitBlame` **直接内嵌进 `Commit`**（已是 gzip + AES-GCM 加密对象，上限 512 KiB；单篇常规笔记 RLE 经 gzip 压缩仅约 **150–400 字节**）。

- **原子一致性**：Commit 与归属同生同灭；Outbox 取消/重建/复用 `seq` 时随 `freeze()` 天然同步，彻底消除 404 断链、异步补传队列与 GC/清扫改造。
- **平滑兼容演进**：遵循 `docs/design.md` §5 规则 3，走极轻量的两步升级（Release A 仅放宽读端与导出 CLI 接受可选 `blame` 字段；全端升至 Release A+ 后，Release B 开启写入）。
- **`rename` 零字节优化**：引入 `contentCommit`（追踪最后修改正文内容的 commit，纯 `rename` 不推进 `contentCommit`），纯 `rename` 在 `Commit.blame` 中写 **0 字节**，连续重命名 100 次依然 O(1) 读取。

### 2.2 为什么新增第 6 张 IDB 表 `blame`，而非在 `meta` 手搓索引或塞进 `files` 表

- 源码核实：`src/local/state-store.ts:1338` 启动时会对 `files` 表执行 `getAll()` **全量加载进内存**。若把全库归属塞进 `files` 行，大库（1–3 万篇笔记）会平白增加 5–15 MB 启动常驻内存与序列化负担。
- 若为了死守 5 张表而在 `meta` 杂物表里手搓 3 套带二级索引的 KV 分区，则会引入索引与数据孤儿不一致、并发 RMW 竞争和冗余管理代码。
- **v2 决策（A）**：在 `StateStore`（`wugan-sync-${appId}`）中升级 IDB schema 新增第 6 张轻量表 `blame`，**严格按需按键读写，启动时绝不 `getAll()`**（0 启动耗时、0 闲时内存）。全库 3000 篇笔记的当前紧凑归属总计仅约 **600 KB**，常驻本地后实现当前笔记 **0 请求秒开、完全离线可用、离线连续编辑不断链**，且与 `files`/`seen`/`outbox` 在同一原生 IDB 事务内原子落账。
- 实现 Phase 1 时同步修订 `AGENTS.md` 第 6 条（5 张表 → 6 张表，注明 `blame` 表按需读写）。

### 2.3 为什么在 `conflict-resolver.ts` 原位产出 Provenance，而非黑盒后处理猜归属

- 源码核实：`src/sync/conflict-resolver.ts` 的 `mergeFrontmatter + mergeBody` 共约 180 行，且 `node-diff3@4.0.0` 已直接导出 `diff3MergeRegions`（自带精确 6 下标 `aIndex/aLength/oIndex/oLength/bIndex/bLength` 与 `stable`）。
- 脱离 3-way 块边界、用全局 2-way `diffIndices` 事后“优先匹配 local 再匹配 remote”会在重复行、空行、代码块围栏、列表项和并发追加场景下系统性错归。
- **v2 决策**：在 `conflict-resolver.ts` 内部实现 `mergeTextWithProvenance(local, base, remote, order)`，在合并当下直接记录每一行的精确来源（`local[i]` / `remote[j]` / `base[k]` / `merged`）；对外 `mergeText(...)` 保持签名不变，直接转发 `return mergeTextWithProvenance(...)?.text`。通过全量既有单测 + 1000 组随机 fuzz 测试逐字节锁死正文 100% 零差异。

### 2.4 为什么用 Patience Diff 替代朴素 LCS `diffIndices`

- Markdown 充满高频重复行（空行、`---`、` ``` `、`- [ ]`、`>`、`## `）。传统 LCS 极易把新增段落中的空行/围栏错位对齐到旧段落，单靠“夹心空行保护”治标不治本。
- **v2 决策**：使用纯 TypeScript 实现 **Patience Diff**（`src/core/patience-diff.ts`，约 90 行、零外部依赖）。优先锁定两版中**唯一出现**的相同行作为锚点，再在锚点区间递归匹配，仅对无唯一行的局部片段回退 LCS。与 `git blame` 同源，从根源消灭 Markdown 行归属漂移。

### 2.5 为什么主入口采用 CodeMirror 6 原位只读扩展，而非割裂的纯文本侧栏

- Obsidian 桌面端与移动端均为原生 CodeMirror 6，官方 `registerEditorExtension` 支持纯视图层 `StateField` + `gutter()` + `Decoration.widget`。
- 在不修改任何文档字节、绝不干扰 IME 的前提下，用户可以在**正在阅读和编辑的同一份 Markdown 文档里**看到行级来源，且打字时通过 CM6 `tr.changes` 原生 O(变动行数) 实时偏移归属、即时标注「本机（未保存）」。
- 配合 `HistoryModal` 第 4 标签（查看历史版本归属与一键跳转）及 Reading View 降级 Modal，覆盖全部桌面与移动端场景。

---

## 3. 源码现状与关键约束核对

- **`Commit` 构造与 `freeze()`**（`src/sync/outbox.ts:170-191, 406-413, 1277`）：
  - `seq = (seen[deviceId] ?? 0) + 1`（admission 激活时取 `Math.max(seen[deviceId] ?? 0, admSeq) + 1`）。
  - `freeze(engine, row, ops)` 在 `BlobsUploaded` 阶段将 `Commit` 序列化加密为 `row.commitBytes` 并持久化 `row.commitBytesSha256`。未发出的 Outbox 行若被取消（如 `outbox.ts:1365`）并重建，会重新 `freeze()`。内嵌 `Commit.blame` 在 `freeze()` 时一并冻结，天然与 `seq` 复用语义完全一致。
  - `outbox.ts:1277` 在上传单块 `.md` 时已直接持有明文 `source` 并写入 `textBaseCache`。
- **逻辑归约**（`src/sync/logical-reduce.ts:27-79`、`src/sync/protocol.ts:79-93`）：
  - `applyLogicalOps` 统一驱动常规拉取、本地提交落账（`updates()`）与认证树归约。扩展 `LogicalFileRow` 增加可选 `contentCommit` 后，`put` 同时更新 `lastCommit` 与 `contentCommit`，`rename` 只更新 `lastCommit`、保留 `prev.contentCommit`。
- **自动合并与跨纪元合并**（`src/sync/apply.ts:1940-2055`、`src/sync/engine-join.ts:1600-1655`）：
  - 全仓唯二调用 `mergeText` 的位置。`apply.ts` 合并产出与远端不同时写盘并加入 `dirtyPaths`，`state.files` 更新为远端 `op.blob`，`cacheMd` 缓存远端 `incoming`；`engine-join.ts` 写入 `plan.intent = 'replay-put'` 与 `plannedBytesInlineBase64`。
- **冲突裁决与历史恢复**（`src/sync/conflicts.ts`、`src/sync/history.ts:410-475`）：
  - 裁决支持 `keep-current`、`take-other`、`concat`、`custom`、`save-copy`；历史恢复支持 `overwrite` 与 `copy`。
- **快照冷启动**（`src/sync/snapshot-manager.ts:25-56`）：
  - `SnapshotSchema` 的 `row` 记录每文件 `path/blob/mtimeMs/lastCommit`，可选扩展 `contentCommit`。
- **导出 CLI**（`tools/export-cli.mjs`、`tools/export.ts`）：
  - 复用 `src/core/schema.ts` 的 `Commit` 解析，两步升级 Release A 须同步发版并覆盖 `pnpm test:e2e:http`。
- **esbuild 打包边界**（`esbuild.config.mjs:16`）：
  - 当前 `external` 尚未包含 `@codemirror/state`、`@codemirror/view`。实现 Phase 4 时**必须将其加入 `external`**（`devDependencies` 仅用于类型检查），运行时 100% 复用 Obsidian 宿主内置 CM6，零体积增量、避免双实例冲突。

---

## 4. 远端数据模型与两步协议演进

### 4.1 `Commit.blame` Schema（`src/core/blame.ts`，零 Obsidian 依赖）

内嵌于 `Commit` 顶层可选字段 `blame?: CommitBlame`（不改变 `Commit.formatVersion: 1`，不新增 `MetadataType`，不新增远端目录前缀）：

```ts
import * as v from "valibot";

// flag:
// 0 = 普通编辑 (默认，元组可省略)
// 1 = 自动合并新拼/改写 (m)
// 2 = 人工冲突裁决改写 (r)
// 3 = 跨纪元继承 (e，携带 epochIdx)
// 4 = 早期历史 / 超长历史折叠 / 未知 (u)
export type CompactOrigin =
  | [devIdx: number, seq: number, tsSec: number]
  | [devIdx: number, seq: number, tsSec: number, flag: number]
  | [devIdx: number, seq: number, tsSec: number, flag: number, mbDevIdx: number]
  | [
      devIdx: number,
      seq: number,
      tsSec: number,
      flag: number,
      mbDevIdx: number,
      epochIdx: number,
    ];
// 约定：
// - seq === 0 仅允许存在于本地未提交暂存（staged/内存），序列化进 Commit.blame 前必须回填，禁止持久化 #0 死链。
// - flag === 3 时 epochIdx 指向 epochs 数组，值 "1" 表示纪元 1，其余为具体 epochId。
// - flag === 4（早期/折叠未知）时允许 devIdx = -1, seq = 0, tsSec = 0（唯一例外，明确代表未知源）。

export const FileBlameRunsSchema = v.strictObject({
  lineCount: v.pipe(
    v.number(),
    v.safeInteger(),
    v.minValue(0),
    v.maxValue(10000)
  ),
  runs: v.array(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  // 扁平游程: [count0, originIdx0, count1, originIdx1, ...]
});

export const CommitBlameSchema = v.strictObject({
  v: v.literal(1),
  devs: v.array(v.string()), // 去重 deviceId 字典
  epochs: v.optional(v.array(v.string())),
  origins: v.array(v.unknown()), // 实现时用严格 CompactOrigin 元组 Valibot schema
  files: v.record(v.string(), FileBlameRunsSchema), // key 为 NFC 规范化 path
});
```

### 4.2 强校验不变量与体积护栏

由于 `Commit.blame` 位于同一份 AEAD 加密 `Commit` 载荷内，`vaultId`、`epochId`、`deviceId`、`seq`、`createdAtMs` 及每个文件的 `blobId`/`plainSha256` 已由同一信封原子绑定，无需在 `blame` 内重复存储。解密 `Commit` 时须强校验：

1. `blame.files` 中的每个 `path` 必须存在于同一 `Commit.ops` 的 `kind === "put"` 中（纯 `rename`/`delete` 不写入 `blame.files`）；
2. `devs`、`epochs`、`origins` 所有下标不越界；`flag` 合法；非 `flag === 4` 的条目 `seq >= 1` 且 `devIdx >= 0`；
3. 每个文件的 `runs.length` 为偶数，所有 `count > 0`，且 `sum(count) === lineCount`；
4. 渲染或继承某篇笔记时，必须校验 `splitLines(text).length === entry.lineCount`，不一致则视该篇归属不可用并安全降级，**绝不越界或错位渲染**。

**过滤、折叠与体积预算**：

- **纳入条件**：纯文本扩展名白名单（默认 `.md`，可扩展配置）、`plainSize <= 1 MiB` 且 `lineCount <= 10000`。二进制与超限文件自动跳过。
- **超长历史优雅折叠**：单篇笔记 `origins` 上限 **1024** 条。若长期日记/日志类文件触达上限，**绝不整篇丢弃**，而是将最老的一批 origin 合并折叠为 1 条 `flag = 4`（早期历史）记录，保证最近约 1000 次编辑的精确归属永久可用。
- **单 Commit 体积预算**：`JSON.stringify(commit.blame)` 预算上限 **64 KiB**（gzip 后通常 `< 12 KiB`，确保整份 Commit 远低于 512 KiB 硬上限）。若单次大批量提交超预算，按单篇 `runs.length`（碎度）从高到低剔除最碎文件条目；被剔除路径在 `blame.files` 中缺省，不影响任何正文 `ops`。

### 4.3 `contentCommit` 与 `rename` 零字节协议

- `LogicalFileRow` / 本地 `FileRow` / `Snapshot` 行增加可选字段 `contentCommit?: { deviceId: string; seq: number; createdAtMs?: number }`。
- 归约规则（`src/sync/logical-reduce.ts`）：
  - `op.kind === "put"`：`lastCommit = commitMeta`，`contentCommit = commitMeta`；
  - `op.kind === "rename"`：`lastCommit = commitMeta`，`contentCommit = prev.contentCommit ?? prev.lastCommit`。
- 读取有效内容 commit 坐标统一用辅助函数 `effectiveContentCommit(row) = row.contentCommit ?? row.lastCommit`。
- **收益**：纯 `rename` 时 `Commit.blame` 写 0 字节；本地 `state.commit` 直接把 `blame` 表的 `cur:<from>` 迁至 `cur:<to>`；快照冷启动后按 `contentCommit` 一次 GET 直达最近正文 commit，连续 rename 100 次仍为 O(1)。

### 4.4 两步平滑协议演进（遵循 `docs/design.md` §5 规则 3）

1. **Release A（只读过渡版，不写入）**：
   - `Commit`（`src/core/schema.ts`）放宽为接受可选 `blame?: CommitBlameSchema`；`SnapshotSchema` 行接受可选 `contentCommit`。
   - 导出工具（`tools/export-cli.mjs` / `tools/export.ts`）同步发版，通过插件与导出 CLI 互读 E2E 测试（`pnpm test:e2e:http`）。
   - 该版本**不写入** `Commit.blame` 与 `Snapshot.contentCommit`，仅具备完整读取与校验能力。
2. **Release B（正式启用写入）**：
   - 用户全端更新至 Release A+ 后发布，默认开启 `Settings.recordLineBlame = true`，开始写入 `Commit.blame` 与 `Snapshot.contentCommit`。
   - 设置开关关闭时仅停止写入新的 `Commit.blame` 与 `staged`，保留读取和展示已有归属的能力。

---

## 5. 行归属计算语义

### 5.1 统一切行不变量

- `normalizeEol(text)` 与 `conflict-resolver.ts:16-17` 一致（`\r\n` → `\n`）。
- 统一切行函数 `splitLines(text) = normalizeEol(text).split("\n")`。
- 该定义与 CodeMirror 6 的 `doc.lines` 严格一致（空文档 1 行 `[""]`、`"a\n"` 2 行 `["a", ""]`），三端（归属计算、Schema `lineCount`、CM6 Gutter）共用同一行号基准。纯 CRLF/LF 转换不改变归属。

### 5.2 普通编辑：Patience Diff（`src/core/patience-diff.ts`）

输入：`baseText`、`baseOrigins`（长度等于 `splitLines(baseText).length`）、`nextText` 与当前 origin。

1. **唯一行锚点阶段**：统计 `baseLines[a0..a1)` 与 `nextLines[b0..b1)` 中各自恰好出现 **1 次**的共同行，按在 `nextLines` 中的位置求最长递增子序列（LIS），得到高置信度锚点对 `(ai, bi)`；
2. **递归细分阶段**：对每对相邻锚点之间的子区间递归执行步骤 1；
3. **局部回退阶段**：当某子区间内不再存在唯一共同行时，先剥离公共前后缀，再对剩余小块使用 Myers/LCS 局部对齐；
4. **归属继承规则**：
   - 锚点及对齐未变行 → 1:1 继承 `baseOrigins[ai]`；
   - 新增/修改行（含单字修改）→ 归当前 commit `(deviceId, seq, createdAtSec)`，`flag = 0`；
   - 移动/复制粘贴 → 诚实记为「旧处删除 + 当前设备在新处写入」，不做跨全文搬运猜测。

### 5.3 自动合并：Provenance-aware `mergeTextWithProvenance`

在 `src/sync/conflict-resolver.ts` 中新增内部核心并返回 `{ text: string; sources: MergedLineSource[] } | undefined`（`mergeText` 为单行薄封装）：

```ts
export type MergedLineSource =
  | { kind: "local"; line: number }
  | { kind: "remote"; line: number }
  | { kind: "base"; line: number }
  | { kind: "merged" };
```

- **Body 合并（`mergeBodyWithProvenance`）**：
  - 基于 `diff3MergeRegions(a, o, b)` 的精确下标循环（保持与 `diff3Merge` 完全一致的 `excludeFalseConflicts` 判定与逻辑）：
    - `stable: true`：若 `a == o` 取 `remote` 对应下标；若 `b == o` 取 `local` 对应下标；若 `a == b == o` 取 `local` 对应下标（保持已有归属）；若 `a == b != o`（双端改为完全相同文本）按 `orderPair` 确定性选胜出方下标；
    - `stable: false`：
      - `trimCommonLines` 切出的 `prefix` / `suffix` 精确映射 `o`（或 `a`）下标；
      - 并发纯追加 `[first, second]`：`first` 与 `second` 逐行分别映射对应分支的精确下标；
      - `refine`（句/词级）与 `disjointCharMerge` 新拼出的行：精确标记 `{ kind: "merged" }`（`flag = 1`）。
- **Frontmatter 合并（`mergeFrontmatterWithProvenance`）**：
  - `parseYaml` 为每个字段记录其在 `head` 中的源行号区间 `[startLine, endLine)`；
  - 字段级未改/单边修改直接映射 `local` 或 `remote` 对应源行号；
  - `mergeLists` 合并列表字段时：保留的 `o`/`a`/`b` 列表项在 `block` 风格下精确映射原行号，重排格式变化或 `inline` 拼接行标记 `{ kind: "merged" }`（`flag = 1`）；首尾 `---` 分隔线沿用 `local` 原行号。
- **组合归属向量（`resolveMergedOrigins`）**：
  - 输入：`sources`、`localOrigins`（本地未提交脏编辑先基于 `cur:<path>` 与 `textBaseCache` 用 Patience Diff 标 `seq = 0` 哨兵）、`remoteOrigins`（直接取自刚拉取的远端 `c.blame?.files[path]`）、`baseOrigins` 与本机设备信息；
  - 输出与 `mergedText` 行数严格相等的归属向量；若任何长度不变量校验失败，仅丢弃归属（返回 `undefined`），**绝不影响合并正文写盘**。

### 5.4 冲突裁决、历史恢复与跨纪元 Join

- **人工冲突裁决（`src/sync/conflicts.ts`）**：
  - `keep-current` / `take-other`：直接继承所选分支的归属向量写入 `staged:<path>`；
  - `concat`：保留双方各自归属，拼接分隔行标 `flag = 2`（裁决设备）；
  - `custom`：以主分支文本 + 归属为基线，对用户手改文本做 Patience `diffBlame`，手改行标 `flag = 2`。
- **历史恢复（`restoreVersion`，`src/sync/history.ts`）**：
  - **`overwrite` 与 `copy` 模式统一支持**：恢复前尽力获取目标版本 V 所在 commit 的归属（先查本地缓存，未命中则读该 commit，最多 1 次 GET 且带短超时；缺失或失败**绝不阻塞恢复**）。
  - 命中后将 V 的归属 + `textGz` 写入 `staged:<targetPath>`；紧随其后的 `engine.push`（或用户二次编辑后的 push）自动保留原版作者，仅将二次手改行归本机。
- **跨纪元 Join（`src/sync/engine-join.ts`）与切钥认证根快照（`src/sync/epoch-cutover.ts`）**：
  - 切钥构建新纪元认证根快照时，在旧纪元上下文中逐篇校验 `.md` 精确归属（严格拒用 `estimated` 推算，核验 `plainSha256` 与 `lineCount`），转换为完全自包含、不依赖任何退役密钥或旧 `BlobRef` 的跨纪元条目：`flag = 3` + 原纪元标识 `epoch`（纪元 1 为 `"1"`，纪元 2+ 为 `fromEpochId`；已有 `flag = 3` 保留原 `epoch`，`flag = 4` 保留 `flag = 4`）。
  - 认证根快照顶层可选字段 `Snapshot.blame` 复用 `Commit.blame` 紧凑格式与共享预算校验（`JSON ≤ 64 KiB`、单篇引用去重 origin `≤ 1024`、key 均属于 `snapshot.files`，不改变 `filesManifestSha256`）；超出预算的按碎度裁剪，未纳入文件诚实降级未知。读端校验与合法正文解耦，异常 `blame` 安全丢弃不阻塞快照加载或正文同步。
  - 切钥本机、`ensureEpochRootApplied`（fresh 新设备）与 `commitEpochJoin`（干净 join）在清除旧 `blame` 表后，同一事务将 `snapshot.blame` 中校验匹配的条目写入新纪元 `cur:<path>`（保留 `flag = 3` + 原纪元标识），确保彻底清除旧纪元远端对象后三条路线均可准确还原归属。
  - 合并分支同样调用 `mergeTextWithProvenance`；
  - 来自新纪元 R 的行继承 R 归属；来自本地 L / 旧纪元基线 P 且可读到原归属的行保留原 `deviceId` 与旧 `seq`，标 `flag = 3` 并在 `epochs` 中记录原纪元（`"1"` 表示纪元 1）；
  - 旧纪元归属不可读的行标 `flag = 4`（早期/未知），**绝不伪造成执行 join 的本机原创**。

### 5.5 统一用户语义文案

UI 统一说明：**「每行内容的来源设备（最后编辑该行的设备；恢复历史版本时保留原版作者；自动合并新拼出的行标注为合并设备改写）」**。

---

## 6. 本地存储（第 6 张表 `blame`）与写端原子闭环

### 6.1 第 6 张 IDB 表设计（`src/local/state-store.ts`）

- 归属隔离在现有按 `app.appId` 隔离的 IndexedDB 库 `wugan-sync-${appId}` 内，schema 版本 `+1`，在 `onupgradeneeded` 中创建对象存储 `blame`（key 为字符串，值结构紧凑）。
- **核心红线**：`StateStore.open()` 启动时**绝不对 `blame` 表执行 `getAll()`**，彻底保证 0 启动耗时、0 闲时内存占用。
- 三类前缀分区：

| 前缀                                 | 含义                                 | 内容                                                       | 容量与生命周期策略                                                                                    |
| :----------------------------------- | :----------------------------------- | :--------------------------------------------------------- | :---------------------------------------------------------------------------------------------------- |
| `cur:<path>`                         | 当前已同步文件的最新归属             | `{ blobSha256, contentCommit, blame: CompactFileBlame }`   | 随 `state.commit` 与 `files` 表同事务原子增/改/迁/删；全库 3000 篇约 600 KB，不设低条数淘汰（防断链） |
| `staged:<path>`                      | 合并/裁决/恢复写盘待 push 的暂存归属 | `{ plainSha256, blame, textGz?: Uint8Array, updatedAtMs }` | 单条 ≤ 128 KiB（超限时省去 `textGz`），push 落账同事务删除；最多保留 32 条防僵尸累积                  |
| `hist:<epochKey>:<deviceId>:<seq12>` | 历史版本查看 / 按需推算的只读缓存    | `{ blame, estimated?, usedAtMs, size }`                    | 独立 LRU，上限 32 条或 2 MiB，纯读加速                                                                |

- 另设 L1 内存 LRU（`WeakMap<SyncEngine, ...>`，上限 128 条或 4 MiB），切库、锁定或卸载插件时随 `SyncEngine` 回收。

### 6.2 拉取（`apply.ts`）与快照冷启动的本地落账

- **常规拉取 `put`（无冲突）**：若远端 commit 含 `c.blame?.files[path]`，随 `applyCommit` 的 `state.commit` 同事务写入 `cur:<path>`；若远端 commit 缺省（老版本或超限跳过），删除旧的陈旧 `cur:<path>`（防止陈旧归属错配新正文）。
- **常规拉取 `rename`**：同事务原子将 `cur:<from>` 搬迁至 `cur:<to>`（0 网络、0 计算）。
- **常规拉取 `delete`**：同事务删除 `cur:<path>` 与 `staged:<path>`。
- **自动合并成功（写盘并入 `dirtyPaths`）**：同事务写入 `cur:<path>`（若远端有，反映已落盘前的远端基线）及 `staged:<path>`（保存合并归属与 `textGz`）。
- **快照冷启动**：冷启动后 `blame` 表为空；首次打开或首次编辑某篇笔记时，根据 `effectiveContentCommit(row)` 懒加载 1 次对应 commit，将其 `blame` 写入 `cur:<path>` 后永久本地命中。

### 6.3 推送（`outbox.ts`）在 `freeze()` 时原子内嵌

1. **计算时机前置到 `freeze()`（而非 `state.commit` 末尾）**：
   - 在 `outbox.ts` 上传/冻结阶段，所有 `.md` 文本的明文 `source` 已在内存中（`sources` 数组或 `textBaseCache`）；对于 `BlobsUploaded` 崩溃恢复场景，优先读 `textBaseCache`，其次仅当 `sha256(disk) === op.blob.plainSha256` 才读磁盘，均不可得则安全跳过该篇内嵌归属（绝不拿错配文本计算、绝不额外阻塞拉取）。
2. **基线解析顺序**：
   - 若存在 `staged:<path>`：
     - `actualPlainSha256 === staged.plainSha256` → 直接采用 `staged.blame`；
     - sha 不等且 `staged.textGz` 存在 → 解压 `staged.textGz`，以其 + `staged.blame` 为基线做 Patience `diffBlame` 叠加二次编辑；
     - sha 不等且无 `textGz` → 退回 `cur:<path>` + `baseText` 做普通 `diffBlame`。
   - 否则读取 `cur:<path>`（验证其 `blobSha256 === op.baseBlob?.plainSha256`）：
     - 命中且 `baseText` 在 `textBaseCache` 可得 → Patience `diffBlame` 继承；
     - 未命中（如快照冷启动后首次修改且尚未查看过该笔记）→ 尝试带短超时（≤ 2s）读 1 次 `effectiveContentCommit(prior)` commit 取基线，失败或无记录则对新文件全行归当前 commit（或对老文件跳过内嵌，不阻塞同步）。
3. **哨兵回填与打包**：
   - 将所有 `seq === 0 && dev === selfDeviceId` 哨兵统一回填为 `(selfDeviceId, row.seq, Math.floor(row.createdAtMs / 1000))`；
   - 按 §4.2 执行超长 origin 折叠（≤ 1024）与整 commit 64 KiB 体积预算裁剪，写入 `Commit.blame` 并随 `freeze()` 加密冻结。
4. **最终 `state.commit`（`outbox.ts:1572`）原子落账**：
   - 同事务写入本次 `put` 文件的最新 `cur:<path>`，搬迁 `rename` 的 `cur:<from> → cur:<to>`，删除 `delete` 的 `cur:<path>`，并清理已消费的 `staged:<path>`。
   - **彻底无需任何 commit 后异步上传、重试、409 验签或定时补传。**

---

## 7. 读取、CodeMirror 6 原位体验与老历史按需推算

### 7.1 读取链路

1. **当前笔记**：
   - L1 内存 LRU → IDB `blame` 表 `cur:<path>`（命中率 ~99%，0 网络请求，0ms 响应）；
   - 未命中（如快照冷启动后首次查看）→ 按 `effectiveContentCommit(row)` 发起 **1 次 commit GET** 读取 `c.blame?.files[path]` 并写入 `cur:<path>`；
   - 若该文件已有 `staged:<path>` 且与磁盘一致，直接叠加展示；若磁盘存在未同步编辑（`sha256` 不同或编辑器内有未保存修改），内存中以已同步文本 + 归属为基线做 Patience `diffBlame`（打开时一次），编辑过程中由 CM6 `tr.changes` 增量维护，标为「本机（未同步 / 未保存）」。
2. **历史版本（`HistoryModal`）**：
   - 直接读取该 `HistoryVersion` 对应 commit（`HistoryModal` 的 `indexCaches` 已缓存 `IndexedCommit`，或按需 GET 1 次）中的 `blame.files[path]`；
   - 若目标版本为 `rename`，沿 `pathHistory` 向前定位同一 identity 最近一个 `put` 版本的 `blame`（0 额外计算）。

### 7.2 CodeMirror 6 原位只读扩展（`src/ui/blame-cm-extension.ts`）

- **打包配置**：`esbuild.config.mjs` 的 `external` 增加 `"@codemirror/state"` 与 `"@codemirror/view"`，`package.json` 仅在 `devDependencies` 添加对应类型包，0 打包体积增加。
- **零文档改动 & 零 IME 干扰红线**：
  - 仅使用 CM6 `StateField`、`StateEffect`、`gutter()` 与 `Decoration.widget`（`side: 1` 行尾只读 widget）；
  - 绝不触发文档 `changes`，绝不拦截键盘与 IME `compositionstart/compositionend` 事件。
- **实时行号映射（`tr.docChanged`）**：
  - 在 `StateField.update(state, tr)` 中，当 `tr.docChanged` 时通过 `tr.changes.iterChanges` 精确定位改动起止行：未受影响的行直接平移原归属，被修改或新插入的行即时标记为「本机（未保存）」，复杂度 O(变动行数)，打字零卡顿；
  - 同步完成事件触发时，通过 `StateEffect` 刷新最新已同步基线归属，无缝过渡。
- **两种互补形态**：
  1. **当前行行尾淡色提示（Inline Current-Line Blame）**：设置可开关，光标所在行行尾渲染极淡的只读标签（如 `iPad Pro · 3天前` 或 `本机 · 未保存`），桌面端与移动端均不挤占正文字宽。
  2. **原位左侧只读 Gutter（一键开关）**：命令面板 / 编辑器标题栏菜单 / 文件右键菜单「切换行级设备归属」开关；
     - 桌面端显示：设备柔和色条（稳定哈希映射 CSS 变量色板）+ 短昵称 + `MM-DD` + 状态角标（`合` 自动合并 / `裁` 人工裁决 / `跨` 跨纪元 / `~` 推算）；连续同 `(deviceId, seq, flag)` 行仅首行显示文字，其余行保留连续色条；
     - 移动端窄屏自适应：收窄为紧凑色条 + 极短设备缩写/首字；
     - 悬停（桌面）或点击（移动）弹出轻量详情 Popover：完整设备昵称（复用 `devices.ts` 的 `loadDeviceLabeler`）、`#短ID`、`YYYY-MM-DD HH:mm:ss`、`#seq`、§5.5 来源说明，以及「查看此版本历史」按钮。
- **Reading View 降级**：在纯阅读视图触发命令时，提供只读 Blame Modal 兜底（或引导切换至实时预览/源码视图）。

### 7.3 `HistoryModal` 第 4 标签与定位跳转

- 在 `src/ui/history-modal.ts` 现有「全文预览」「与当前版对比」「与上一版对比」旁新增第 4 标签「**行级归属**」，复用共享渲染器 `src/ui/blame-renderer.ts`（带长列表分片/截断保护，避免万行文档 DOM 卡顿）。
- 扩展 `HistoryModal` 构造函数增加可选参数：

  ```ts
  options?: {
    initialTarget?: { deviceId: string; seq: number };
    initialTab?: "preview" | "diff-current" | "diff-prev" | "blame";
  }
  ```

  `onOpen` 渲染列表后若 `initialTarget` 命中，自动滚动到可视区、高亮并激活目标标签页。
- 同纪元行点击可直跳对应版本；`flag === 3`（跨纪元）与 `flag === 4`（早期/未知）行禁用跳转并说明原因。
- 全套样式严格遵循 CSS 类 / `setCssProps` / `setCssStyles`，禁止 `el.style.*`。

### 7.4 老历史按需推算（不静默卡死大库）

- 当查看的目标版本生成于启用行归属之前（`Commit.blame` 缺失或该篇因超限被裁剪）：
  - **不自动触发全库 `loadIndexedCommits`**，先瞬间渲染提示：「该版本生成于行归属启用之前（无记录）」，并提供显式按钮「**基于最近历史推算（最多回溯 15 版）**」（带实时进度与取消按钮）。
- 推算算法改进：
  - 优先沿每个 `Op.put` 的 **`baseBlob`** 匹配真正的父版本血缘链向前回溯（最多 15 步，单版本 `plainSize <= 512 KiB`），仅在 `baseBlob` 缺失或断档时回退到 `pathHistory` 邻近版本，并用 Patience `diffBlame` 逐级反推；
  - 推算结果标记展示层 `estimated = true`（UI 显示 `~推算`），缓存至 `blame` 表 `hist:*` 分区，绝不回写远端。

---

## 8. 安全、GC、跨纪元清扫与兼容保障

- **零额外安全攻击面**：`Commit.blame` 位于现有 `MetadataType = 4`（Commit）的 AES-256-GCM 18B 信封内部，天然继承 `vaultId` / `vaultId|e:<epochId>` AAD 绑定与所有既有的 commit 身份校验。
- **零 GC / 旧纪元清扫 / 存储分析债务**：
  - 不新增任何远端对象前缀，不改动 `epoch-sweep.ts` 清扫白名单，不改动 `gc-manager.ts` 与 `storage-modal.ts`；
  - 遵守正式版禁止常规自动云端清扫红线，不新增任何远端 DELETE 路径。
- **单向加密与多 Vault 隔离**：
  - 本地 `blame` 表随 `wugan-sync-${appId}` 严格按 Vault 隔离；锁库/清理本地状态时一并清除内存 LRU。

---

## 9. 分阶段实施计划与登记清单

### 9.1 分阶段计划（总计约 5–6.5 人天，含完整单测与 E2E）

| 阶段                                          | 内容                                                                                                                                                                                              | 涉及文件                                                                                                                                                                                                           | 预估工作量 |
| :-------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------- |
| **Phase 0（Release A 过渡版）**               | `Commit` 读端放宽接受可选 `blame` + `Snapshot` 行接受可选 `contentCommit` + `LogicalFileRow.contentCommit` + 导出 CLI 互读验证（不写入）                                                          | `src/core/blame.ts`（新，Schema + 校验）、`src/core/schema.ts`、`src/sync/logical-reduce.ts`、`src/sync/snapshot-manager.ts`、`tools/export.ts`                                                                    | 0.5–1 人天 |
| **Phase 1（核心算法）**                       | Patience Diff、`diffBlame`、超长历史优雅折叠、Provenance-aware `mergeTextWithProvenance`（含 Frontmatter + Body）与 1000 组 fuzz 零差异回归                                                       | `src/core/patience-diff.ts`（新）、`src/core/blame.ts`、`src/sync/conflict-resolver.ts`                                                                                                                            | 1.5 人天   |
| **Phase 2（本地表与写端闭环）**               | 第 6 张 IDB 表 `blame`（按需读写）、`outbox.ts` `freeze()` 内嵌与预算裁剪、`apply.ts` / `conflicts.ts` / `history.ts`（含 `copy`） / `engine-join.ts` / 快照懒加载闭环、按需 `baseBlob` 15 步推算 | `src/local/state-store.ts`、`src/sync/blame.ts`（新）、`src/sync/outbox.ts`、`src/sync/apply.ts`、`src/sync/conflicts.ts`、`src/sync/history.ts`、`src/sync/engine-join.ts`、`src/sync/protocol.ts`                | 1.5–2 人天 |
| **Phase 3（CM6 原位扩展 + HistoryModal UI）** | `esbuild` external 配置、CM6 只读 Gutter + 行尾提示 + `tr.changes` 实时映射、详情 Popover、`HistoryModal` 第 4 标签与跳转、Reading View 降级 Modal、设置开关与样式                                | `esbuild.config.mjs`、`package.json`、`src/ui/blame-cm-extension.ts`（新）、`src/ui/blame-renderer.ts`（新）、`src/ui/history-modal.ts`、`src/ui/controller.ts`、`src/ui/settings.ts`、`src/main.ts`、`styles.css` | 1.5–2 人天 |

> 可选渐进交付：Phase 0 先行发布供全端平滑升级；Phase 1 + Phase 2 + `HistoryModal` 第 4 标签可在 **~4 人天**先交付验证准确度，随后合入 CM6 原位扩展。

### 9.2 交付门禁

- 每阶段通过 `pnpm typecheck && pnpm check && pnpm check:tests && pnpm test && pnpm build`；
- Phase 0（涉及 `Commit` schema 与导出 CLI）及 Phase 2 完成后追加 `pnpm test:e2e:http`；
- Phase 3 完成后发版前跑 `pnpm test:e2e:obsidian` 验证桌面端 CM6 扩展与弹窗无异常；
- 遵守 `docs/testing/README.md` L1 预算与真 600k PBKDF2 测试红线。

### 9.3 实现时必须同步完成的规范与文档登记

1. **`docs/design.md` §5**：登记 `Commit` 可选内嵌字段 `blame`（v1，两步演进）与 `Snapshot` 行可选字段 `contentCommit`，注明不占用新 `MetadataType`、不新增远端目录前缀；
2. **`AGENTS.md` 第 6 条**：将“每个 Vault 的 IndexedDB 仅保留 5 张表”更新为“6 张表（新增 `blame` 表，仅按需按键读写，启动绝不全量加载）”；
3. **`docs/feature-backlog.md`**：无需改动 #32 预留的 `MetadataType = 10`（本方案不消耗新 `MetadataType`）。

---

## 10. 验收测试清单与防假测试要求

1. **合并正文零差异回归（Fuzz 锁死）**：全量既有 `conflict-resolver` 单测 + 1000 组随机 Frontmatter / 代码围栏 / 表格 / 重复行 / 并发追加 / 中文长句 fuzz 用例，逐字节断言 `mergeTextWithProvenance(...).text === legacyMergeText(...)`，且 `sources.length === splitLines(text).length` 恒成立。
2. **Provenance 精确归属（反例探针）**：构造 `remote` 新增与 `local` 已有完全相同的空行/围栏/列表项/标题、并发追加重复行、以及 `refine` 句级拼行，断言 `remote` 行严格归 `remote`、`refine` 行严格标 `flag = 1`，杜绝事后 2-way 猜测错归。
3. **Patience Diff 抗漂移断言**：构造含多处空行、代码块围栏、分割线 `---` 与重复列表项的编辑用例，逐行断言归属下标无漂移；CRLF/LF 切换归属零变化。
4. **0 额外网络请求与热接力不变量（FakeStore 计数探针）**：
   - 双设备连续交替编辑 10 轮，断言每轮 push 对远端 PUT 次数与未启用行归属时**完全一致（0 额外 PUT）**；
   - 设备 B 刚 pull 完立刻断网继续改 3 次再上线，断言归属链 100% 连续无断档；
   - 查看当前笔记归属断言远端 GET 次数严格为 **0**。
5. **Outbox 取消与 `seq` 复用原子性**：故障注入触发 `outbox.ts:1365` 取消未发出的 Outbox 行后再次 push 复用同一 `seq`，断言远端新 commit 的 `blame` 与最终提交正文 100% 匹配，无 `#0` 哨兵残留。
6. **合并 → 崩溃 → 二次手改 → 重启 push 闭环**：自动合并落盘并写 `staged:<path>` 后中断，磁盘手改 3 行后重启新 `SyncEngine`，断言未动行保留原归属、合并拼出行 `flag = 1`、手改 3 行归新 commit、落账后 `staged` 已清理。
7. **连续 20 次 `rename` 零字节与 O(1) 读取**：连续 rename 20 次，断言 20 个 rename commit 均不含 `blame` 字段（0 字节增量），且冷启动新设备通过 `contentCommit` 仅需 **1 次 commit GET** 即可还原完整归属。
8. **历史恢复（`overwrite` & `copy`）、人工裁决与跨纪元**：验证 `restoreVersion` 覆盖与副本模式均保留原版作者；`concat` 保留双方行归属；跨纪元 `flag = 3` 行禁用当前纪元跳转。
9. **超长历史折叠与单 Commit 体积预算**：构造单篇累计 1200 次独立编辑，断言自动折叠最老 origin 为 `flag = 4`、最近 1000+ 次精确保留且不丢篇；构造单次批量提交 200 篇高碎片笔记，断言 `Commit.blame` 自动按 64 KiB 预算裁剪且整份 Commit 正常推送成功。
10. **两步兼容、导出 CLI 与 CM6 只读红线**：验证 Release A 客户端能正常解析含 `blame` 的 Commit 且导出 CLI（`pnpm test:e2e:http`）通过；验证 CM6 扩展编辑中 `tr.changes` 行号实时偏移且绝不修改文档内容；静态检查无 Node 内置导入、无正则 lookbehind、UI 无 `el.style.*`、`StateStore.open()` 不调用 `blame` 表的 `getAll()`。
