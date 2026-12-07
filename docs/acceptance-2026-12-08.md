# 验收记录

> 本文是各轮工作的真实验收记录。每条必须能对应到可复现证据。
> **"测试全绿"不等于"功能已完成"**——五档状态必须分开写。

## 2026-12-08 · 多模态素材层（Q0–Q4）

依据《Video Margin · 多模态学习笔记质量规范与技术实施总纲 V0.1》推进。

### 基线

| 项 | 值 |
| --- | --- |
| commit（起） | `2491564797d0df4592433162a8bd091f623496c6` |
| 分支 | `main`，基线时工作树干净 |
| 版本 | 0.4.12（未升版本号：本轮未发布） |

### 本轮实际执行的命令与结果

```
npm run test:core
  逻辑：53 passed, 0 failed, 53 total
  Node：tests 778, pass 778, fail 0
  退出码 0

npm test（含 future）
  test:core 同上
  test:future: tests 28, pass 28, fail 0
  退出码 0

npm run check:catch
  ✅ 自测 11 项样本通过
  ✅ 扫描 40 个文件，无命中
  退出码 0

npm run check:stats
  ✅ 表格全部数字自洽
  退出码 0

npm run build
  dist.main.js 566.8kb
  退出码 0
```

架构边界自查（与 CI 同款 grep）：

```
domain/*.js 匹配 "require('obsidian')|window\.|document\."  → 空输出
ai/*.js ai/prompts/*.js note/*.js application/*.js 匹配 "require('obsidian')" → 空输出
```

### 测试数变化

| | 改前 | 改后 |
| --- | --- | --- |
| `test:core` | 378 | **831**（逻辑 53 + Node 778） |
| `test:future` | 28 | 28 |
| 新增测试文件 | — | 18 个 |

新增分布（逐文件实测）：

| 文件 | 项数 | 归属 |
| --- | --- | --- |
| `note-quality-rubric` | 25 | Q1 |
| `visual-region-planner` | 37 | Q2 |
| `visual-completeness` | 37 | Q2 |
| `visual-asset-coordinator` | 36 | Q2 |
| `image-license` | 13 | Q3 |
| `image-search-provider` | 14 | Q3 |
| `image-download` | 30 | Q3 |
| `image-need-planner` | 15 | Q3 |
| `external-image-coordinator` | 18 | Q3 |
| `visual-embedder` | 17 | Q4 |
| `visual-pipeline-bridge` | 13 | Q4 |
| `visual-wiring` | 5 | Q4 |
| `deepseek-image-search` | 20 | Q3+（以图搜图，免费） |
| `deepseek-text-image-search` | 24 | Q3+（文字搜图，收费） |
| `resolve-by-image` | 11 | Q3+ |
| **合计** | **315** | |

分阶段小计：Q1 25、Q2 110、Q3 145（含 DeepSeek 两条）、Q4 35。

### 五档状态（不得合并）

| 能力 | 已实现 | 已测试 | 已接线 | 已实机 | 已验收 |
| --- | --- | --- | --- | --- | --- |
| 写作身份 v3.0.0 | ✅ | ✅ | ✅ | ❌ | ❌ |
| 质量判据 + Golden Set | ✅ | ✅ | ✅ | ❌ | ❌ |
| 视觉候选规划 | ✅ | ✅ | 🟡 | ❌ | ❌ |
| 视觉完整性判定 | ✅ | ✅ | 🟡 | ❌ | ❌ |
| 视觉落盘协调 | ✅ | ✅ | 🟡 | ❌ | ❌ |
| 图片嵌入正文 | ✅ | ✅ | 🟡 | ❌ | ❌ |
| 外部图片许可判定 | ✅ | ✅ | ❌ | ❌ | ❌ |
| 安全下载 | ✅ | ✅ | ❌ | ❌ | ❌ |
| 图片搜索 | ✅ | ✅ | ❌ | ❌ | ❌ |

"已接线 🟡" = `commitDraft` 已调用 `enrichVisuals`，但真实装配里
`visualBridge` 仍为 null（缺两个宿主侧提取器）。详见 `docs/q4-visual-integration.md` §6.1。

### 未做的验收（明确列出，不用测试顶替）

1. **真实课程复验提示词**。改到 3.0.0 后没跑真实 B 站课程。
   需要：真实播放 + 有效 API Key + 用户授权改动正式库笔记。
2. **Golden Set 的 4.2/5 人工评分**。规范 §2.8 要求的模型对照未跑，原因同上（需付费调用）。
3. **视觉素材的人工抽检**。规范 §8.4 要求"所有自动采纳样本必须人工抽检"，
   当前没有真实裁切图可抽检。
4. **Obsidian 实机验收 11 项**。规范 §8.5 全部未做。

### 遗留问题

| 问题 | 严重度 | 说明 |
| --- | --- | --- |
| 视觉 Golden Set 未建 | 重要 | 无法评估裁切质量 |
| 跨帧不去重 | 次要 | 同一板书多帧会产多条资产记录 |
| 视觉状态未持久化 | 次要 | 重启后需重算（资产文件不重复） |
| 真实图源未接入 | 重要 | 需用户决定用哪家 |
| `main.js` 未装配视觉桥 | 重要 | 缺宿主侧提取器 |

### 回退

本轮未改 `main.js`、未改版本号、未发布，因此回退只需
`git checkout -- .` 丢弃工作区改动（未提交）。
提示词回退到 v2.1.0 需还原 `ai/prompts/follow-note.js`；
新模块全部是新增文件，删除即完全恢复原状。
