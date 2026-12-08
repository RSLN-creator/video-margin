# G1 交付记录 · 一键跟随与队列不丢段（Issue #15 第一刀）

> 阶段：G1（Issue #15 P1 第一部分）
> 范围：采集侧不再丢段 + 课程笔记命名规则与多 P 归属
> 本文件只记"做了什么、边界在哪、还没验收什么"。数字口径以 `node tools/test-counts.cjs` 为准。

## 1. 替代了什么旧行为

| 旧行为 | 新行为 | 为什么必须换 |
| --- | --- | --- |
| `FollowSession.enqueue()` 在内存队列满 12 段时直接拒收，报「生成积压，当前片段未入队」 | 已结算片段一律进落盘流程；水位只触发背压（停止取新帧） | 模型慢不该让课堂内容永久消失。丢段是产品缺陷，不是性能问题 |
| 采集链上串着生成：`generate: (job) => this.ingestIntoSegment(...)` 内含 `coordinator.process` | 采集只做 `coordinator.ingest`（纯本地落盘），生成由 `pumpGeneration()` 按持久账本驱动 | 把"这段课记没记下来"和"什么时候写完笔记"解耦 |
| `DEFAULTS.autoCreateNotes = false`，新视频必须手选目标笔记才启动 | 默认 `true`：没有候选就按规则自动建 | 「一键跟随」要求一次点击进入记录状态 |
| 文件名 = 标题清洗后直用，冲突加 `(2)` | `logic.notePathFor` 统一命名：目录 + 可配模板 + 归属策略 | 名字要可预测，且规则只有一处实现 |
| 笔记身份恒等于视频身份（含 `#pN`） | `MediaAdapter.noteKey()` 按 `noteGrouping` 决定：per-part 用视频身份，per-course 抹掉分P | 「整门课一篇」若沿用视频身份，第二集就会再建一篇 |

## 2. 实现方法

### 2.1 采集队列（`follow.js`）

- 新增 `maxPending`（默认 24）与只读 `backpressured`：水位只影响**是否继续取新帧**，不影响已结算片段。
- `enqueue()` 去掉长度拒收；进队列时把当前的积压量通过 `report({ backpressure })` 上报。
- `drain()` 拆成两条由构造参数决定的路径，不按开关切：
  - 有 `persist`：先落盘，成功才出队；失败**留在队里**并上报，不在同一次 drain 内空转重试。
  - 无 `persist`：保留旧的"入队即生成"，供纯逻辑测试与旧装配使用。
- `dispose()`/`stop()` 语义不变。

### 2.2 生成与服务解耦（`main.js`）

- 新增 `persistSegment(job, signal)`：`toSegment` → `coordinator.ingest` → 触发 `pumpGeneration()`，不发模型请求。
- 新增 `pumpGeneration(signal)`：单并发、可重入（同一时刻只有一个 Promise），`coordinator.drain()` 跑完后**只对成功结果**调 `afterSegmentCommitted()`；泵自身异常写 `console.warn` + Notice，不静默。
- `ingestIntoSegment()` 保留为 `persistSegment` + `await pumpGeneration` 的组合，供命令与测试沿用。
- 采样时按 `follow.backpressured` 关掉取帧（时钟照常走，片段边界不受影响）。
- `reportFollow()` 区分三种状态：`persisted`（已保存）、`written`（已写成笔记）、`error`（未保存）。
- `paintStatus()` 显示磁盘队列长度（`待整理 N 段`）与采集背压（`采集中断 N 段`）。
- 磁盘队列长度复用 `lastPipelineState.pipeline.pending`，不新增第二个计数来源。

### 2.3 命名与归属（`logic.js` + `main.js`）

`logic.js` 新增（导出）：

| 导出 | 作用 |
| --- | --- |
| `NOTE_GROUPING` | `per-part` / `per-course` 两种归属策略 |
| `NOTE_NAME_PLACEHOLDERS` | `['title','part','course']`，设置页与实现共用的唯一清单 |
| `safeFileName(value, {max})` | 清 i<llegal> 字符、收尾连字符、限长；空输入返回空串由调用方兜底 |
| `courseGroupKey(key)` | `bilibili:BV...#p3` → `bilibili:BV...`；`vault:` 原样 |
| `partNumberFromKey(key)` | 取分P号；没有分P返回 **0**（不假装 P1） |
| `noteNameFor({key,title}, {template,grouping})` | 生成文件名（不含 `.md`） |
| `notePathFor({folder,key,title}, options)` | 生成库内相对路径 |

规则细节：
- 模板只替换已知占位符；出现未知占位符时**整条模板不采用**，回退到标题（避免产出「课」这种无法找回课名的名字）。
- 占位符替换成空串后留下的孤立分隔符（`·`、`-`、`/`）会被收掉，所以库内视频用 `{{title}} · {{part}}` 模板不会得到「第1讲 ·」。
- 默认（无模板）：per-part 用标题；per-course 追加 ` · <课程号>`，保证同一课程各集算出同一路径。

`main.js` 侧：
- `MediaAdapter.noteKey(meta)`：绑定与命名使用的笔记身份。
- `MediaAdapter.noteNameOptions()`：模板与归属策略的唯一读取处。
- `noteFileFor()` 按 `noteKey` 匹配候选与绑定；**新增** `wouldCollide`——目标文件名已被别的文件占用时也要问用户，不静默加 `(2)`。
- `createMediaNote()` 走 `notePathFor`，frontmatter 同时写 `video`（精确到分P）、`video-margin-source`（视频身份）、`video-margin-note`（笔记身份）。
- `needsNoteChoice()` 与 `noteFileFor()` 的短路条件对齐（含撞名），避免"文案说自动建、实际弹选择器"。
- 设置页新增：文件名模板（带未知占位符校验）、多 P 归属下拉、**实时路径预览**（示例 `BV...#p3`）。

新增设置字段与默认值：

```js
autoCreateNotes: true,          // 原 false
noteNameTemplate: '',           // 空 = 用视频标题
noteGrouping: 'per-part',       // 与既有库 P3/P4 两篇的现状一致
```

## 3. 风险

- **受影响模块**：`follow.js`、`main.js`（MediaAdapter / 工具栏 / 生成链 / 设置页）、`logic.js`。
- **用户资产**：不改写任何已有笔记；`noteBindings` 的键从"视频身份"变成"笔记身份"，但 per-part（默认）下两者相同，**既有绑定全部原样有效**。只有用户主动切到 per-course 才会使用新的键。
- **默认值变化**：`autoCreateNotes` 由 false 变 true。已有用户若曾刻意关掉，设置在 `data.json` 里已显式存为 `false`，`Object.assign(DEFAULTS, saved)` 会保留其选择。
- **性能**：落盘不减少 IO，但把模型等待从采集链上移走；内存队列由"最多 12 段"变为"最多 24 段且只在磁盘慢时才堆积"。
- **未解决**：`pumpGeneration()` 目前由每次落盘触发；跟随停止后没有独立的定时泵，重启后的队列由 `resume()` + 用户手动排空处理（Issue #15 的"停止后状态可见"部分尚未做）。

## 4. 测试

执行的命令与结果：

| 命令 | 结果 |
| --- | --- |
| `npm run build` | `dist.main.js 668.5kb` |
| `npm run check:catch` | 自测样本全部通过；扫描全部源码文件无命中 |
| `npm run test:core` | 全部通过，退出码 0（项数以取数脚本为准） |
| `npm run test:future` | 全部通过 |
| `node tools/test-counts.cjs` | 脚本引用与磁盘上的测试文件一致；`--check-docs` 通过 |

新增测试文件（均已加入 `test:core`）：

- `test/follow-persist-queue.test.cjs`：远超旧 12 段上限仍全部落盘；落盘成功即出队；落盘失败留队且上报；水位触发背压且不丢段；`persist` 完成即继续（`generate` 永不返回也不堆积）；无 `persist` 时保持旧形态。
- `test/note-naming.test.cjs`：默认命名、per-course 同路径、库内视频不受归属影响、占位符替换、错误占位符回退、非法字符、尾部点空格、超长截断、课程身份还原、分P号不猜 1、目录校验、占位符清单同源、空输入。

改动方向的既有断言（`test/single-pipeline.test.cjs`）：

- 「采集事件只有一条去向」：从"采集链上必须有 `generate`"改为"采集链上只有 `persist`，且 `coordinator.process` 不得出现在宿主文件中"。方向反转的理由写在用例注释里：把生成挂回采集链，就会重现「模型慢 → 队列满 → 丢段」。
- 「旧链路两项功能已迁到成功路径」：迁入点从"采集链 process 返回 ok"改为"泵里 `if (result.ok) this.afterSegmentCommitted(...)`"。

**未执行**：真实 Obsidian Electron 端的首次安装 / 无笔记 / 多候选 / 多 P / 库内视频完整流程；未做真实模型慢于采集的压力验证。因此 Issue #15 的验收项**尚未全部达成**，本刀只完成"不丢段"与"命名/归属规则"两项，不宣称一键跟随已验收。

## 5. 回退

- 代码回退：`git revert <本提交>`。
- 数据迁移：`noteNameTemplate` / `noteGrouping` 是新字段，旧版本读取时会忽略；`noteBindings` 未改结构。
- 重装旧版：把 `.obsidian/plugins/video-live-notes/` 换回上一版 `main.js`、`styles.css`、`manifest.json` 即可，`data.json` 无需修改。
