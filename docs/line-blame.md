# 行级设备归属（Line Blame）设计

> 状态：**设计定稿，尚未实现**。本文只定义方案，不修改现有协议行为。代码实现 Phase 1 时必须同步完成 §9.3 列出的协议登记项。
>
> 方案评审：基于提交 `a9f7876652f4c16656300d0ea5d97119991a7cdf`（0.4.5），经 Gemini（Neon + 任务模式）两轮方案评审与本地源码逐条核对后定稿（[评审对话](https://gemini.google.com/app/1587b723a74c0295)）。与本文冲突处仍先以 `docs/design.md` 和 `AGENTS.md` 的现行红线为准。

## 1. 背景、目标与边界

### 1.1 现状与不足

- `HistoryModal`（`src/ui/history-modal.ts`）已支持查看单篇笔记的云端历史列表（时间、操作类型、设备昵称、`#seq`、大小），并提供「全文预览」「与当前版对比」「与上一版对比」三个逐行 diff 标签页。
- `pathHistory`（`src/sync/history.ts`）按因果顺序折叠 commit，并通过 `owner`/`lastOwner` identity 链跨 `rename` 追踪同一文件生命周期。
- 局限：只能知道**哪个设备发布了某个整文件版本**，不能直接看到「当前或某个历史版本里每一行最后是哪台设备改的」。

### 1.2 目标

1. 提供行级设备来源查看：当前笔记与任意云端历史版本均可查看每一行的来源设备昵称与来源类型。
2. 归属诚实可信：普通编辑归实际修改设备；恢复历史版本保留原版作者；合并器新拼出或人工改写的行如实标记合并/裁决设备，不假装原创；无法归属的老历史显式标「推算」或「未知」。
3. 低成本：每次推送 commit 最多增加 **1 次非阻塞 PUT**；查看当前归属最多 **1 次小 GET**（命中缓存为 0 次）；不下载全部历史正文即可查看当前归属。
4. 绝不阻塞正文同步：侧车缺失、超限、上传失败或崩溃恢复异常均不影响正文 commit、head、admission、文件写盘与冲突处理。

### 1.3 非目标与硬边界

- 不引入 git 二进制或 `isomorphic-git`；`src/` 不引入任何 Node.js/Electron 专属 API。
- 精确单位是**设备**而非自然人；同一台设备上多人操作或外部编辑器修改被同步扫描后，归属均为本机 `deviceId`。
- 信任模型：全库共享对称密钥、无每设备非对称签名私钥，因此归属与 `commit.deviceId` 一样是**可信设备间的自报声明**，不能防止已持有库密钥的恶意设备伪造作者，文档与 UI 不得宣称密码学不可抵赖证明。
- 归属计算与展示**只读**，绝不向 CodeMirror 插入文本、不改动编辑器文档、不干扰 IME，查看归属本身不产生 commit。
- 不新增第 6 张 IndexedDB 表（仅使用现有 `meta` 表）；UI 严禁 `el.style.*`；严禁正则 lookbehind。

## 2. 核心决策与取舍

### 2.1 为什么主方案是「当时记账」，而非纯事后推算

纯事后 3-way blame（类似 git blame 回溯历史 `blob`/`baseBlob`）存在无法消除的信息缺口与读取成本：

- `Op.put.baseBlob`（`src/sync/outbox.ts:450-455, 1318-1326`）记录的是发布端本机当时的同步基线 `current(path)?.blob`（join 时为 `fixedBaseBlobs`），不是 Git 式多父提交指针。
- 本地未提交编辑在 `apply.ts` 拉取合并时未独立形成远端 commit，合并结果写盘后只进 `dirtyPaths` 延迟发布（见 §3.2），事后无法仅凭 commit 日志还原合并前的本地未提交分支内容。
- `pathHistory` 只扫描 `commitsRootFor(session.epochId)` 当前纪元前缀，跨纪元前历史不可直接读取；逐个下载历史版本正文开销大、移动端延迟高。

因此：**新产生的版本由写入端当时记录归属向量（侧车），老历史与漏记版本才用有界因果推算兜底**。

### 2.2 为什么侧车按 Commit 打包、按 Commit 坐标寻址

- 一个 commit 内所有变更文本的归属打包为**一个**压缩加密对象，路径为 `blame/<deviceId>/<seq12>.json.gz.enc`。
- `<deviceId>/` 前缀严格由该设备单写者写入（镜像 `commits/<deviceId>/`），`createOnly` 创建；其他设备只读，无跨设备写竞争。
- 不用目标正文 `blobId` 作对象 key：不同设备/不同 commit 可能因恢复、重发或独立合并产生不同来源语义的版本，按 `(deviceId, seq)` 归属是事件属性；commit 坐标键也便于与 commit 1:1 对齐生命周期。
- 不使用 `blobId` 键还有一个附带收益：一次批量提交含多篇笔记也只产生 **1 个**侧车对象、**1 次 PUT**，而非每篇 1 次。

### 2.3 为什么不在 `mergeBody` 内替换 `diff3Merge`

- 实测 `node-diff3@4.0.0` 导出 `diff3MergeRegions` 与 `diffIndices`，但**不存在 `diff3MergeIndices`**；`diffComm` 返回 `{ common, buffer1, buffer2 }` 文本片段而非源下标区间，不能用于精确行下标继承。
- `diff3Merge` 在 `diff3MergeRegions` 之上还执行 `excludeFalseConflicts: true`（相同内容的假冲突折入 `ok`）与相邻 `ok` 块合并（`okBuffer`）。若另写块循环或改动合并器内部逻辑，可能影响 `trimCommonLines`、`orderPair`、fence 守卫与 `refine`/`disjointCharMerge` 决策。
- **决策**：`src/sync/conflict-resolver.ts` 的合并正文逻辑**不改**。先用原 `mergeText` 得到最终合并文本，再用独立纯函数 `mergeBlameForText`（基于 `diffIndices` 对齐最终文本与 local / remote / base）计算归属映射。并以测试证明二者产出的正文字节 100% 相等。

## 3. 源码现状核对（本方案依赖的事实）

### 3.1 `seq` 分配与复用语义（决定侧车绝不能先传）

- `outbox.ts:406-413`：`seq = (seen[deviceId] ?? 0) + 1`（admission 激活时取 `Math.max(seen[deviceId] ?? 0, admSeq) + 1`）。
- `seen[deviceId]` 仅在 `outbox.ts:1572-1575` 的最终 `state.commit` 中推进。
- 未发出的 Outbox 行若被取消（如 `outbox.ts:1365` 裁决后磁盘再次变化、`791`/`807`/`811` 行重建路径，`removeOutbox` 后 `seen` 不变），**下一次 push 会复用同一 `seq`**。
- 推论：侧车任务必须与 `state.commit` 同事务原子落账，并且只在 `state.commit` resolve 之后发起远端上传；绝不能提前上传侧车。

### 3.2 合并产生 commit 的真实链路

- 全仓 `mergeText` 调用点：`src/sync/apply.ts:1958`（常规拉取自动合并）与 `src/sync/engine-join.ts:1608`（跨纪元 join 三方合并）。
- `apply.ts` 自动合并（`.md`、非 exact scope、`!op.baseBlob || op.baseBlob.kind === 'single'`）：
  - 输入为 `local = decode(actual.data)`（本地磁盘文本）、`base = op.baseBlob` 文本、`remote = decode(incoming)`。
  - 成功且与远端正文不同则 `output = utf8(merged)`，写盘 `disk.apply(writeOp, output, digest)`，加入 `mergedPaths` 与 `dirtyPaths`；`state.files` 更新为远端 `op.blob`，`cacheMd` 缓存的是远端 `incoming`（`apply.ts:2050`），**不是合并文本**。
  - `dirtyPaths` 持久化到 IDB `meta`，随后在同一 `Cycle.run` 的 push 阶段或重启后的 `Cycle.run` 由**合并执行者本机**发布为新 commit。窗口期可能崩溃重启、被只读阻断或遭用户二次编辑。
- `engine-join.ts` 合并结果写入 `plan.intent = 'replay-put'` 与 `plannedBytesInlineBase64`，在 `state-installed` 阶段凭 `joinPermit` 发布到新纪元。
- 其他产生正文版本的路径：人工冲突裁决（`src/sync/conflicts.ts`）、历史恢复 `restoreVersion`（写盘后 `engine.push`）。

### 3.3 其他关键接口事实

- `RemoteStore.put(key, body: ArrayBuffer, contentType, options?: PutOptions)`（`src/remote/store.ts:91-94`）：第二参为 `ArrayBuffer`，Uint8Array 需转换为精确视图对应的 ArrayBuffer。
- `encodeMetadata(key, id, type, value, epochId?)`（`src/crypto/envelope.ts:99-112`）：内部 gzip + JSON 序列化，`AAD = aadVaultId(id, epochId)`（绑定 `vaultId` 或 `vaultId|e:<epochId>`、`type` 与随机 `iv`）；解密后必须在载荷内强校验坐标与哈希，不能仅凭 AAD。
- `epochId` 与命名空间（`src/sync/epoch-ns.ts:10-31`、`envelope.ts:93-98`）：

  | 纪元    | `session.epochId`  | `nsRoot`             | `blameRootFor`             | AAD `aadVaultId` | 本地 key 用的 `epochKey` |
  | ------- | ------------------ | -------------------- | -------------------------- | ---------------- | ------------------------ |
  | 纪元 1  | `undefined`        | `wugan/`             | `wugan/blame/`             | `vaultId`        | `e1`                     |
  | 纪元 2+ | `<epochId>` 字符串 | `wugan/e/<epochId>/` | `wugan/e/<epochId>/blame/` | `vaultId         | e:<epochId>`             | `<epochId>` |

- `meta` 写入与删除：`state.commit` 的 `metaPut`（`state-store.ts:3556-3559`）仅执行 `m.put(v, k)`；删除 key 必须使用同批 `metaDelete`（`3552-3555`）。
- `input.sources` 可选（`outbox.ts:1043, 1134`）：崩溃恢复或重入已有 Outbox 行时可能为 `undefined`。
- `HistoryModal` 构造函数（`src/ui/history-modal.ts:42-49`）当前不支持打开时自动选中某个 `(deviceId, seq)`，跳转需扩展接口（见 §7.2）。

## 4. 远端对象与数据模型

### 4.1 对象路径、类型与信封

- 在 `src/sync/epoch-ns.ts` 新增：
  - `blameRootFor(epochId?: string)` 返回 `${nsRoot(epochId)}blame/`；
  - `blameKeyFor(deviceId: string, seq: number, epochId?: string)` → `${blameRootFor(epochId)}${deviceId}/${String(seq).padStart(12, '0')}.json.gz.enc`，校验 `seq` 范围与 `epochId` 复用 `nsRoot` 的校验。
- 加密：`encodeMetadata(session.keys.metaKey, session.vaultId, METADATA_TYPE_BLAME, payload, session.epochId)`，其中 `id` 传 `vaultId` 与现有元数据惯例一致，使用已解锁 `metaKey`（AES-GCM，<1ms），**不触发 PBKDF2(600k)**。
- `MetadataType` 计划分配 **`10`**：遵循 `docs/design.md:83`「从 10 起递增分配，禁止复用，同步登记」。`docs/feature-backlog.md` #32 中的 `10` 仅是未实现的计划值；实现 Phase 1 时把行归属正式登记为 `10`，并把 backlog #32 的计划类型号顺延为 `11`（若届时评审决定给 #32 保留 10，则行归属改用 11 并在 `design.md:83` 同时注明预留关系，二选一在实现前定死，不得跳号不登记）。
- 远端 key 后缀沿用 `.json.gz.enc`（内容为 `encodeMetadata` 产出的完整 18B 头 + 密文 + tag 信封字节）。

### 4.2 Schema（`src/core/blame.ts`，零 Obsidian 依赖）

```ts
import * as v from "valibot";

// flag: 0=普通编辑, 1=自动合并改写(m), 2=人工裁决改写(r), 3=跨纪元继承(e), 4=早期历史/未知(u)
export type CompactOrigin =
  | [number, number, number]
  | [number, number, number, number]
  | [number, number, number, number, number]
  | [number, number, number, number, number, number];
// 元组含义: [devIdx, seq, tsSec]；可选 [flag, mbDevIdx?, epochIdx?]
// seq === 0 仅允许作为未提交暂存哨兵，落账生成侧车时对当前设备行必须回填，绝不持久化 #0 死链。
// epochIdx 指向 epochs 数组；epoch 值为 '1' 表示纪元 1，其余为具体 epochId。

export const FileBlameRunsSchema = v.strictObject({
  blobId: v.string(),
  plainSha256: v.string(),
  lineCount: v.integer(),
  runs: v.array(v.integer()), // 扁平游程 [count0, originIdx0, count1, originIdx1, ...]
});

export const CommitBlameSidecarSchema = v.strictObject({
  v: v.literal(1),
  vaultId: v.string(),
  epochId: v.optional(v.string()),
  deviceId: v.string(),
  seq: v.integer(),
  createdAtMs: v.number(),
  devs: v.array(v.string()),
  epochs: v.optional(v.array(v.string())),
  origins: v.array(v.unknown()), // 实现时用 CompactOrigin 元组 Valibot schema 精确校验
  files: v.record(v.string(), FileBlameRunsSchema), // key 为 NFC 规范化 path
});
```

- 全局不变量与解密后强校验：
  - `payload.v === 1`、`vaultId`、`epochId`、`deviceId`、`seq`、`createdAtMs` 与所请求的远端对象坐标完全一致；
  - `devs`、`epochs` 字典下标不越界；`origins.length <= 2048`；`flag`、`mbDevIdx`、`epochIdx` 合法；
  - `runs.length` 为偶数，`count > 0`，`sum(count) === lineCount`，所有 `originIdx < origins.length`；
  - 查看目标文件时，`files[path]` 的 `blobId`、`plainSha256`、`lineCount` 必须与目标 commit op / `state.files` 行完全一致；`lineCount` 按共享纯函数 `lineCountOf(text) = normalizeEol(text).split('\n').length` 计算；
  - `devs`/`origins` 去重，文件 `path` 键全部经 NFC 规范化。
- 过滤与大小上限：
  - 仅对 `.md`（实现时可配置纯文本扩展名白名单）、`plainSize <= 1 MiB` 且 `lineCount <= 10000` 的文件生成条目；二进制与超限文件不生成，直接走读取端兜底。
  - 单个侧车加密后硬上限 **`<= 128 KiB`**（远小于 4 MiB 单请求上限）；超限时按单篇 `runs` 区间数（碎度）从高到低剔除最碎文件条目，被剔除文件在 `files` 中缺省，读取端按 404 等价走兜底。

## 5. 行归属计算语义

### 5.1 统一切行与行归一化

- `normalizeEol(text)` 与 `conflict-resolver.ts:16-17` 保持一致（将 CRLF 归一化为 LF）。切行统一用 `text.split('\n')`，侧车 `lineCount`、渲染行数与 diff 输入共用同一 `splitLines` 函数。
- 纯 CRLF/LF 换行差异不改变归属。

### 5.2 普通保存（2-way 继承 `diffBlame`）

- 输入：`baseText`（基线文本）、`baseOrigins`（基线归属向量）与 `nextText`（新文本）。用 `diffIndices(baseLines, nextLines)` 求差异区间，再对**差异区间的补集**按源下标 1:1 继承：
  - 补集未变行 → 原样继承 `baseOrigins` 对应行的 `origin`；
  - 差异区间新增/修改行（即使一行只改 1 个字符）→ 归当前 commit `(deviceId, seq, createdAtMs)`，`flag=0`；
  - 防重复行错位：只用 `diffIndices` 的 `[start, length]` 区间映射，禁止用 `diffComm`；
  - 夹心空行保护：若某个纯空行补集块紧邻前后均为非空变更块，则该夹心空行归当前设备，避免新写两段话之间的空行继承旧作者；
  - 移动/复制粘贴：诚实按「旧位置删除 + 当前设备在新位置写入」记为当前设备，不做跨全文移动匹配启发式。

### 5.3 自动合并（`mergeBlameForText` 后处理，不改合并器）

- 输入：`localText`、`baseText`、`remoteText`（均已归一化 EOL）、各自的归属向量 `localOrigins` / `baseOrigins` / `remoteOrigins`、`mergeText` 的最终结果 `mergedText` 以及 `MergeOrder`（用于同文本平局裁决）。
- `localText` 的归属向量来源：
  - `localCommitted === true`：取 `prior.lastCommit` 对应侧车的归属（若侧车 404，退化为对 `prior.blob` 文本 vs `localText` 的普通 `diffBlame` 推算）；
  - `localCommitted === false`（本地未提交脏编辑）：以本机最后同步基线 `prior.blob` 文本（优先从 `textBaseCache` 读）做 2-way `diffBlame`，未改行继承旧归属，本机未提交修改行先用 `(d: selfDeviceId, s: 0, t: now)` 占位。`prior` 不存在（本地新文件）则全行归本机暂存。
- 映射规则：对 `mergedText` 的每一行，优先用 `diffIndices` 与 `localText` 对齐的未变区间取 `localOrigins`；未被 local 覆盖的区间再与 `remoteText` 对齐取 `remoteOrigins`；两边都无法对应的行（句/词/字符 `refine` 新拼行、跨行重排拼接行）标 `flag=1`（合并改写，`d` 与 `mbDevIdx` 均记执行合并的本机设备）。若同一行同时匹配 local 与 remote 的不同区间，用 `orderPair`/`compareStamp` 一致的确定性规则裁决平局。
- Frontmatter：`formatYaml` 重排或字段格式变化导致行文本在两侧原 frontmatter 中找不到时，自然落入上述「两边都找不到」规则标 `flag=1`，无需为 `parseYaml` 维护源行区间表。
- **返回前防御校验**：若产出的逐行归属长度不等于 `mergedText` 切行数，仅将归属置为 `undefined`（该篇不写侧车），**合并正文 `mergedText` 原样返回**。

### 5.4 人工冲突裁决、历史恢复与跨纪元 join

- **人工冲突裁决（`conflicts.ts`）**：
  - 选「保留本地」/「采用远端」且文本未手改：直接继承所选分支归属；
  - 手工编辑合并内容后提交：以所选主分支（或冲突 `base`）文本 + 归属为基线对最终文本做 `diffBlame`，未改行继承，人工改写行标 `flag=2`（`d = selfDeviceId`），在裁决产出的 commit 发布时写入。
- **历史恢复（`restoreVersion`）**：
  - 恢复前尽力读取目标历史版本 V 的侧车：命中则将 V 的 `textGz` 与 `runs` 暂存到 `blame:staged`；V 侧车 404 时**绝不报错或阻塞恢复**，仅不暂存，发布时按普通保存计算。
  - 恢复后若用户在 push 前又手改若干行：以暂存的 V 文本与 `runs` 为基线做 `diffBlame`，未改行保留原版作者，新改行归当前设备。
- **跨纪元 join（`engine-join.ts`）**：
  - 合并结果用 `mergeBlameForText` 计算；来自新纪元 R 的行按新纪元侧车归属；来自本地 L / 旧纪元基线 P 且能读到对应侧车的行保留原作者 `d` 与旧 `seq`，标 `flag=3` 并在 `epochIdx` 记录原纪元（`epochs` 中 `'1'` 表示纪元 1）；
  - 旧纪元侧车不可读的行标 `flag=4`（未知/早期历史），**绝不伪造成执行 join 的设备原创**；
  - `flag=3` 的行携带旧纪元 seq，读取端禁止跳当前纪元历史，UI 提示「来自早期密钥纪元」。

### 5.5 统一用户语义文案

UI 统一说明文案：**「每行内容的来源设备（最后编辑该行的设备；恢复历史版本时保留原版作者；自动合并拼出的行标注为合并设备改写）」**。

## 6. 本地暂存、原子落账、非阻塞上传与崩溃恢复

### 6.1 `meta` 表独立小 key 与容量配额（不增第 6 张表）

所有 key 均带本 Vault 隔离命名空间（复用 `state` 隔离），索引 key 与数据小 key 分离，禁止把几十篇缓存塞进单个大 JSON key 做全量 RMW：

| 分区      | 数据 key 形式                                                         | 单条上限 | 条数上限           | 含索引总字节上限 |
| --------- | --------------------------------------------------------------------- | -------- | ------------------ | ---------------- |
| 暂存区    | `blame:staged:<pathHash>` + `blame:staged:index`                      | 96 KiB   | 16（LRU）          | 360 KiB          |
| 待传区    | `blame:pending:<epochKey>:<deviceId>:<seq12>` + `blame:pending:index` | 128 KiB  | 8（FIFO 淘汰最旧） | 360 KiB          |
| L2 读缓存 | `blame:cache:<epochKey>:<deviceId>:<seq12>` + `blame:cache:index`     | 64 KiB   | 16（LRU）          | 250 KiB          |

三区数据加索引总占用硬上限约 **970 KiB（< 1 MiB）**。另设 L1 纯内存 LRU（`WeakMap<SyncEngine, ...>`，上限 128 条或 4 MiB，锁定/切库/卸载时释放）。索引更新若存在并发读改写，必须通过 `state` 的串行事务读取最新索引再合并写回，不跨异步边界缓存旧索引副本。

### 6.2 暂存区条目

- 结构：`{ plainSha256: string, runs: number[], origins: CompactOrigin[], textGzBase64?: string, updatedAtMs: number }`（或等效紧凑编码）。
- `textGzBase64` 保存归一化后正文的 gzip 结果：单条总大小超 96 KiB 时省略 `textGzBase64`（仍保留 `runs`）。
- 写入时机：`apply.ts` 自动合并产出 `output`、`conflicts.ts` 手工裁决产出文本、`restoreVersion` 恢复写盘、`engine-join.ts` 合并暂存产出时写入。

### 6.3 原子落账（`outbox.ts:1539-1582`）

在 `state.commit` 之前组装侧车（纯计算 + 必要的受控读取），加密结果通过 `metaPutFinal` 写入 `blame:pending:<epochKey>:<deviceId>:<seq12>`，并在同一个 `state.commit` 里：

1. 推进 `seen[deviceId] = seq`、`removeOutbox: [seq]`、`updates(state, c)`；
2. `metaPut` 新待传任务及更新后的 `blame:pending:index`；
3. `metaDelete` 删除本次已消费的 `blame:staged:<pathHash>`（防止陈旧暂存污染后续普通编辑）。

**获取已提交正文 `op.blob` 明文的严格优先级**（用于计算普通 `runs` 或校验暂存一致性）：

1. `input.sources?.[b]`（且校验其 `sha256` 等于 `op.blob.plainSha256`）；
2. `state.readText(op.blob.blobId)`（`textBaseCache`）；
3. `disk.read(op.path)` —— **仅当 `await sha256(data) === op.blob.plainSha256`** 时采用；
4. 上述均不可得（如恢复时磁盘已被二次编辑）：在短超时内调用 `readVersion(engine, op.blob, signal)` 从远端拉取**本 commit 这一份正文**（1 次 GET）并解压；
5. 仍失败或超时：显式跳过该文件本次侧车条目，**绝不拿 sha 不匹配的磁盘文本配 `op.blob`**，也绝不因侧车生成失败抛错中断 `state.commit`。

**匹配 staged 的构建规则**：

- `actualPlainSha256 === staged.plainSha256`：直接采用 `staged.runs`；
- sha 不等且 `staged.textGzBase64` 存在：解压 staged 文本，以其为基线对新文本做 `diffBlame` 叠加二次编辑归属；
- sha 不等且无 `textGzBase64`：以 `op.baseBlob` 文本（`textBaseCache` 或远端 `baseBlob`）为基线做普通 `diffBlame`，合并细粒度标记退化为普通归属；
- 最后统一回填：所有 `s === 0 && d === selfDeviceId` 的 origin 改写为当前 commit 的 `(selfDeviceId, seq, createdAtMs)`，保证持久化侧车中无 `#0` 死链；
- 纯 `rename` op：正文 `blob` 未变，从 L1/L2 缓存拷贝前序 `runs` 与 `origins` 内联进本 rename commit 的 `files[to]`；未命中缓存时最多发起 **1 次带 3s 超时**的前序侧车 GET，失败则跳过该篇（不阻塞 rename 同步）。

### 6.4 非阻塞上传与补传

- 时机：仅在 `outbox.ts:1572` 的 `state.commit` 成功 resolve 后触发异步 `remote.put(key, exactArrayBuffer(bytes), 'application/octet-stream', { createOnly: true, signal })`。
- 成功：用 `state.commit({ metaDelete: [pendingKey, ...] })` 移除对应待传 key 并更新索引。
- 409 / 412：回读远端对象，`decodeMetadata` 后按 §4.2 强校验全部坐标与文件哈希；一致则视为幂等成功并清除待传项；不一致记诊断日志并清除本地冲突任务（不覆盖远端、不阻塞正文）。
- 失败分类与重试：
  - `AbortError`（`signal?.aborted` 或 `err.name === 'AbortError'`）及离线/瞬态网络异常**不增加 `failCount`**，仅设置下次重试时间；
  - 真实服务端/协议错误（非 409/412 的 4xx/5xx）才递增 `failCount`，指数退避 `nextRetryAtMs = now + Math.min(3600_000, 30_000 * 2 ** failCount)`；
  - 仅当 `now - createdAtMs > 7 天` 或 `failCount >= 10` 时放弃（删除待传项并记诊断日志）。
- 调度：`Cycle.run` 末尾仅处理 `nextRetryAtMs <= now` 的到期任务，每次最多 **2 条**，低优先级、受 `signal` 取消控制；切换前台不立即刷屏重试。队列满 8 条淘汰最旧任务时，被淘汰版本后续由读取端 15 步推算兜底。

## 7. 读取、缓存、UI 与老历史兜底

### 7.1 读取流程

1. 当前文件归属：从 `state.files.get(path)` 取 `blob` 与 `lastCommit`（注意纯 `rename` 会把 `lastCommit` 更新为 rename commit，而 rename commit 侧车已内联 `runs`）。历史版本归属：直接用 `HistoryVersion.deviceId` 与 `seq`。
2. 依次查 L1 内存 LRU → L2 `blame:cache:*` → `remote.get(blameKey)` → 解密并按 §4.2 强校验（含 `blobId/plainSha256/lineCount` 匹配目标版本）；命中后写入 L1/L2（超 64 KiB 的已解压条目只进 L1）。
3. **实时叠加未同步本地编辑（仅当前笔记视图）**：读取磁盘当前文本，若 `sha256` 与 `row.blob.plainSha256` 不同，在内存中基于已同步文本/归属与新文本做 `diffBlame`，把本机新改/修改行显示为「本机（未同步）」；纯内存计算，不发额外请求、不写盘。
4. 读取失败或超时静默降级到兜底；并发切换笔记/关闭视图使用 `requestSeq + AbortController`，渲染前校验请求序号与路径一致，防止串台。

### 7.2 UI/UX 与跳转接口

- **双入口（方案 C）**：
  - `HistoryModal` 在现有三个标签旁新增第 4 个标签「**行级归属**」，查看所选历史版本的逐行作者；
  - 当前笔记：命令面板 + 文件右键菜单「查看行级设备归属」。桌面端打开右侧只读 `ItemView`（跟随 `active-leaf-change` 切换文件），移动端打开全屏只读 `Modal`。
- **展示**：左侧 gutter 显示设备柔和色条 + 短昵称 + 短日期（`MM-DD`）+ 角标（`合` 自动合并 / `裁` 人工裁决 / `~` 推算 / `跨` 跨纪元或纯继承可选）。相邻同 `(deviceId, seq, flag)` 行只在首行显示文字、其余保留色条；长列表分片渲染或复用 `diff-preview` 的截断保护。
- **详情与跳转**：悬停（桌面）或点击 gutter（移动端）显示完整设备昵称（复用 `devices.ts` 的 `loadDeviceLabeler` 与 `controller.devices` 缓存，带 TTL）、`#短ID`、`YYYY-MM-DD HH:mm:ss`、`#seq` 与 §5.5 来源说明。
- **`HistoryModal` 接口扩展**：新增可选构造参数（或等价 options 参数对象）`options?: { initialTarget?: { deviceId: string; seq: number }; initialTab?: 'preview' | 'diff-current' | 'diff-prev' | 'blame' }`。`onOpen` 完成列表渲染后若 `initialTarget` 命中 `versions`，自动滚动到可视区、高亮并触发 `renderDetail`。同纪元行可一键跳转；`flag === 3`（跨纪元）与 `flag === 4`（未知）行禁用跳转并说明原因。
- 样式：全部用 CSS 类、`setCssProps` 或 `setCssStyles`，禁止 `el.style.*`。

### 7.3 老历史与旧客户端兜底（有界因果推算）

- 侧车 404（或目标文件条目被超限裁剪）时，复用 `pathHistory`（当前纪元、已带 commit `indexCaches` 缓存），沿该路径因果时间线向前最多回溯 **15 个** `put` 版本（单版本 `plainSize <= 512 KiB`），按需解密正文做 `diffBlame` 逐步反推。
- 推算覆盖的行标 `flag = 'estimated'`（仅展示层标记，UI 显示 `~推算`），顶部提示「该版本缺少归属记录，以下基于最近 N 次历史推算」；超出 15 版窗口、跨纪元断档或正文拉取失败的行标「早期历史 / 未知」。
- 推算结果只进读缓存，不回写远端侧车。

## 8. 兼容、安全、GC、存储分析与灰度

### 8.1 兼容与灰度

- 不修改 `VaultMeta`、`DeviceHead`、`Commit`、`Op`、本地 `OutboxEntry` 的任何字段；老客户端 `v.strictObject` 解析零风险，也不会枚举或写入 `blame/`。
- `Settings` 增加默认开启的「记录行级设备归属」开关：关闭时不再生成/上传新侧车，也不写新 staged（已落账待传任务可清理或按开关处理，定稿为停止新写入并暂停补传），但**保留读取与展示已有侧车**的能力。

### 8.2 安全与防篡改

- AEAD AAD 绑定 `vaultId`（或 `vaultId|e:<epochId>`）+ `MetadataType` + 随机 `nonce`；载荷强校验 `vaultId/epochId/deviceId/seq/createdAtMs` 与逐文件 `blobId/plainSha256/lineCount`。云端无法跨库、跨纪元、跨类型、跨 commit 或跨文件偷换归属对象。
- `MetadataType` 不与 `4–9` 及其他类型共用解密入口，测试必须覆盖跨类型解密拒绝。
- 恶意持钥设备伪造其他 `deviceId` 归属的风险与伪造 `Commit` 内容的风险同源，属于本插件对称密钥信任模型的既有边界，设计文档中如实声明。

### 8.3 GC、旧纪元清扫与存储分析

- **旧纪元清扫**：`src/sync/epoch-sweep.ts` 的 `epoch1SweepWhitelist()`（无参）追加 **`blameRootFor()`（不传参）**，返回 `wugan/blame/`；纪元 2+ 的退役清扫前缀 `wugan/e/${retiredEpochId}/` 已整段覆盖新侧车目录。
- **存储分析最小增量**：`src/sync/gc-manager.ts` 只新增按 `blameRootFor(session.epochId)` 枚举的 `blameCount` / `blameBytes` 统计并纳入 inventory，`src/ui/storage-modal.ts` 单独展示一行「行级归属元数据」。**不顺手重构** `gc-manager.ts` 现有的硬编码 `wugan/commits/` / `wugan/blobs/` 逻辑（避免无关改动）。
- **生命周期与清理红线**：归属侧车与对应 commit 同生命周期。遵守正式版不开放常规后台云端清扫的红线，本功能不新增任何常规 DELETE；仅在只读 dry-run 预览中把对应可裁剪 commit 的镜像侧车计入预览关联，不实际删除。

## 9. 分阶段实施与协议登记

### 9.1 分阶段计划与工作量（总计约 8.5–11.5 人天，含测试）

| 阶段    | 内容                                                                                           | 涉及文件                                                                                                                                                             | 工作量       |
| ------- | ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| Phase 1 | 核心 Schema、RLE、`diffIndices` 版 `diffBlame`、独立后处理 `mergeBlameForText`、路径与类型定义 | `src/core/blame.ts`（新）、`src/crypto/envelope.ts`、`src/sync/epoch-ns.ts`（**不改 `conflict-resolver.ts` 合并逻辑**）                                              | 2.5–3 人天   |
| Phase 2 | 侧车构建/加解密、`meta` 小 key 配额与索引、staged/落账/补传/崩溃恢复、15 步推算                | `src/sync/blame.ts`（新）、`src/sync/outbox.ts`、`src/sync/apply.ts`、`src/sync/cycle.ts`、`src/sync/conflicts.ts`、`src/sync/history.ts`、`src/sync/engine-join.ts` | 2.5–3.5 人天 |
| Phase 3 | 清扫白名单、存储分析最小增量、协议文档类型登记                                                 | `src/sync/epoch-sweep.ts`、`src/sync/gc-manager.ts`、`src/ui/storage-modal.ts`、`docs/design.md`、`docs/feature-backlog.md`                                          | 1 人天       |
| Phase 4 | 共享渲染器、双入口 UI、`HistoryModal` 第 4 标签与定位跳转、灰度开关                            | `src/ui/blame-renderer.ts`（新）、`src/ui/blame-view.ts`（新）、`src/ui/history-modal.ts`、`src/ui/controller.ts`、`src/ui/settings.ts`、`src/main.ts`、`styles.css` | 2.5–4 人天   |

最小可用灰度切片（MVP）：可先交付 Phase 1 + Phase 2 的普通/合并主链路 + Phase 4 的 `HistoryModal` 第 4 标签（暂缓独立当前笔记 `ItemView`），约 **5–6 人天**验证线上开销与归属准确度，再补齐完整双入口。

### 9.2 交付门禁

每阶段通过必要门禁；整任务交付前运行：`pnpm typecheck && pnpm check && pnpm check:tests && pnpm test && pnpm build`（遵守 `docs/testing/README.md` L1 预算与真 PBKDF2 约束，不 mock 11 个真 600k PBKDF2 测试文件）。

### 9.3 实现 Phase 1 时必须同步完成的协议登记（`docs/design.md` v3+ 规则）

1. 更新 `docs/design.md` 第 83 行的 `MetadataType` 列表：正式登记行归属类型、编号与前缀（默认 `10` = 行归属元数据），明确读写版本（仅支持 v2 会话写入，读取端对缺失对象零副作用降级）、可达性（按 `(deviceId, seq)` 寻址，不入 `blobs/` 目录、不占用 `Op.blob`）与保留策略（与对应 commit 同生命周期，仅随已激活退役旧纪元固定前缀清扫）。
2. 同步更新 `docs/design.md` §5 远端目录布局树，加入 `wugan/blame/<deviceId>/`（及纪元 2+ 命名空间下对应路径）说明。
3. 将 `docs/feature-backlog.md` #32 的预定 `MetadataType` 顺延（默认改为 `11`），避免两个功能后续抢同一编号。

## 10. 验收测试清单与防假测试要求

1. **合并正文零差异回归**：全量既有 `conflict-resolver` 用例 + 200 组随机 Frontmatter/fence/重复行/并发追加 fuzz 用例，断言合并归属接口产出的正文与原 `mergeText` 逐字节相等，且凡返回归属时 `sum(runs.count) === lineCount` 恒成立。
2. **`diffBlame` 精确下标断言（探针断言）**：构造 ≥10 处重复行与夹心空行，逐行断言 `(d, s)` 与预期源下标完全一致；CRLF/LF 切换断言归属不变。
3. **原子落账与 `seq` 复用防护（网络计数探针）**：故障注入触发 `outbox.ts:1365` 取消 `commitSent === false` 的 Outbox 行，探针断言取消前远端 `blame/` 的 `PUT` 次数严格为 `0`；随后再次 push 复用同一 `seq` 成功，断言远端侧车所有 `blobId/plainSha256` 与新 commit 100% 匹配。
4. **合并落盘 → 崩溃 → 二次编辑 → 重启 push 闭环**：在合并写盘与 `dirtyPaths` 落 IDB 后中断 push，改写磁盘 3 行，重启新 `SyncEngine` 跑 `Cycle.run`，断言：未动行保留原归属、合并拼出行 `flag=1`、持久化侧车无 `s===0` 残留、二次编辑 3 行归新 commit。
5. **恢复无 `sources` 防错配**：构造 `BlobsUploaded` 恢复且磁盘文件已被二次修改（与 `op.blob.plainSha256` 不等），注入远端读取/生成探针，断言侧车绝不用该磁盘文本生成（走远端 `op.blob` 拉取或跳过该篇条目），且正文恢复推送不受影响。
6. **上传非阻塞、重试与 409 幂等**：注入侧车 500/超时，断言正文 commit、head、admission 与 `state.files` 正常推进；注入 10 次 `AbortError` 再恢复网络，断言 `failCount === 0` 且最终上传成功；注入 409 且远端内容篡改 `plainSha256`，断言不覆盖远端并记录诊断。
7. **连续 20 次 rename O(1) 读取（GET 计数探针）**：连续 rename 20 次后读当前归属，断言 `FakeStore` 侧车前缀网络 `GET` 恰好 **1 次**。
8. **恢复、裁决与跨纪元语义**：`restoreVersion` 保留原版作者且目标侧车 404 不阻塞恢复；人工选本地/远端不改写对方行归属；跨纪元 `flag=3` 行不触发当前纪元跳转。
9. **信封与命名空间隔离**：验证 `MetadataType = 10`（或定稿编号）不能被 `4–9` 解密，跨 `vaultId` / 跨 `epochId` / 错配 `blobId` / `lineCount` 和与 `runs` 和均被拒绝；`epoch1SweepWhitelist()` 含 `wugan/blame/`；`StorageModal` 正确展示 `blame` 统计且不混入 `wugan/blobs/`。
10. **安全与样式红线**：静态检查 `src/` 无 Node 内置模块导入、无正则 lookbehind、UI 无 `el.style.*`；测试注入侧车 404/500 时正文同步零失败、远端写请求数符合预期（探针证明确实进入兜底分支）。
