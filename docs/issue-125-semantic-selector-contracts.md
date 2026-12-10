# Issue #125 — 生产语义选框状态与真实课程评测边界

**核对基线：** `main` = `138331df1ff86ac7fb15223cebc9ee90d0278952`（2026-12-10）

## 1. 当前生产状态

语义 selector 已不是孤立原型。PR #135 完成安全契约修正，PR #141 已将其接入生产视觉路径：

- `adapters/obsidian-pipeline.js#createVisualBridge` 只在 `visualAssets === true` 时创建视频裁图组件；仅当 `visualSemanticSelection === true` 时注入语义 selector。
- `application/visual-pipeline-bridge.js` 从当前视觉请求的 `relatedTopic`、`alt`、`purpose` 生成受限主题上下文，并将同一帧附近的字幕/ASR 作为语义上下文传入规划器。
- `application/visual-asset-coordinator.js#plan` 保留几何候选作为默认基线；显式启用时才调用语义 selector。语义区域仍必须通过相同的 `visual-completeness` 安全闸门，否则保留几何结果或按现有规则回退整帧。
- Provider 适配复用真实模型请求、图片输入能力检查、预算、取消信号和 `requestParams.actualUsage`；单任务最多 6 次语义调用，每次输出上限 768 tokens，思考关闭。
- 设置项「语义选框（实验）」已存在，默认关闭；必须同时打开「保存视频板书与例题截图」，更改后重载插件。设置说明已明确提示额外模型费用与 Golden Set 尚未验收。

相关实现与测试：
- [PR #135](https://github.com/RSLN-creator/video-margin/pull/135)
- [PR #141](https://github.com/RSLN-creator/video-margin/pull/141)
- `test/pipeline-assembly.test.cjs`：显式开关、禁用时不注入、文本模型不发出伪视觉请求。
- `test/visual-asset-coordinator.test.cjs`：selector 调用、完整性闸门、几何回退、任务级调用预算。
- `test/visual-semantic-selector.test.cjs`：坐标、安全边界、原图完整性复核、异常/取消回退、上下文 allowlist。

## 2. 目前不能宣称的结果

现有 `_work/visual-batch-summary.json` 只有 24 张样本，`figureBlocksTotal=0`、`pairScaleFired=0`。它只能说明当时这批文字/公式帧的几何裁剪产生了 24 个结果，不能证明题干与图形配对质量。

截至上述 main 基线，仍缺少：
- 至少 20 张人工标注的真实课堂帧，其中至少 5 组题干+图形配对；样本需覆盖公式、板书、示意图/电路、坐标图/表格、播放器遮挡等不同情况。
- 同帧对照的几何基线、纯语义选框、网格/边界细化、几何+语义混合结果。
- 客观区域指标、模型实际 calls/tokens/latency 与 fallback 统计。
- 隐去策略身份后的人工盲评：关键符号/文字/箭头是否完整、是否误含相邻内容、语义归属是否正确、图是否可读。
- 真实 Vault 内持续使用验收。

**当前 production selector 是 opt-in 实验能力，不是已经证明更优的默认算法。不得打开默认值，也不得把假模型测试当作视觉质量证据。**

## 3. 可重复评分接口

本 PR 增加 `tools/visual-golden-set-evaluator.cjs`。它不读取图像、不访问网络、不调用模型；只校验人工标注与探针输出，然后统一评分。

运行：

```sh
npm run eval:visual -- --manifest <golden-set.json> --results <strategy-runs.json> --out <report.json>
```

Manifest 使用 `schemaVersion: 1` 与 `cases[]`。每个 case 必须含唯一 `id`、库内相对 `framePath`、`atMs`、`category`、`target` 和一个或多个人工标注的 `expectedRegions`；每个区域含语义 `role` 与原始帧归一化 `bbox: [x,y,w,h]`。验证器强制至少 20 帧与 5 个真正同时标有 `question`、`figure/diagram/chart/graph/circuit/table` 的配对样本。

Results 使用 `schemaVersion: 1` 与 `runs[]`，一行代表一个 case × strategy；策略名称固定为：
- `geometry`
- `semantic-one-shot`
- `grid-refine`
- `geometry-semantic-hybrid`

每行记录 `status`、`predictedRegions`、`calls`、`usage`、`elapsedMs`、`fallback`。人工盲评字段放入 `humanReview`。评分器使用 IoU 阈值 0.5 的一对一匹配，报告 precision/recall/mean IoU/role accuracy、预测区域面积比、fallback rate、calls、tokens、按币种拆分的实际/估算成本、p50/p95 latency，以及人工复核计数。缺少的策略和样本会明确显示为 `not-evaluated` / `missingCases`，不填造结果。

注意：网格/边界细化策略目前尚无生产实现。评分器支持登记它为 `not-implemented`，但这不代表已实现或跑过。IoU 不能替代人工判断公式上下标、电路连线、图中标注和题图语义完整性。

## 4. 后续执行顺序

1. 本地 AI 在隔离 Vault 建立并审校 Golden Set manifest，先确认样本数、题图配对、类别覆盖和人工 bbox。
2. 采集同一组帧上的 geometry 与当前 production hybrid 结果；纯语义结果由同一 provider adapter、相同预算和完整性闸门运行；对 grid/refine 明确记录实现状态。
3. 导出四路线结果 JSON，运行统一评分器，再由不知道 A/B/C/D 对应算法的人做盲评。
4. 只有数据证明某路线在完整性、误含、成本与延迟上有优势，才讨论默认策略。语义 selector 默认仍关闭。

本 Issue 继续保持 open。CI 只验证代码契约与评分器，不替代真实模型网络、真实课堂帧、真实 Vault 或人工盲评。
