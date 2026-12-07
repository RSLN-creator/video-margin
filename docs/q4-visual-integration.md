# Q4 · 统一多模态 Pipeline 接线与验收

2026-12-08。对应规范第五部分（图文统一笔记生成架构）、第六部分（架构约束）、
第九部分 Q4、第十部分（工程纪律）、第十一部分（验收报告格式）。

---

## 一、接线点只有一个，位置是有讲究的

```
PipelineCoordinator.commitDraft(job, draft)
  │
  ├─ ① enrichVisuals(job, draft)          ← Q4 新插入
  │      ├─ visualBridge.enrich()
  │      │    ├─ visualAssetCoordinator.plan / materialize
  │      │    └─ visualEmbedder.embedVisuals   → 正文里出现 ![[...]]
  │      └─ 恒返回草稿；失败则原样返回并在末尾标"待补充图示"
  │
  ├─ ② normalizeSection(draft)             ← 原有：章节去重
  ├─ ③ assembleBlock / mergeIntoNote       ← 原有：只追加
  ├─ ④ validateAssembly                    ← 原有：历史行不得被改
  ├─ ⑤ expectedNoteDigest → COMMITTING     ← 原有：崩溃认账
  ├─ ⑥ notes.commit (CAS)                  ← 原有：并发编辑拦截
  └─ ⑦ COMMITTED + recordCoverage          ← 原有
```

### 1.1 为什么放在 ② 之前，而不是 ⑦ 之后

规范 §5.3 要求"Markdown 组装器必须确保图片资产实际存在……插入位置真实存在……
图片不重复插入"。如果放到 ⑦ 之后（成品出来再往里塞图），就必须：

- 绕开 `assembleBlock` 的段落处理 → 在"只追加"通道旁边开第二个写入口；
- 重新做一次 `validateAssembly` 级别的校验 → 或者干脆不做校验。

两条都是规范 §6.1 第 1 条与 §5.3 明确禁止的。放在 ② 之前，图片就成了正文的一部分，
继续受 ③④⑤⑥ 全部约束——**不需要为图片单独写一套安全机制**。

这正是"整体解优于局部补"的一例：把图当成正文，所有既有护栏自动适用。

### 1.2 未装配时零改动

`enrichVisuals` 在 `this.visualBridge` 为空时 `return draft`（同一个对象，不做复制）。
有专项测试断言这一点：

```js
test('enrichVisuals 未装配时原样返回同一对象（零改动）', ...);
```

装配后也有测试保证"没接桥就不该有任何新标记"。
因此"没有视觉能力"和"视觉能力坏掉"是两种可区分状态。

## 二、失败语义：视觉绝不能拖垮知识

规范 §1.3 给产品原则排了优先级：

1. 内容正确，不制造错误知识
2. **课堂证据完整，不丢失题目、公式、图形和推导**
3. 学习笔记能独立阅读
4. 新旧内容连续，不覆盖历史
5. 图片真实、完整、清晰且可追溯
6. 任务可恢复、数据可持久化
7. 性能、成本、界面体验

图片在第 5 位，知识在第 2 位。因此"图没生成出来"绝不能导致"这段知识写不进去"。

实现方式是三段防御：

| 防御 | 位置 | 行为 |
| --- | --- | --- |
| 1 | `VisualPipelineBridge.enrich` | 契约是**永不抛错**，失败转成 `{outcome:'failed', reason}` |
| 2 | `PipelineCoordinator.enrichVisuals` | 万一 bridge 还是抛了，catch 后返回原草稿，错误进 `stateErrors` 留痕 |
| 3 | `note/visual-embedder` | 图片不在磁盘就跳过并记 skip，不产生坏链接 |

三段都有测试，且第 2、3 段用**故意违反契约**的替身验证（抛错的桥、删历史正文的桥）。

### 2.1 一个自己测出来的空洞

初版只在"找不到对应图片"时写缺图标记。自测发现一个空洞：

> 图片确实生成了、也匹配上了，但落盘校验失败（文件不在磁盘）→
> 正文里既没有图、也没有任何提示。

读者会以为这段本来就不该有图。补了 `skippedVisualNote`，
现在"找到了但用不了"也会写进正文并说明原因。

这个缺陷不是设计推演出来的，是跑测试撞出来的——记在这里是因为它说明
"两类失败要分别处理"这件事很容易漏。

## 三、规范 §5.2 的硬约束：AI 不得决定磁盘路径

> AI 不得自行决定最终磁盘路径，也不得伪造已经保存的图片资产。
> 建议由模型返回结构化的视觉需求……AI 不输出真实文件路径，
> 程序通过已经验证的资产 ID 解析本地路径。

实现：

- 提示词的 `OUTPUT_SCHEMA` 里 `visualRequests` **没有 path 字段**，
  并在注释里写明"它只表达需求，不带任何文件路径——路径由程序按已落盘的资产解析"。
- `note/visual-embedder.js` 的 `toEmbed(path)` 只接受**程序自己产出的** `asset.path`
  （来自 `createVisualAsset` 校验过的对象）。模型返回的字符串走 `resolveRequests`
  只用于**匹配**（比对 evidenceId 或 alt 文本），从不参与路径拼接。
- 有测试「外部来源图片不得混入视频裁切链路」守着来源边界。

## 四、规范 §6.2 十二条硬性规则对照

| # | 规则 | 结论 | 证据 |
| --- | --- | --- | --- |
| 1 | `main.js` 只负责装配和生命周期 | ✅ 未把新逻辑写进 main.js | 本轮 main.js 零改动 |
| 2 | `domain/` 不依赖 Obsidian、DOM、网络 | ✅ | CI grep 空输出 |
| 3 | 纯逻辑模块不直接访问宿主 API | ✅ | `ai/visual-*.js` 无 obsidian require |
| 4 | UI 不直接操作 JobStore/AssetStore/模型 | ✅ | 本轮未涉 UI；状态经 `onState` |
| 5 | 模型服务通过适配器接入 | ✅ | 视觉层**不调模型**，规避了这条 |
| 6 | 外部图片必须通过安全下载层 | ✅ | `image-download.js` 是唯一出口 |
| 7 | 每模块有明确输入输出与错误边界 | ✅ | 各模块 `FAILURE_CODE` 枚举 |
| 8 | 不允许静默吞错 | ✅ | `check:catch` 通过；bridge 错误进 `stateErrors`/`onError` |
| 9 | 不得把未完成图片任务伪装成成功 | ✅ | `ok:false` + `outcome:'failed'`，有测试 |
| 10 | 不得用临时 URL 代替已持久化资源 | ✅ | 引用前 `assetStore.has(path)` 校验 |
| 11 | 核心状态与持久化数据唯一事实来源 | ✅ | 沿用 JobStore；视觉状态不另存 |
| 12 | 新状态需要合法迁移与恢复策略 | ⚠️ | **视觉状态未持久化**，见 §5.1 |

### 4.1 第 12 条的缺口（如实标注）

视觉处理结果（`VisualPipelineBridge.last`）只在内存里，**没有进 JobStore**。

这意味着：插件重启后，视觉处理结果丢失，需要重新处理一遍（资产文件仍在，
`saveVisual` 按哈希去重重写同一文件，因此不会产生副本，但会重复裁剪）。

为什么没做：规范 §6.3 明确"禁止把图像二进制、Base64 或完整图片数据直接塞进 JobStore"，
而视觉资产是**可重建的派生物**——帧还在、区域还是确定性的，重算即可。
把 visualId 列表持久化能省掉重算，但会引入一个新的持久化字段与迁移，
价值不足以在本轮冒险。

**这是有意的取舍，不是遗漏**，但如果要"任务可恢复"覆盖到视觉层，需要补。

## 五、五层测试覆盖（规范 §8）

| 层 | 规范要求 | 本轮状态 |
| --- | --- | --- |
| §8.1 单元 | 坐标换算、候选框、边界裁切、评分、低质量拒绝、去重、SHA256、格式检查、资产元数据、搜索解析、来源记录、Markdown 插入、提示词规则、JSON 合同、输出质量 | ✅ 全部有 |
| §8.2 集成 | 证据 → 候选 → 完整性 → AssetStore → NoteDraft → Markdown | ✅ 有（Fake Adapter + 真实业务模块） |
| §8.3 故障注入 | API 超时、无效图片、下载中断、保存失败、JSON 截断、重试、卸载、并发编辑、账本损坏、资产丢失、重复下载 | ✅ 大部分有；视觉层覆盖超时/非法格式/配额/取消 |
| §8.4 Golden Set | 写作样本 + 视觉样本；自动采纳样本人工抽检 | 🟡 写作样本已建 24 条；**视觉样本未建**；**人工抽检未做** |
| §8.5 Obsidian 实机 | 11 项 | ❌ 一项未做 |

### 5.1 §8.4 的缺口

规范要求"对于所有自动采纳样本，必须人工抽检，尤其是电路连接、公式上下标、
题干边界和图表标注"。

**没有视觉样本集，也没有人工抽检过任何一张裁切图。** 原因：没有真实帧、
没有实现裁剪器，产不出真实图片。

这一条不能靠单测替代——单测证明"逻辑按设计走"，不证明"裁出来的图能用"。

## 六、当前状态（五档分开）

| 档 | 结论 |
| --- | --- |
| **已实现** | 接线点、bridge、embedder、失败防御三段 |
| **已测试** | `visual-embedder` 17 + `visual-pipeline-bridge` 13 + `visual-wiring` 5 = 35 项；含对抗输入 |
| **已接线** | 🟡 `commitDraft` → `enrichVisuals` 已接；但真实装配（`adapters/obsidian-pipeline.js`）里 `visualBridge` 仍为 `null`，因为 `visualCoordinator` 依赖的两个提取器未实现 |
| **已实机** | ❌ 未做 |
| **已验收** | ❌ 未做 |

### 6.1 为什么装配里还是 null

`adapters/obsidian-pipeline.js` 的 `createPipeline2` 需要注入：

- `visualCoordinator`（有，`application/visual-asset-coordinator.js`）
- 但它的 `cropper`（canvas 裁剪）与版面线索提取器（OCR/连通域/UI 遮挡区）**未实现**

如果在装配里传一个 `cropper: null` 的协调器，`enabled` 会返回 true，
然后每次提交都在 `materialize` 阶段失败并写"待补充图示"——
那会让**每一段笔记都多出一行无意义的缺图提示**，比不接更糟。

因此选择不接，并在文档里写清原因。这是"宁可不做，也不做半件坏事"。

**要真正接上，需要先补**：`adapters/frame-layout.js`（版面线索）与
`adapters/frame-cropper.js`（canvas 裁剪）。这两件都在 Obsidian/Electron 侧，
本轮未做。
