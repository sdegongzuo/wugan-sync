# OSS 配置隔离与授权复测

**发现 1 项可重复的配置隔离问题。** 同一远端库的桌面端使用 `.custom`，移动端使用 `.obsidian` 且关闭配置同步，仍会在移动端库内写入桌面插件文件和数据。两个独立前缀均复现。按设计文档 §7.3，另一平台的配置应永久排除。

## 复现和对照

1. 桌面端把配置目录设为 `.custom`，配置同步默认开启，写入基础配置、插件启用列表、两个插件的数据和一个插件本体。额外放入工作区、自身配置、插件隐藏文件和隐藏目录作为排除样本。桌面仅推送 5 项，见 [首次原始输出第 16–17 行](deep.txt#L16-L17)。
2. 移动端显式关闭配置同步。使用相同目录时本地 0 项，改用另一台空白设备和默认目录时本地 5 项。后者包含 `.custom/app.json` 及 `.custom/.platform/desktop/` 下的启用列表、两个 data.json 和 main.js，见 [第 18–20 行](deep.txt#L18-L20)。同配置目录的新桌面端收到正常还原的 5 个路径，见 [第 21–22 行](deep.txt#L21-L22)。
3. 独立重复试验只改变源端目录名。源端用 `.obsidian-alt` 时，接收端初次同步和后续更新均无文件，见 [对照第 2–11 行](repeat.txt#L2-L11)。用 `.custom` 时，接收端持续保留 5 个文件，且 app.json 和 alpha/data.json 从 T1 跟到 T2，见 [复现第 13–21 行](repeat.txt#L13-L21)。新桌面端仍能还原最新 5 项，见 [第 22 行](repeat.txt#L22)。

**风险边界**　同一已解锁仓库里，用户以为已排除的桌面配置仍可进入另一设备的本地存储。观察到的是非活动目录的文件写入，未证明插件执行、当前移动配置被覆盖、跨账户泄露或云端误删。测试数据均为合成标记。

## 配置迁移与授权

- [第 3–9 行](deep.txt#L3-L9) 显示明文和加密配置导入结果相同，均保留分组，均不携带逐插件授权。新设备只收到 app.json。按本机授权合并后，桌面只额外收到 beta 的桌面数据，移动只收到 alpha 的移动数据。符合授权仅保存在本机的设计。
- [第 10–14 行](deep.txt#L10-L14) 显示关闭全量插件分组、仅授权 alpha 后，同时改写三项仅推送 alpha/data.json。源端插件本体及 beta 数据未被改写。改授权 beta 后，两端不同的 beta 内容仍各自保留。这里未验收冲突界面。

## 方法、成本和复跑

工作区 HEAD 为 `68e1cbb`。使用真实 OSS、插件 v1 连接、配置编解码、范围策略、VaultAdapter、SyncEngine 和 Cycle。模拟本地 Vault 文件操作、IndexedDB 和平台标志，主动刷新隐藏文件并全扫描。每行 files 是该轮结束后的模拟本地全部文件。pulled 为同步摘要，判断本地结果以 files 为准。配置合并在脚本中模拟，未点击设置界面，未实测手机系统。两次运行均未读取既有仓库前缀、未调用远端删除。

共 558 次请求，响应体 221,689 字节，上传并留存 63 个对象合计 20,534 字节。用量来自传输层计数和最终列表，不含协议开销，不等同账单。分项及前缀见 [首次第 15 行](deep.txt#L15)、[第 23 行](deep.txt#L23)、[重复第 12 行](repeat.txt#L12)、[第 23 行](repeat.txt#L23)。

复跑脚本为 [deep.js](deep.js.txt) 和 [repeat.js](repeat.js.txt)。从仓库根目录运行，使用 Node 22+ 和已安装的项目依赖。仅用专用测试账号，在根目录的 `.wugan-oss-test.local.env` 提供 ENDPOINT、REGION、BUCKET、ACCESS_KEY_ID、ACCESS_KEY_SECRET。每次运行会新增随机前缀和少量付费请求，口令随机生成且不保留。将下列相对文件名替换为实际脚本位置，每个脚本各执行一次。

```powershell
node -e "const fs=require('node:fs'); const out=require('esbuild').buildSync({stdin:{contents:fs.readFileSync(process.argv[1],'utf8'),resolveDir:process.cwd()},bundle:true,platform:'node',write:false}); new Function('require',out.outputFiles[0].text)(require)" ./deep.js
```
