# Q0–Q4 整改验收记录（2026-12-08）

对应审查基线 `bf83d58`，整改分六刀提交：

| 提交 | 内容 |
| --- | --- |
| `b4a4f15` | S1 嵌入过滤调用绕过 + DNS Rebinding |
| `e84e7d4` | S2 视觉链路闭合 |
| `4eb7d6c` | S3 外部图片链路 + 结构化许可 |
| `d7a55e4` | S4 收口为单执行链路 |
| `1af321d` | S5 实机四缺陷 + 栅格标定 |
| `803b92a` | S5 端到端验证 + 字段名接缝 |

规模：32 个文件，+4741 / −154。

CI（GitHub Actions，三道闸门）六次全部 `success`。

本文只记录**实际执行过**的验证，并明确标注未验证项。状态定义与
`ACCEPTANCE.md` 一致：

- 已实现：代码在仓库里
- 已测试：有自动化用例守行为
- 已接线：真实运行路径会走到
- 已实机：在 Obsidian Electron 里跑过
- 已验收：以上全部成立且有人读过结果

---

## A. 本轮整改范围

| 项 | 审查问题 | 处理 | 提交 |
| --- | --- | --- | --- |
| P1-1 | HTML-only 草稿绕过嵌入过滤 | 判据改由过滤器自身推导；故障时兜底剥离而非放行 | `b4a4f15` |
| P1-2 | DNS Rebinding | 连接钉死已校验 IP，主机名保留供 SNI/证书 | `b4a4f15` |
| Q2-A | layouts 未传进规划器 | 新增 extractLayouts，逐帧提版面后再 plan | `e84e7d4` |
| Q2-B | 适配器作为 settings 函数引用 | 设置只存参数，能力由装配层创建注入 | `e84e7d4` |
| Q2-C | 资产路径身份不统一 | 新增 domain/asset-key 作唯一推导点 | `e84e7d4` |
| Q3 | 外部图片进不了正文 | 桥接外部协调器，两种来源分流图注 | `4eb7d6c` |
| Q3 | 许可只有单一 status | 结构化 allowCommercial/allowModify/shareAlike | `4eb7d6c` |
| 架构 | 新旧链路并存 | 先迁两项功能，再删旧分支 | `d7a55e4` |
| — | 实机跑出 5 个真实缺陷 | 见 E 与 E2 两节 | `1af321d` `803b92a` |

---

## B. 已实现的功能（代码事实）

- `adapters/frame-layout.js`（667 行）：内容带、播放器 UI 条、文本块、图形块提取。
  纯几何，不引入视觉大模型。
- `adapters/frame-cropper.js`（约 420 行）：内置 PNG 编解码 + 平台 canvas 路径。
- `domain/asset-key.js`：资产身份唯一推导点，含 Obsidian wiki 语法字符处理。
- `domain/image-license.js`：新增 `CONDITIONS_BY_NORMALIZED` 与 `checkUsage`。
- `note/visual-embedder.js`：`externalCaptionBlock`，外部图带来源与许可义务。
- `main.js` 的 `afterSegmentCommitted`：迁入每日笔记关联与朗读。

## C. 已测试（自动化）

`node tools/test-counts.cjs` 实测：

```
逻辑测试（test/logic.test.cjs）  53 项  通过 53  失败 0
Node 测试（node --test）         854 项  通过 854  失败 0
npm run test:core 合计           907 项
npm run test:future              28 项  通过 28  失败 0
测试文件：脚本引用 58 个 / 磁盘 58 个  ✅ 一致
```

本轮新增 40 项：

| 文件 | 项数 | 守什么 |
| --- | --- | --- |
| `frame-layout.test.cjs` | 13 | 内容带、UI 条、文本块切分、失败码 |
| `frame-cropper.test.cjs` | 11 | 裁剪位置、越界夹取、非 PNG 失败语义 |
| `asset-key.test.cjs` | 9 | 单层目录、中文保留、代理对截断、三类来源一致 |
| `visual-source-priority.test.cjs` | 7 | 截图优先、外部补充、无主题词不联网 |
| `single-pipeline.test.cjs` | 6 | 单链路、旧方法已删、功能已迁 |
| `embed-sanitizer.test.cjs`（增） | 4 | hasEmbedSyntax 判据、lastIndex 状态、兜底剥离 |
| `image-download.test.cjs`（增） | 6 | 钉死地址、真实 socket 反证、无 globalThis.fetch |
| `image-license.test.cjs`（增） | 7 | 结构化条件、四许可差异、checkUsage 语义 |
| `visual-embedder.test.cjs`（增） | 6 | 外部图进正文、来源与许可图注 |
| `visual-wiring.test.cjs`（增） | 3 | HTML-only 草稿仍过过滤、故障不丢正文 |
| `pipeline-assembly.test.cjs`（改） | 4 | 按新契约重写：不再从 settings 读函数 |

另外：`check:catch` 扫 43 个文件无命中；`npm run build` 产物 624.2kb。

## D. 已接线（真实运行路径会走到）

- `createPipeline2` 创建视觉桥时注入 `decodeFrame` / `decodeCrop` / `encodeImage`
  （来自 Obsidian canvas），并把外部图片协调器传给桥。
- `PipelineCoordinator.enrichVisuals` 用 `job.courseAssetKey` 作资产目录，
  不再用原始 `courseId`。
- `main.js` 的 `generate` 直接指向 `ingestIntoSegment`，双链路分岔已删。
- `setupPipeline2` 首次装配置 `settings.pipeline2 = true` 并落盘。

## E2. 端到端实机验证（本轮新增，已通过）

工具：`tools/visual-e2e-probe.cjs`。它调用 `coordinator.enrichVisuals` +
`coordinator.commitDraft`，走**真实提交路径**，而不是逐段手动拼装。

环境：隔离 Vault `vm-isolated-vault`，真实课程帧
`Video Notes/_assets/bilibili_BV1Jc6TYoEzQ_p3/sha256-ef9e492816c00c24.jpg`（132,660 字节）。

实测结果：

```
enrichVisuals  outcome: succeeded, inserted: 1, skipped: 0, pendingNote: false
落盘资产        sha256-c967abe6bca1e124.png（1174×586，536,376 字节）
commitDraft    ok: true, status: committed
笔记            62 字节 → 231 字节，手写基线原样保留
正文嵌入        ![[Video Notes/_assets/bilibili_BV1Jc6TYoEzQ_p3/sha256-c967abe6bca1e124.png]]
                *高斯定律板书*
嵌入文件存在    true
```

人眼确认插图内容：标题「2.2 电场的高斯定律」、积分形式的红笔圈画、微分形式与
右侧两条结论完整；顶部广告横幅已去除。

**这次端到端跑出的第 5 个真实缺陷：字段名接缝**

协调器 `plan()` 返回 `{ ok, frames, skipped, reasons }`，而桥读的是
`planInfo.planned` —— 读到 `undefined` 后当空数组处理，于是每一段都报
「计划 0 帧」。模块全对、数据流断在一个字段名上。

单测为什么没抓到：测试替身按 `planned` 造返回值，正好盖住缺陷。
修法是两种形状都接受，并补一条用协调器**真实**返回形状（`frames`）的用例。

## E. 分段实机验证（Electron）

在隔离 Vault `vm-isolated-vault` + 真实 Obsidian 1.15.1 + `--remote-debugging-port=9333`
里执行。新构建 `main.js` 641,139 字节，SHA256 与 `dist.main.js` 一致后复制进库。

**已验证成立：**

| 项 | 结果 |
| --- | --- |
| 插件加载与装配 | `bridge: true`、`bridgeEnabled: true`、`status: 已启用（isolated）` |
| canvas 解码 | 640×360 JPEG → 192×108 RGBA（82,944 字节），`createImageBitmap` 可用 |
| 版面提取 | 真实课程帧产出 4 个文本块 + 1 个排除区，`frame-layout/1` |
| 区域规划 | 1 个候选，`kind: text`，`score 0.7794`，`fallback: null`（不再整帧回退） |
| 裁剪 | 1174×586 PNG，536,376 字节，魔数 `89504e47` 正确 |
| 裁剪质量 | 人眼确认：横幅已去除，标题/公式/正文完整 |

**实机跑出 4 个真实缺陷（均已修）：**

1. `overlapFraction is not defined` — 新函数用到了 planner 里才有的工具函数，
   在 Electron 里直接抛错，视觉链路整段失败。已改用本文件的 `overlapRatio`。
2. 192 宽栅格把整屏板书合并成**一个覆盖 88% 画面的块**。640 宽才分出 4 块
   （最大块 35%）。所以 `DEFAULT_GRID_WIDTH` 从 192 改为 640，
   并实测耗时 17.9ms 确认可接受。
3. UI 条判据先找边缘再找均匀区，方向反了 —— 纯色条开头没有边缘，
   循环第一步就退出，顶部条**一次也没被识别**。改为先接受均匀行、再确认收尾边界。
4. 带文字的红底横幅内部边缘强度和正文一样高（0.4），"内部均匀"判据永不成立，
   横幅被并进板书一起裁出。新增路径 B：横贯且亮度持续偏离内容的窄带。

另外修复了"UI 条吃掉整块板书"：原先与 UI 条重叠超 60% 的文本块被整块删除，
真机里横幅与板书被合并成同块，导致 `textBlocks` 归零。改为
`trimAgainstExclusions`：把块被覆盖的一段裁掉，剩余部分仍作候选。

**仍未实机验证：**

- 完整跟随（点工具栏按钮 → 自动采集 → 自动落笔）尚未跑通；
- 删掉旧分支后，真实跟随是否仍能写笔记未确认；
- 迁入的两项收尾（每日笔记关联、朗读）未实机确认；
- 真实 Electron 重启后的任务恢复未验证。

## F. Golden Set 真实模型对照（本轮新增实测）

工具：`tools/golden-set-live.cjs`（新增）。真实调用 DeepSeek `deepseek-flash`，
提示词版本 `3.0.0`，与真实链路同预算（`max_tokens: 4000`、`thinking: disabled`）。

实测结果：

```
24/24 请求成功，finish_reason 全部 stop（无截断）
输入+输出合计 82,893 tokens
生成正文平均 486 字，平均最长段落 164 字
公式总数 186 处（块级 + 行内）
旁观者叙述（"老师说"类）命中 0
元叙述（"下面进入例题"类）命中 0
模板化小标题命中 0
待核对标记 4 处
公式无推导警告 8 项（24 个样本里 8 个）
```

**诚实声明**（报告 `disclosure` 字段同样记录）：

- 样本来自 `ai/golden-set.js` 的**构造样本**，不是真实课程录制片段；
- 样本里的截图只有路径占位，**模型没有看到任何像素**；
- 因此本结果只证明「提示词在真实模型上能产出合规结构」，**不构成教学质量验收**。

七维质量里只有两项部分可机检，事实准确性、逻辑完整性、教学价值、例题完整性、
公式正确性四项必须人读。本轮没有做人工评分，所以不能声称 4.2/5 目标已达成。

一个真实发现：8/24（33.3%）样本出现「正文含公式但无推导表述」。这是提示词
目前的真实短板，应作为下一轮提示词改进的输入，而不是当作测试噪声忽略。

## G. 重启恢复（本轮新增，真实进程验证）

工具：`tools/restart-probe.cjs`（`prepare` / `verify` 两阶段，中间由外部真实杀进程）。

流程：
1. 在隔离库造一条「生成中途被打断」的任务：`captured → persisted → queued → generating`，
   账本写入磁盘（474,144 字节）；
2. `Stop-Process -Force` 杀掉全部 Obsidian 进程，确认进程数为 0；
3. 用 `--remote-debugging-port=9333` 重新启动同一个隔离库；
4. 重新连上后读任务状态与 `resume()` 结果。

实测结果：

```
任务 ID        job:restart:restart-1796700802556
重启前状态     generating
重启后状态     queued          ← resume() 按合法迁移回滚入队
任务仍存在     true
resume()       resumable 2, blocked 0, unbound 0, committed 74, failed 1, cancelled 0, errors []
笔记           51 字节，手写基线原样保留
账本           474,144 → 474,140 字节
```

`committed 74` 是隔离库里此前的历史任务，恢复流程没有把它们重新入队
（这一点很关键：把已提交任务重跑一遍会造成正文重复追加）。

既有单元级故障覆盖（`p1a-crash.test.cjs`、`e3-recovery.test.cjs`）本轮全过。

## H. 遗留问题

| 级别 | 问题 | 现状 |
| --- | --- | --- |
| P1 | 完整跟随未跑通 | 视觉链路每段与端到端都验过，但没跑过一次真实跟随 |
| P2 | 33.3% 样本公式无推导 | 提示词短板，需下一轮改进 |
| P2 | 外部图搜索未联调真实接口 | Provider 契约有，真实服务未跑；`externalImages: false` |
| P2 | 资产去重仍主要靠内存 Map | 重启后的去重与配额未验证 |
| P2 | 旧资产目录未迁移 | 库里 `bilibili…#p7` 与 `vault_.mp4` 仍存在，旧笔记坏图未修 |
| P3 | 图片下载备用读取路径 | `arrayBuffer()` 分支仍在（平台路径用得到） |

## H2. 实机中发现的历史残留（修复前的证据）

隔离库里存在两种资产目录命名，是"资产身份不统一"这一缺陷的直接证据：

```
bilibili_BV1Jc6TYoEzQ_p3     ← 新代码的清洗结果（65 张）
bilibili_BV1Jc6TYoEzQ#p7     ← 旧代码路径，`#` 未替换（18 张）
vault_.mp4                   ← 更早的缺陷：中文被清成下划线
```

`#` 会让 `![[…/x.png]]` 在 Obsidian 里被解析成标题锚点，图片不显示且不报错。
`domain/asset-key.js` 已修复，但**库里已有的旧目录不会自动迁移**——
引用它们的旧笔记仍会显示坏图。迁移脚本本轮未写，属于遗留项。

## I. 本轮可以声称的

- 两处安全缺陷已修，且有真实 socket 级反证；
- 视觉与搜图的**模块与数据流**已闭合，不再有"传了 null 就静默跳过"的断点；
- 架构已收口为单链路，删旧代码前迁移了两项在用功能；
- 提示词在真实模型上 24/24 可解析、无旁观者叙述、无元叙述；
- **视觉链路的每一段都在真实 Electron 里单独跑通**：解码 → 版面 → 规划 → 裁剪；
- **视觉链路端到端在真实提交路径上跑通**：enrichVisuals → 落盘 → commitDraft →
  正文出现嵌入 → 嵌入文件存在 → 人眼确认插图内容正确；
- **真实进程重启后任务恢复正确**：`generating` → `queued`，
  已提交任务没有被重复入队。

## J. 本轮不能声称的

- 不能说"点工具栏跟随就能出图"——完整跟随没跑过；
- 不能说笔记质量达标——没有人工评分；
- 不能说性能可接受——只测了单帧提取耗时（17.9ms），没有端到端时延；
- 不能说旧笔记里的坏图已修——旧目录未迁移；
- 不能说外部图搜索可用——真实搜图接口未联调。

按 `ACCEPTANCE.md` 的状态定义：视觉链路处于 **已实现、已测试、已接线、
已实机（端到端）**；任务恢复处于 **已实机（真实进程重启）**。
仍缺的一跳是「点工具栏跟随 → 自动采集 → 自动落笔」的完整跑通，
以及外部搜图的真实接口联调。
