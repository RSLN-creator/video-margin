# 视觉素材管线

2026-12-08。对应《多模态学习笔记质量规范》第三部分，描述"从视频帧到笔记里的图"这条链。

---

## 1. 全链路

```
原始帧（已有 evidence-frame-NNN）
   │
   ├─ 版面线索提取  adapters/frame-layout.js#extractLayout（canvas 解码由 obsidian adapter 注入；文本/图形块与 UI 遮挡分析）
   │
   ├─ 候选规划      ai/visual-region-planner.js
   │     文本块合并 → 图形块 → 四尺度扩边 → 排除区 → NMS → 可解释评分
   │
   ├─ 完整性判定    ai/visual-completeness.js
   │     7 项检查 → 取舍 → 不达标则整帧回退
   │
   ├─ 裁剪执行      adapters/frame-cropper.js（canvas 解码/编码由 obsidian adapter 注入）
   │
   ├─ 格式嗅探      infrastructure/asset-store.js  sniffImageMime
   │     只看魔数，不信裁剪器自报的 mime
   │
   ├─ 落盘          AssetStore.saveVisual
   │     内容哈希命名 + 配额 + 幂等
   │
   ├─ 资产对象      contracts.createVisualAsset
   │     强制 provenance.algorithm / region / atMs
   │
   └─ 插入正文      note/visual-embedder.js
         resolveRequests → 存在性校验 → ![[路径]] + 图注
```

## 2. 两级身份，不可合并

| 身份 | 由什么决定 | 复用规则 |
| --- | --- | --- |
| `assetId` | 图片内容 SHA256 | 同一画面复用同一个文件 |
| `evidenceId` | 时间点（`evidence-frame-120000`） | 02:00 与 02:30 是两次不同证据 |
| `visualId` | 裁剪决策身份（`crop:<evidenceId>:<量化区域>`） | 同一帧的不同裁剪是不同素材 |

三者分开的理由不同：

- **assetId 与 evidenceId 分开**：复习时要跳到正确时间点。合并会导致
  "这张图属于第 3 分钟"变成不可判定。
- **visualId 与 assetId 分开**：两张不同裁剪碰巧字节相同（截了同一块板书）时，
  文件只存一份，但它们在笔记里是两个位置的两张图。合并会让第二张"消失"。

`visualId` **刻意不含 score**：评分算法换版本会导致 id 漂移，
那样"同一区域"会被重复保存成两条资产。

## 3. 坐标：归一化，相对原始帧

区域用 `x, y, w, h ∈ [0, 1]`，相对**原始视频帧**，不是缩放后的显示尺寸。

原因：播放器窗口一变，按显示尺寸算的区域物理内容就变了，历史证据全部错位。
`regionToPixels` 是唯一的归一化 → 像素换算点，取整只在那里做一次。

## 4. 完整性检查的七项

| 检查 | 判据 |
| --- | --- |
| 文字截断 | 文本行与区域有交集但未被完全包含（2% 容差吸收版面抖动） |
| 公式触边 | 公式块边界贴到区域边缘 |
| 图形触边 | 图形块边界贴到区域边缘 |
| 标注缺失 | 标注块未被区域包含 |
| 误含相邻题目 | 与其它候选的文本行重叠 |
| 分辨率不足 | 像素尺寸低于下限 |
| 无关内容过多 | 无关面积占比超阈值 |

**能力上限**：这些判据判不了"电路图导线是否被切断"。
那需要图结构理解，超出确定性方法的范围。当前策略是触边即不通过、回退整帧——
宁可给整帧，也不给一个看起来完整但拓扑被切断的图。

## 5. 失败与取舍

| 情形 | 行为 |
| --- | --- |
| 候选全不达标 | 回退整帧（`fallback: 'full-frame'`） |
| 置信度介于合格与确信之间 | 采纳但标"待复核" |
| 裁剪器抛错 | 记失败，其余候选继续 |
| 格式不是 PNG/JPEG/WebP | `UNSUPPORTED_FORMAT`（不是"文件损坏"） |
| 配额超限 | `QUOTA_EXCEEDED`，已落盘的图保留 |
| 取消 | 返回 `CANCELLED` + 已真正落盘的那几张 |

**取消时保留已落盘资产**是有意的：它们不是半成品，删掉才是丢证据
（规范 §6.2 第 11 条）。

## 6. 插入规则

- 路径只由程序给。模型返回的字符串只用于**匹配**，从不参与路径拼接。
- 插入前 `assetStore.has(path)` 校验；查不到就不引用，改为标"待补充图示"。
- 同一 `assetId` 不重复插入（从正文自身扫描，不依赖调用方记得传参）。
- 只用 `![[库内相对路径]]`，不用 `![](相对路径)`——
  后者按当前文件相对位置算，笔记挪目录就全断。
- 嵌入发生在 `normalizeSection` **之前**，因此继续受"只追加"与组装校验约束。

## 7. 当前未完成的部分（按 2026-12-10 main 核对）

| 缺口 | 影响 |
| --- | --- |
| 真实视觉 Golden Set | 当前报告的 24 帧中 `figureBlocksTotal=0`、`pairScaleFired=0`，不能证明题干+图形配对或复杂图完整性 |
| 几何/纯语义/网格细化/混合对照 | 当前已有几何基线与 opt-in 语义混合生产路径；网格/边界细化尚无独立生产算法 |
| 人工盲评 | 尚无跨策略隐藏身份的完整性、相邻内容误含、语义归属和可读性统计 |
| 跨帧去重 | 同一板书在多帧可能各自产生资产记录，仍需评估和治理 |
| 真实 Vault 验收 | 自动测试和隔离探针不能替代用户实际课程中的长期体验 |

## 8. 语义选框（实验，默认关闭）

PR #141 已将 provider-independent selector 接入生产：`settings.visualSemanticSelection` 必须显式为 true，且 `settings.visualAssets` 也必须开启。适配层复用模型图片输入检查、预算、取消和实际 usage；每个任务最多 6 次语义调用。模型给出的区域只有通过同一 `visual-completeness` 检查才会替换几何候选，失败时保留几何基线或整帧回退。

这条路径仍不等于质量验收。真实 Golden Set、同帧策略对照和人工盲评尚未完成，因此不得默认打开或宣称语义选框已经优于几何算法。详见 `docs/issue-125-semantic-selector-contracts.md`。

## 9. 评分器

`tools/visual-golden-set-evaluator.cjs` 对人工标注 manifest 与各策略探针输出做一对一 IoU 评分，并汇总区域 precision/recall、语义角色、fallback、模型 usage/latency 与人工盲评。它不读取图像、不调用模型；缺少策略会明确标为未评测。命令与 JSON 契约见 `docs/issue-125-semantic-selector-contracts.md`。
