# P1 交接：可靠性闭环、隔离运行与渐进接线

**P1 已结束。** 2026-12-07 收口，不再增加 P1 子阶段；后续进入 P2 Alpha Pilot（真实课程验证）。

本文件是 P1 全部阶段的汇总入口。每一条都能追到提交、测试或实机证据。
单阶段详录见 `docs/p1b-isolated-vault.md`、`docs/p1c-wiring.md`、`docs/p1d-runtime.md`、
`docs/p1e-e2e.md`、`docs/p1f-real-playback.md`。

## 一句话现状

新架构**已接入真实插件**并且**真实播放闭环已跑通**（隔离库 + 真实 DeepSeek，4 段全 `committed`）。
默认关闭，正式库默认拒写。旧链路完整保留。

## 全部阶段

| 阶段 | 内容 | 状态 | 证据 |
| --- | --- | --- | --- |
| P1.0 | 两处规格收敛（targetPath 状态规则、job-store 兼容策略） | ✅ | `1c202c2` |
| P1-A | 真实文件系统崩溃注入，三个故障场景可恢复 | ✅ | `89bbdbf`，`test/p1a-crash.test.cjs` 9 项 |
| P1-B | 隔离 Vault + 库内播放器真实运行 | ✅ | `b463643`，`docs/p1b-isolated-vault.md` |
| P1-C | 装配、开关、生命周期、权限隔离 | ✅ | `aef9a25`，`test/p1c-wiring.test.cjs` |
| P1-D | 实机试运行：播放生命周期、插件重载、错误归因 | ✅ | `78355ce`、`6d6b762`，`docs/p1d-runtime.md` |
| P1-E | 采集接线，首个真实端到端闭环 | ✅ | `e226695`，`docs/p1e-e2e.md` |
| P1-F | 真实播放驱动的自动闭环，成功路径实机验证 | ✅ | `0a05ae7`，`docs/p1f-real-playback.md` |

> **两处口径修正，保留以便追溯**：
> 1. `aef9a25`（P1-C）当时只做到装配与生命周期，采集事件未进入新 Pipeline
>    （`main.js` 里 `.ingest(` 零调用），这一点在 P1-E 才真正补上。
> 2. P1-E 的"成功路径"是直接调 `ingestIntoSegment` 传入构造片段；
>    P1-F 才做到真实播放自动触发，且截图来自真实视频帧。

## P1-A：三个崩溃场景

跑在 `os.tmpdir()` 下的真实目录，真实 `fs` + 真实 `JobStore`/`AssetStore`/`PipelineCoordinator`。

| 场景 | 结果 |
| --- | --- |
| ① 采集完成、任务未入账就崩溃 | 无半个 JSON；重启后笔记未被写过 |
| ② 请求已发出、响应丢失 | 不写入；`BLOCKED(retry-exhausted)`；联网后只写一次 |
| ③ 正文已落盘、`COMMITTED` 未确认就崩溃 | 凭 `expectedNoteDigest` 认账：模型 **0 次**调用，正文只出现一次 |

跑出来的两个真实缺陷：

1. **网络故障被判成终态**：4 次瞬时重试耗尽后进 `FAILED`，第二天网络恢复也无人继续，
   等于静默丢段。改为 `BLOCKED(retry-exhausted)`。
2. **恢复时重复追加正文**：`committing` 被回滚成 `queued` → 重新生成 → 再合并一次。
   章节去重把标题降级成 `continue`，所以只数标题的断言看不出来，是同时数正文才抓到的。
   现在提交前记 `expectedNoteDigest`，恢复时比对磁盘实际摘要，相等即认账。

## P1-B：隔离 Vault

- 隔离库：`D:\9_Code_Workspace\_work\vm-isolated-vault`
- 独立 user-data-dir，**不干扰**正式库实例
- 根因记录：插件目录正常但命令搜不到，真因是**受限模式**（安全模式）下第三方插件不运行；
  「信任仓库作者」对话框并不会解除它
- 实测：命令注册成功、`data.json` 持久化、库内播放器启动、媒体时钟 `0:00 → 0:12 / 0:30`

## P1-C：接线边界

```
main.js                         创建 / 释放 / 一条手动排空命令
  ↓
adapters/obsidian-pipeline.js   唯一装配点
  ↓
application/ + infrastructure/ + ai/ + note/   业务逻辑，不依赖 Obsidian
```

| 设置键 | 默认 | 作用 |
| --- | --- | --- |
| `pipeline2` | `false` | 总开关，只认严格 `true` |
| `pipeline2RealVault` | `''` | 填正式库名后该库默认拒写 |
| `pipeline2AllowRealVault` | `false` | 高风险二次授权 |

账本落 `.obsidian/plugins/video-margin/pipeline2/`，不进库根、不进课程目录。
`onLayoutReady` 后只 `resume()` 不自动 `drain()`：打开 Obsidian 不该立刻烧额度。

## P1-D：实机试运行

用 CDP 直连渲染进程跑，不靠 UI 点击（焦点被抢、标签切换会重置时钟、窗口遮挡会改变
`visibilityState`，这些都让点击结果不可判）。详见 `docs/p1d-runtime.md`。

| 组 | 项 | 结果 |
| --- | --- | --- |
| 播放生命周期 | 基线、连续播放、暂停、跳播、2 倍速、播放到结尾、切源、切回 | **8/8 PASS** |
| 插件重载 | 卸载、重载、重载后账本可读、应用未崩溃 | **5/5 PASS** |
| 长时间运行 | 10 秒连续播放单调推进、账本可读、暂停停住 | **5/5 PASS** |

关键读数：暂停 `drift=0`；2 倍速 2 秒推进 4.00s；`ended` 事件触发在 `t=30 d=30`；
切源 30s→20s；重载后 `counts.total=1`（证明任务真落盘）。

### 跑出的缺陷：多播放器时读错媒体时钟

`playerSnapshot` 原规则 `find(有画面 && 未暂停) || videos[0]`，在两个播放器都暂停时
会取 `videos[0]`——可能是隐藏的残留标签页。真机对比（3 个 video：2 隐藏 30s、1 可见 20s）：

| | 选中 | 时长 | 可见 |
| --- | --- | --- | --- |
| 修复前 | 测试视频.mp4 | 30s | ❌（时钟 0） |
| 修复后 | 测试视频B.mp4 | 20s | ✅ |

后果是时间戳与截图错位，界面上看不出来。改为按可见性优先选择，
新增 `test/capture-clock.test.cjs` 10 项守住（该函数此前零覆盖）。

### 缺陷：错误归因（`78355ce`）

`error.kind` 大小写与契约枚举不一致、HTTP 状态码从未解析、`modelAdapter` 入参形状不匹配，
三处都让用户看到互不相关的错误提示。

| 输入 | 收敛 |
| --- | --- |
| 无密钥 / HTTP 401 | `BLOCKED` / `auth` |
| HTTP 500 / 断网 | `BLOCKED` / `retry-exhausted` |
| HTTP 400 | `FAILED` |

## P1-E：采集接线

`docs/p1e-e2e.md` 有完整读数。要点：

- 桥接是纯函数（`adapters/capture-bridge.js`），转换规则可离线穷举
- `main.js` 唯一分岔点决定走新链路还是旧链路，两条互斥
- 真实 DeepSeek 调用：`attempts: 1`，3 条字幕 + 2 张截图，range 0–24000ms
- 重载后再次投递同一段：`err=null`，正文长度不变，任务数 1 → 1

## P1-F：真实播放自动闭环

`docs/p1f-real-playback.md` 有完整读数。隔离库 + 真实 DeepSeek，**全程无注入**。

| 项 | 结果 |
| --- | --- |
| 自动 settle | 4 次，`armed → sending → armed` |
| 账本 | 4 段全 `committed`，每段 `attempts: 1` |
| 截图时间戳 | 40/8541、8541/17041、17041/25041、25041/29542（毫秒，均落在各自区间内） |
| 手写段落 | 原样保留（119 → 1036 字节） |
| 重启后 | SHA256 不变，各章节标题仅 1 次 |
| 暂停 / 继续 / 切源 | 时钟冻结 → 恢复推进；30s→20s 切源无残留 video |

本轮修掉三个缺陷：

1. **截图时间单位**（审查指出）：`frame.t` 是秒，原样当毫秒用，第 24 秒被记成 24ms。
   现在全链只有 `toMs()` 一个换算点。
2. **ASR 边界**：当时 `pipeline2` 开启时不采集音频（采了也丢），界面提示只依据截图生成。
   **此决定已撤销**（P2.1）：ASR 现在是 P2 的正式证据能力，见 [`p2-audio-evidence.md`](p2-audio-evidence.md)。
   撤销理由：把"采集侧字段缺失"固化成了产品行为，无字幕课程会永久丢失讲解内容。
3. **提示词诱导编造证据 ID**：schema 示例写 `frame-002`，实际是 `evidence-frame-281`；
   模型照抄被校验拒绝，真机首轮 4 段全失败。改为逐字复制占位符，`PROMPT_VERSION` → `2.0.2`。

## 遗留事项（不属于 P1，交给 P2）

| 事项 | 性质 | 安排 |
| --- | --- | --- |
| **重看同一段会重复写入正文** | 数据正确性 | P2 第一优先；需先测真实偏差再定阈值 |
| **真实课程笔记质量未验证** | 产品质量 | P2 Alpha Pilot 主体 |
| 60 分钟长课程 | 稳定性 | 稳定性迭代 |
| B 站 Web Viewer / Media Extended | 兼容性 | 兼容性迭代 |
| ASR 音频接入 | 功能增强 | **已在 P2.1 完成**，见 [`p2-audio-evidence.md`](p2-audio-evidence.md) |
| 明暗主题、285px 窄栏 | UI 回归 | UI 回归 |
| Electron 内 kill 进程后的恢复 | 健壮性 | 稳定性迭代 |

### 重看去重的已知信息与方向

重播同一视频时边界抖动 **1ms**（`40→8541` 与 `41→8542`），`segmentIdFor` 按精确毫秒
生成 ID 于是产生新任务，正文写两遍（1036 → 2293 字节，同一标题 2 次）。

**不采纳**四舍五入到秒：媒体时间要保持真实精度，会让相邻片段碰撞。

候选方向（未实施，待真实课程测出实际偏差后定）：
1. 每次跟随生成真正唯一的 `sessionId`（当前缺省是 `session:${sourceKey}`，多次观看身份相同）；
2. 按「媒体身份 + 目标笔记 + 已覆盖时间范围」记覆盖索引，采集阶段吸收重叠；
3. 默认不重复追加，保留显式的「作为复习补充重新记录」操作由用户触发。

身份应分三层：Course（同一视频来源）、Session（某次实际观看）、Segment（该次的一段采集）。

## 环境状态（已还原）

- 隔离库实例已关闭
- `%APPDATA%\obsidian\obsidian.json` 已还原为原始内容（只剩正式库）
- 正式库 `D:\10_Study\0-Obsidian` 全程未写入：插件目录时间戳仍是 2026-12-01，
  无 `pipeline2/` 目录，`main.js` 仍是原版 169037 字节
- 测试密钥已从隔离库清空，仓库与 git 历史均无泄漏

## 验证结果

| 项 | 结果 |
| --- | --- |
| `npm run test:core` | 252 项（logic 53 + Node 199），fail 0 |
| `npm run test:future` | 28 项，fail 0 |
| `npm run check:catch` | 自测 11 项 + 扫描 18 文件无命中 |
| `npm run build` | `dist.main.js` 310.5kb |
| GitHub Actions `verify` | success（逐轮：209 → 213 → 220 → 242 → 252） |

## 下一步：P2 Alpha Pilot

不再拆 P1 子阶段。只做两件事：

1. **真实课程质量验证**：选一节有字幕、有板书、有公式的课，在隔离库跑完整链路，
   检查知识点提取、公式与例题有无遗漏或编造、截图是否帮助理解、Markdown 是否适合复习。
2. **重看去重**：先测真实偏差幅度，再定方案。

两项通过后，允许在测试笔记或 Vault 副本中有限使用 2.0。
