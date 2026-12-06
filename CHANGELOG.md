# Changelog

本项目遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## fork-3 — 2026-12-06（本 fork 新增）

**剧本页认九字段格式（场次 + 分镜卡）**

本项目的剧本是「九字段」写法（`## S01 ｜ 0:00–0:54 ｜ 冷白实验室` + `### SH01 ｜ … ｜ 3.0s ｜ 景别 · 机位 · 运镜` + `【动作】【表情】【视线】【呼吸】【弧光】【声音】【字幕】【资产】【引擎】`），
原版只认 `## 场景 …` 与 `角色：台词`，于是剧本页「场次 0 场」、台词被面板键值行（`姓名：韩萧`）污染成假角色。

- `client.js` 场次解析：新增 `NINE_SCENE_RE` / `SOUND_LINE_RE` / `SOUND_SPEAKER_RE` / `resolveSpeakerName()`，
  `parseEpisodeScenes(text, knownNames)` 先认九字段场次，再退回老格式；九字段场次里**禁用老台词正则**
  （`表演：气声…`、`姓名：韩萧` 这类键值行会造出假角色），说话人只从 `【声音-…】` 行取，
  并且**只在人物卡名里认人**（有卡时注解里的「平静／嘶哑／低声」一律不算说话人）。缓存 key 加 `namesKey`。
- 剧本页「批注」阅读视图：九字段剧本按 SH 归组成卡片（`data-shot-card`），每镜一张小卡，
  `动作/表情/视线/呼吸/弧光/声音…` 各占一行（`data-shot-field`），行内仍保留行号、批注按钮与高亮，
  行为与原来逐行视图一致；老格式剧本渲染不变。
- 资产清单：分析已判 `action: 'ignore'` 且未挂卡的旧行（面板键值行遗留）不再计入清单，
  「已匹配 16 / 需制作 4」的 4 条假角色消失。

**测试**：新增 `test/scene-parse-smoke.mjs`（20 项，直接从 client.js 切出解析段跑真实代码）与
`test/shotcards-smoke.mjs`（10 项分组结构断言）；`public-smoke` 39/39、`ninefield-smoke` 11/11。

## 0.16.320 — 2026-12-06（fork-2 修复）

**重载插件不再把页面刷新到「entry 正在重启」的窗口里**

现象：点「重载插件」后页面白屏，DSH 记一份 `crash-*-web-boot.log`，内容是
`web boot: 1 entry did not activate` / `dsh-plugin-ai-drama: import failed (see console for the import error)`。

根因：`scheduleHotReload()` 立刻回 `{ok:true, scheduled:true}`，客户端固定 2400ms 后 `window.location.reload()`；
而 `hmr.reconcileProfile()` 是异步的——它会把本插件 entry 停掉、逐出变化模块、再重新启动。
页面正好落在这个窗口里 boot 时，host 的 client 图里这一行还没恢复（`resolveSource` 对
`entry.fiber === void 0` 直接跳过），渲染进程的 boot 审计就报「1 entry did not activate」，
且因为没记录到 import 异常，措辞是通用的 `(see console for the import error)`。

修复：

- `lib/plugin-reload.js`：新增 `getReloadStatus()` + 模块级状态机（`scheduled → running → done | failed`），
  并把状态**落到系统临时目录** `%TEMP%/dsh-plugin-ai-drama-reload-status.json`——reconcile 会把本模块自己重载掉，
  纯内存状态在重启后必然丢失，轮询端会永远看不到 `done`。
- `METHODS` 新增 `plugin-reload-status`（`POST /api/ai-drama/plugin-reload-status`）：回
  `{ok, hmrAvailable, reload:{state, ok, error, scheduledAt, startedAt, finishedAt, delayMs}}`。
- 客户端「重载插件」按钮改为轮询：调度成功后每 500ms 查一次状态，`done` 才刷新页面；
  若轮询中间断过（entry 被停掉、路由暂时 404/连不上）而后又答得上话，也判为安全刷新点
  ——旧实例被 dispose 时不一定来得及把 `done` 落盘，只靠状态字段会卡到超时。
  `failed` / `unavailable` 只提示、**不刷新**（避免白屏）；`pending > 0` 提示「有模块这轮没换掉」；
  超过 30 秒提示手动重启。宿主无 `hmr` 时直接提示「请重启 DSH」。

**崩溃日志里那堆 CORS 报错也一并修了**

现象：日志 console 段满屏 `Access to fetch at 'http://127.0.0.1:<port>/api/ai-drama/media-stream?…'
from origin 'dsh-app://app' has been blocked by CORS policy: No 'Access-Control-Allow-Origin' header`，资产图全裂。

根因：desktop 应用页面 origin 是 `dsh-app://app`，媒体流走宿主 `http://127.0.0.1:<port>`，属跨源请求，
而 `createMediaStreamHandler()` 的每个出口都没带 CORS 头。

修复（`lib/media.js`）：新增 `MEDIA_STREAM_CORS_HEADERS`（`access-control-allow-origin: *` +
expose `content-range/etag/last-modified/content-length/accept-ranges`），200/206/304/416/405/错误响应全部带上；
新增 `OPTIONS` 预检处理（204 + 允许 GET/HEAD + `access-control-allow-headers: *`）。ticket 本身是鉴权凭据，放开源不降低安全性。

**测试**：`test/plugin-reload-smoke.mjs` 6 → 10 项（新增 done/failed/unavailable 三种状态、以及
「新模块实例回读落盘状态」这一跨重启关键路径）；新增 `test/media-stream-cors-smoke.mjs`（4 项：常量、
OPTIONS 预检、405、无效 ticket）。`node test/public-smoke.mjs` 39/39。

## fork-2 — 2026-12-05（本 fork 新增）

**热重载插件（不再需要重启 DSH）**

- 新增 `lib/plugin-reload.js`：`canHotReload(hmr)` / `scheduleHotReload(hmr, {delayMs, onError})`。
  走 DSH 内置 `@deepseek-ai/dsh-hmr` 的 `reconcileProfile()`（必须在 `hmr.runExclusive()` 内执行），
  由它比对磁盘与已加载模块、逐出变化文件、重启对应 Loader entry。
- `METHODS` 新增 `plugin-reload`（路由 `POST /api/ai-drama/plugin-reload`，需 `x-ai-drama-request: 1`）：
  先回 `{ok:true, scheduled:true}`，400ms 后再调度重载，避免自己的 entry 被停掉时响应发不出去。
  宿主没有 `hmr` 服务时回 `{ok:false, error:'宿主未启用 HMR…'}`。
- 客户端「资产分析」工具条新增「重载插件」按钮（`data-plugin-reload`）：点击 → 调路由 → 2.4 秒后自动刷新页面。
- 测试：`test/plugin-reload-smoke.mjs`（6 项：可用性判定/事务内调用/延迟/错误吞掉）、
  `test/plugin-reload-route.mjs`（2 项：路由注册与响应、无 hmr 时的降级）。`node test/public-smoke.mjs` 仍 39/39。

## fork-1 — 2026-12-05（本 fork 新增）

**九字段剧本适配**（`lib/ninefield.js`）

- 识别 `### SHnn ｜ 起–止 ｜ 秒数 ｜ 景别 · 机位 · 运镜` 分镜式剧本，把 `【声音】` 段解析为台词；
- 支持 3 种写法：`对白：广播「…」`、`对白（海拉）：「…」`、`独白（第 1 句）：「…」`，含跨行续句、`｜`/`／` 分句、`对白 —` 空占位；
- 说话人用项目人物卡名从注解里认人，认不出标（未标注），不猜语气词；
- `getDialogue` / `parseScenes` / `checkConsistency` 接入：老格式（`角色：台词` + `## 场景：`）零回归；
- 场次兼容 `## S01 ｜ 0:00–0:54 ｜ 场名（54s / 12 镜）`，自动剥掉元信息括号。

**资产分析防误判**（`skills/drama-asset-analysis/SKILL.md` §2.1）

- `姓名: 韩萧 / 模板: NPC / 总等级: 1 / 阶位: F（凡人）` 这类面板键值行不再被当作角色。

**资产候选提取适配九字段**（`lib/asset-extract.js`）

- 九字段剧本走专用分支：角色只取 `【声音】` 里以说话人身份出现的名字（`对白（海拉）：「…」`、`海拉（画外）：…`），
  `（独白）`/`（未标注）`/`（破音）`/`（气声）` 与广播等系统语音一律不进候选；
- 九字段的场名是「场次名」不是地点、`【资产】` 里是编号不是名字，所以场景/道具**不从正文猜**，交给分析侧车；
- 老格式加面板键黑名单（姓名/模板/总等级/阶位/生命值/经验/技能…共 50 项），面板文本不再拆成假角色；
- `speakerFromNote` 改为**没有人物卡名就不猜**（此前会按 2–6 字长度猜，把「破音」「语速拖长」当人名）。

测试：新增 `test/ninefield-smoke.mjs`（11 项），`node test/public-smoke.mjs` 仍 39/39。

## 0.16.319 — 2026-11-14

本地开发线同步（0.16.281 → 0.16.319）。本版发布时本地完整测试套件 **173 套件：172 通过 / 0 失败 / 1 显式跳过（exit 0）**。

**审核流程移除（v0.16.292）**

- 剧本修订稿审阅 / 分镜审核 / 资产多轮审核与审核工作台 / AI 审读入口全部删除；
- 保留批注（含删除）与提交优化；Agent 剧本草稿有实际改动自动落正式稿；
- 资产 `final` 锁保留并改名「锁定 / 已锁定」；旧 review 字段只读兼容；确定性检查与导出保留。

**内容与视觉**

- 世界观保存 payload 修复（v0.16.282）；世界观条目 / 规则 / 总述字数上限放宽至 5000（v0.16.294）；
- 视觉圣经参考图**取消数量上限**（v0.16.304；分析要求 ≥3 张，保留 50MB / 字段长度等技术保护）；
- 批注删除（v0.16.290）；载具（VEH）分类芯片（v0.16.312）。

**生成与任务**

- 生成任务状态回收、宿主 submit 异步化、status-all 快照对账、通知中心降噪（v0.16.288 – v0.16.300）；
- 生图提示词 MAIN / NEGATIVE / SCENESHEET 分段传递与展示图入口修复（v0.16.301 – v0.16.315）；
- 非 CHR 资产上传状态修复、上传成功误报修复（v0.16.318 / v0.16.319）。

**质量**

- 测试债清理：全量 173 套件 172 通过 / 0 失败 / 1 显式跳过（v0.16.319）。


## 0.16.281 — 2026-11-04

本地开发线同步（0.16.279 → 0.16.281）。本版发布时本地完整测试套件 **167 个：166 通过 / 0 失败 / 1 显式跳过（全部通过）**。

- 版本迭代修正与兼容性更新（详见代码变更）；
- 公开仓库结构 smoke 保持通过；产品文件与本版发布 tarball 内容一致；
- 工具 / 路由 / 技能 / 页签：33 / 79 / 19 / 14。

## 0.16.279 — 2026-11-03

本地开发线同步到公开仓库（0.16.10 → 0.16.279，开发迭代版本）。

- 工具面调整为 **33 个** `drama_*` 工具（如新增内容写作 `drama_write_content`，部分草稿工具合并）；
- 宿主路由 72 → **79**；随包技能 10 → **19**（新增资产体系/视觉圣经/音乐/剧本/Seedance 提示词/VSC 简报/圆桌等）；
- 界面页签 13 → **14**（创作组新增「视觉圣经」）；
- 素材与资产体系持续迭代：资产绑定 / 抽取 / 生成 / 迁移 / 调度、音频绑定、画布资产、备份与内容写入、
  技能配置与托管、上下文工程等模块；
- 公开仓库 CI 调整为「结构 smoke」（`test/public-smoke.mjs`，不依赖作者本机夹具）；
  完整行为测试套件（166 个）继续在开发环境运行。

## 0.16.10 — 2026-10-21

素材/资产体系与写路径安全的大版本（0.15.8 → 0.16.10）。工具面 34 → **35**（+`drama_asset_save`）；
宿主路由 69 → **72**（+`assets-import` / `style-save` / `asset-save`）；页签 14 → **13**；测试套件 41 → **53**。
全部 add-only，旧项目与旧行为保持兼容。

**素材与媒体**

- 素材登记仅项目内（外部绝对路径 / `..` / UNC / symlink 拒绝，历史外部登记只读兼容，v0.15.8）；
- 素材目录扫描 + 批量登记（v0.15.9）；一键导入 `assets-import`（≤50MB/件、SHA 去重、同名 `(2)`、登记失败回滚，v0.15.11）；
- 跨项目资产复用（`assets-import` source 模式，源项目只读，v0.16.7）与跨对象复制（资产卡 / 场景卡 / 风格 DNA，v0.16.8）；
- 视觉圣经图墙按类型分组（v0.16.4）、风格定向 / 冻结 / 解冻 `style-save`（423 硬锁 / 409 expectedHash / 解冻审计，v0.16.6）。

**内容与资产**

- 剧集契约新增**八大基本设定**（8 字段、各有上限、MD 条件段、context 摘要 ≤200 字，add-only，v0.16.3）；
- 资产多轮审核 `asset-save`（轮次 ≤20、审核哈希、导出仅 final 带最终提示词，v0.16.9）。

**安全加固**

- 全部写入口路径安全负例矩阵（v0.15.10）：`..` / 绝对项目外 / UNC / 设备路径 / 控制字符 / `%2e%2e` / `.aidrama` / 保留名 / symlink 逃逸，非法输入零写盘、错误不泄露绝对路径；
- 产物入库 `intake-artifact` 安全硬化（v0.16.1）：本地文件仅项目内；远端 URL 仅 http(s)、禁本机/内网/元数据地址、重定向 ≤5 跳且每跳复核、流式 ≤64MB、`sourceUrl` 清洗；
- 写路径加固 + 数据可靠性（v0.16.10）：登记表损坏降级只读、修复流程、账本渲染门禁等；修复 `drama_resolve_draft.result` 在旧版宿主工具输出校验下的失败（v0.15.8 起接受对象/数组）。

**界面**

- 页签收敛为 **13 页签 / 4 组**：创作（世界观 / 总纲 / 人物 / 剧本 / 分镜）、资料（素材库 / 记忆 / 草稿 / 账本）、
  交付（生成 / 检查导出）、高级（目录 / 工具卡片）；「剧集契约」并入世界观页。

**测试**

- 套件 41 → 53（新增登记收紧、扫描、路径审计、一键导入、入库硬化、图墙分组、跨项目/跨对象、八大设定、
  风格定向、资产审核、数据安全等）；`npm test` 全绿；
- CI：Node 22 / 24 × Windows / Ubuntu。

## 0.15.7 — 2026-10-20

Harness 兼容性修复 + 素材/媒体迭代（0.15.1 → 0.15.7），工具面 34 个、宿主路由 68 → 69（新增只读 `media-read`）。

**Harness 兼容性（v0.15.6 – v0.15.7）**

- 修复 DSH **0.2.1-rc.2** 下「短剧模式」每轮报 `unknown prompt variable "{{cwd}}"`：移除预设 persona 的 `cwd` 模板变量，仅保留跨版本可用的 `{{model}}`；
- peer 依赖改为允许升级的范围（`>=0.2.0-rc.2 <0.3.0`），不再锁死单个预发布版本；
- 新增 `preset-vars.mjs` 静态门禁：预设模板变量白名单 + peer 范围检查，防止回归。

**素材与媒体（v0.15.1 – v0.15.4）**

- 新增 `media-read` 本地安全只读通道（项目内相对路径、`realpath` 防 symlink 逃逸、图片/音频 MIME 白名单、≤8MB）；
- 资产卡新增 `media.images` / `media.thumbnail` / `media.audio`（add-only）；
- 素材库 2.0：旧登记与资产卡统一卡片视图、`assetId` 安全预览、筛选 / 搜索 / 排序 / 自动刷新；
- 视觉圣经专区（图墙 / 场景卡 / 角色卡音频试听 / 关键参考图）；
- 台词与音效板块重定位：台词并入「剧本」、配音稿迁至「交付 / 导出」，旧 `dialogue` 深链自动重定向。

**测试**

- 套件 36 → 41；CI 四组合。

## 0.15.0 — 2026-10-20

大规模功能更新（0.7 → 0.15 累计），工具面仍 34 个、宿主路由仍 68 个（add-only）。

- 分镜可选字段 + 情绪总控分组 sidecar；分镜提示词 MD 导入桥 / VCS 视图导出；
- 判据机器化（`presets/rules/*.json` 单一源）、分级检查、评测门禁、资产门禁；
- 9 类资产编号体系、资产卡、场景卡、五维风格 DNA、风格注入；
- 成本预估 + 三级闸门、成本档位路由、多集批量（幂等 / resume / 漂移检测）；
- 15 页签 / 4 组信息架构；测试 21 → 36 套件；CI 四组合。

## 0.6.3 — 2026-10-18

首个公开发布版本（first public release）。

- 阶段一：工作区、项目与目录树、内容模型与编辑、AI 能力与草稿区、「短剧模式」预设、导出与打磨；
- 阶段二：LibTV / NeoWoW 双后端适配层、生成编排（规划 → 提交 → 收敛）、预算台账与闸门、
  上游冲突保护与双主防护、面板「生成」页；
- 包契约齐备：`dsh.manifestVersion`、`dsh.bundle.patch` 双补丁、`dsh.client` 客户端半、`exports` 三入口；
- 测试：21 个套件。

## 0.1.0 – 0.6.2

内部迭代版本，未公开发布。
