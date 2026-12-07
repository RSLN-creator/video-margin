# P1-E 采集接线与首个真实端到端闭环

## 审查发现的阻断点（已确认）

上一轮把 P1-C 记成"接线完成"是过宽的：装配、生命周期、权限隔离都做了，
但**采集事件从未进入新 Pipeline**。核实方式：

```
Select-String -Path main.js -Pattern "\.ingest\("   → 无输出
FollowSession.generate → this.generateSegment(job, signal)   → 旧链路
```

现在已修：`generate` 回调按 `this.pipeline2` 分岔，两条链路互斥。

## 架构：桥接是纯函数

```
FollowSession.enqueue → { binding, from, to, page, audio }
  ↓ adapters/capture-bridge.js  toSegment()   ← 纯转换，无副作用，可离线穷举
{ jobId, courseId, sessionId, segmentId, media, targetPath, range, samples, subtitles }
  ↓ PipelineCoordinator.ingest()
queued（证据已落盘、目标已绑定）
  ↓ process()
committed
```

`capture-bridge.js` 不读盘、不发请求、不碰 Obsidian，因此转换规则能被完整测试。

### 转换规则

| 旧形状 | 新形状 | 规则 |
| --- | --- | --- |
| `binding.key` | `media.sourceKey` | `vault:` 前缀 → provider=vault；否则 bilibili，并拆出 `videoId`/`pageId` |
| `job.from/to`（浮点秒） | `range.startMs/endMs` | `Math.round(s * 1000)`；负数与 NaN 按 0 |
| `page.firstImage/middle/lastImage` | `samples[]` | 三张都保留，按时间排序，同一 `t+src` 去重 |
| `binding.cues`（全课字幕） | `subtitles[]` | 只取与窗口重叠的，边界夹到 `[from, to]` |
| `binding.file.path` | `targetPath` | 原样带过；**拿不到就 null**，不猜默认目录 |
| — | `jobId` | `job:${segmentIdFor(sourceKey, from, to)}`，同段重试得到同一 ID |

## 互斥性

`main.js` 的分岔只有一处：

```js
generate: (job, signal) => (this.pipeline2
  ? this.ingestIntoSegment(job, signal)
  : this.generateSegment(job, signal)),
```

- `pipeline2` 关闭 → `createPipeline2` 返回 `{enabled:false}`，`this.pipeline2` 为空 → **只走旧链路**
- 开启 → `ingestIntoSegment` 只调 coordinator，**不调** `generateSegment`，不直接写 Markdown

因此不可能出现两次模型请求或两次写入。

## 跑出来的问题：重复投递靠报错拦住

首次实现后，重载并再次投递同一段时结果正确（正文不重复、任务数不变），
但抛出的是 `状态迁移被拒绝：不允许 committed → persisted`。

数据没坏，但把"正常的重复"说成了"异常"，用户会看到报错。

修法：`ingest()` 开头加幂等短路——`jobStore.get(jobId)` 命中即返回既有任务
（带 `deduplicated: true`），不落盘截图、不推进状态机。
修复后同一场景 `err` 从报错变成 `null`。

回归用例：`integration.test.cjs` ⑮⑯、`p1c-wiring.test.cjs` 互斥两项。

## 真实端到端证据

环境：真实 Obsidian 1.15.1 + 隔离库 `vm-isolated-vault` + 真实 DeepSeek 接口。
素材：`课程/测试视频.mp4`（30s），三段真实字幕，两张 canvas 生成的截图。

### 首次闭环 7/7 PASS

| 检查项 | 结果 |
| --- | --- |
| 2.0 链路已装配 | `已启用（isolated）` |
| 采集片段进入 Pipeline 并处理 | `label=字幕＋截图`，耗时 2177ms |
| 任务账本记录该段 | `{total:1, committed:1}` |
| 到达 committed | `job:seg:vault:课程/测试视频.mp4:0-24000` |
| 笔记正文已写入 | 68 → 181 字符 |
| 手写内容未被覆盖 | ✅ 原句保留 |
| 证据含字幕与截图 | 3 条字幕 / 2 张截图 / range 0–24000ms |

任务记录（节选）：

```json
{
  "jobId": "job:seg:vault:课程/测试视频.mp4:0-24000",
  "status": "committed", "attempts": 1,
  "range": { "startMs": 0, "endMs": 24000 },
  "targetPath": "课程/隔离库测试笔记.md",
  "frames": [
    { "atMs": 0,  "path": "Video Notes/_assets/vault_.mp4/sha256-cd67c7cde5249e0c.png" },
    { "atMs": 24, "path": "Video Notes/_assets/vault_.mp4/sha256-c58ef31b23c90c53.png" }
  ],
  "subtitles": [
    { "id": "sub-001-0",     "startMs": 0,     "endMs": 8000,  "text": "逻辑与运算要求两个输入同时为 1。" },
    { "id": "sub-002-8000",  "startMs": 8000,  "endMs": 16000, "text": "真值表里只有 11 这一行输出为 1。" },
    { "id": "sub-003-16000", "startMs": 16000, "endMs": 24000, "text": "或运算只要有一个输入为 1，输出就是 1。" }
  ]
}
```

真实生成的笔记正文：

```markdown
---

## 随堂笔记

  这一段是手写的，任何自动写入都必须原样保留。

### 逻辑与、逻辑或的基本规则

**逻辑与运算**要求两个输入同时为 1，输出才为 1；在真值表里，只有输入为 11 的这一行输出为 1。**或运算**则只要有一个输入为 1，输出就是 1。
```

内容确实来自字幕，没有编造；`attempts: 1` 说明只调用了一次模型。

### 重载幂等 4/4 PASS

| 检查项 | 结果 |
| --- | --- |
| 插件重载后 2.0 可用 | `已启用（isolated）` |
| 重载后账本保留已提交任务 | before/after 都是 `{total:1, committed:1}` |
| 再次投递同一段：正文不重复 | `err=null`，长度 166 → 166 |
| 任务数未增长 | 1 → 1 |

## 顺带补的 CSS 隐藏判据

审查意见指出 `offsetParent !== null || getClientRects().length > 0` 只判断"有布局位置"，
不判断"看得见"——`visibility:hidden` 与 `opacity:0` 仍可能有矩形。

已修：优先用浏览器的 `checkVisibility({checkOpacity:true, checkVisibilityCSS:true})`，
并对零尺寸矩形直接排除。`capture-clock.test.cjs` 增至 10 项，覆盖
`visibility:hidden`、`opacity:0`、零尺寸（非活动 Leaf）三种情形。

## 仍未验证

| 项 | 说明 |
| --- | --- |
| 真实播放触发的自动采集 | 本轮用构造片段直接调 `ingestIntoSegment`，未走"播放 45 秒自动 settle"的完整时序 |
| 截图与画面对应 | 截图是 canvas 生成的测试图，不是真实视频帧 |
| 字幕来自 B 站 / ASR | 本轮字幕是注入的固定文本 |
| 60 分钟连续课程 | 未做 |
| 旧链路逐项回归 | 未做 |
| 正式库 | 全程未写入（文件时间戳仍是 2026-12-01） |

**结论**：2.0 首次真实产出 AI 笔记，写入正确、幂等、手写内容未被覆盖。
但"打开一节真实课程自动生成笔记"仍未验证——缺的是真实播放时序与真实字幕通道。
