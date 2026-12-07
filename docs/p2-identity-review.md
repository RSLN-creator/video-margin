# P2.2 最终审查 · 分P身份时序核验

> 只核验一件事：**切换分P的短暂窗口内，采样是否可能用旧身份把新分P的证据写进旧笔记。**
> 不重开 P1，不新增阶段，不为覆盖率扩测试。

## 一、身份识别调用链（实际代码位置）

```
B 站 webview（guest 上下文）
  ├─ __INITIAL_STATE__.cid / .p / videoData.pages[].{cid,duration}
  └─ video.duration
        ↓ executeJavaScript
main.js:371  biliPlayedCid(view)          ← 读 cid、part、hrefP，并判定 stale
        ↓
main.js:342  refreshPlayedPart(view)      ← 异步刷新缓存（stale 时短暂等待重读）
        ↓ 写入
MediaAdapter.biliPlayedCidCache（WeakMap，key = webview 元素）
        ↓
follow.js:57  onBeforeSample              ← 每次采样前调用，早于 identify()
        ↓
main.js:495  meta(view)                   ← 同步读缓存：校正 URL 的 p、产出 partUnstable
        ↓
main.js:474  identity(meta)               ← videoKey() → "bilibili:BV…#pN"
        ↓
follow.js:60  const source = this.identify()
        ↓
follow.js:69  身份不可信 → report({unstablePart}) 并 return（不采样）
        ↓
follow.js:76  snapshot → … → targetPath
```

关键点：`biliPlayedCidCache` 挂在 **MediaAdapter** 上，不在宿主插件上。

## 二、审查假设成立：滞后窗口真实存在

审查者怀疑的正是这条：**URL 与 state 同时滞后时，`part ≠ hrefP` 的校正拦不住。**

真机实测（60ms 采样 `biliPlayedCid`，跨一次真实点"下一集"）：

```
stale=true 的次数：7（约 420ms 连续）
样本：{ cid: 旧, part: 7, hrefP: 7, stale: true, why: "duration-mismatch:1486vs2832" }
part ≠ hrefP（触发 URL 校正）的次数：0
```

判读：

| 事实 | 含义 |
| --- | --- |
| `part=7` 且 `hrefP=7` | **两边都说 7**，`part≠hrefP` 的校正完全没机会触发 |
| `duration-mismatch:1486vs2832` | 视频实际是 P8（1486s），页面状态还说 P7（2832s） |
| 窗口约 420ms | 采样间隔 500ms，**命中概率不可忽略** |

**结论：审查假设成立。** 仅靠 URL 校正不足以防住，因为窗口内 URL 与 state 是一起滞后的。

## 三、修复：用页面自身的时长做自洽核对

### 3.1 判据

`__INITIAL_STATE__.videoData.pages[]` 里每个分P都带 `cid` 与 `duration`。
于是可以在 guest 内直接核对：

```
state.p 声称的分P时长  vs  video.duration
不一致（> 2s 容差）→ 标记 stale = true，身份不可信
```

这条判据有三个好处：

1. **不依赖外部接口**，纯页面内数据，跳集与正常播放都能用
2. **不是"猜"**：它是在核对"页面说自己放哪一集"与"视频实际多长"这两个独立信号
3. **不误伤正常播放**：实测稳定态 `durationMismatch = 0`

刻意没做的事：**不用 duration 反推分P编号**。本课 P7=2832、P8=1486 恰好不同，
但完全可能存在两个分P时长相同，那时时长就失去区分力。它只能用来"发现不一致"，
不能用来"决定身份"。

### 3.2 三段传导

```
stale=true
  → refreshPlayedPart 短暂等待重读（PART_STABLE_WAIT_MS = 1200ms）
  → 仍不稳定则 meta() 产出 partUnstable = true
  → follow.js 在抓图之前 return，这一拍不采样
```

## 四、传导验证（真机，逐段）

### 4.1 meta 层

| 注入状态 | 结果 |
| --- | --- |
| 无缓存 | `partUnstable` 键存在、值为 `undefined`（不误报） |
| `{part:9, hrefP:9, stale:true}` | **`partUnstable: true`** ✓ |
| `{part:10, hrefP:9, stale:false}` | URL 校正为 `?p=10` ✓ |

### 4.2 采样层（决定性）

在运行中的跟随里强制 `meta()` 返回 `partUnstable=true`：

```
注入前 6s：snap = 12, unstable = 0
注入后 7s：snap = 12, unstable = 14     ← snapshot 增量为 0
恢复后 5s：snap = 22, unstable = 14     ← 采样立刻恢复，增量 10
```

**身份不可信时完全不抓图**，去掉标记后立即恢复。三段链路接通。

## 五、核查中发现的另一个真实缺陷（已修）

核查过程中撞到一个更硬的缺陷，不属于原审查假设，但确实影响真实使用：

### 5.1 现象

未绑定笔记的分P启动跟随时，工具栏显示「检查中…」并**永久不恢复**，之后每次点击都没反应。

### 5.2 根因

```js
// main.js:2050 —— needsNoteChoice 定义在 VideoMarginPlugin（宿主插件）上
const app = this.plugin.app;          // ← 宿主插件没有 this.plugin
const bindings = this.plugin.settings?.noteBindings || {};
```

`this.plugin` 是 **MediaAdapter** 的写法。在宿主插件里它是 `undefined`，
于是 `this.plugin.app` 抛 TypeError，被方法自己的 `catch (_) { return false; }` 吞掉。

后果链：

1. `needsNoteChoice` 恒返回 `false` → 工具不显示"请选择笔记"
2. `noteFileFor(choose:true)` 仍会弹选择器（两条逻辑独立）
3. 选择器未真正显示/settle 时 `await` 挂起，`s.phase` 停在 `checking`
4. `start()` 首行守卫 `if (s.phase === 'checking') return;` 让之后每次点击都被挡回
5. **不可恢复**

### 5.3 修复（最小）

| 改动 | 说明 |
| --- | --- |
| `this.plugin.app` → `this.app` | 宿主插件用自己的 app |
| `this.plugin.settings` → `this.settings` | 同上 |
| catch 里记录异常 | 不再完全静默（这条 catch 曾掩盖本 bug） |
| `start()` 守卫加时间上限 | 超过 `START_CHECKING_TIMEOUT_MS`(20s) 允许重试 |

### 5.4 修复后真机验证

```
修复前：needsChoice = false   （P10 未绑定，却说不需选择）
修复后：needsChoice = true    errors = 0

文案：{ phase: "choosing", label: "请在上方选择笔记…", barHasText: true }
自愈：超时 60s 的 checking → 放行；刚进入的 checking → 仍被挡住（并发保护未削弱）
```

## 六、审查结论

**已确认存在缺陷，并已修复。**

两条独立风险都得到了实际处置：

| 风险 | 状态 |
| --- | --- |
| 跳集窗口内用旧身份归属新分P证据 | **已证实存在**（420ms 窗口，7 次采样），已用 stale 判据拦住并验证 |
| 无绑定分P导致跟进永久卡死 | **已证实存在**，已修 `this.plugin` 误用 + 守卫加超时 |

修复遵循审查要求：
- 身份不确定时**不错误归属证据**（跳过该次采样，而不是猜）
- 没有用视频时长/播放进度去**决定**分P身份（只用于发现不一致）
- 没有重写播放器架构
- 增加了能稳定复现的针对性测试（`test/start-guard.test.cjs`，12 项）

## 七、剩余风险（未排除，明确写出）

1. **`PART_STABLE_WAIT_MS` 之外的窗口仍存在**：若某次跳集的身份滞后超过 1200ms
   （实测约 420ms，但网络/机器不同可能更长），`refreshPlayedPart` 等待超时后
   仍会返回 `stale=true`——此时采样被跳过，**不会错归属**，但那一拍的内容会丢。
   丢失是可接受的（少一张截图），代价已明确。

2. **`videoData.pages` 缺失时判据失效**：若某页面没有 `pages[]`（B 站改版或特殊页面），
   `stale` 恒为 false，退回"只信 cid"的旧行为。此时若 cid 与 URL 同时滞后，
   仍可能错归属。**未观察到，但无法排除。**

3. **两个分P时长相同**时本条判据无法区分。此时不会误报 stale（因为时长确实相等），
   但也就失去了发现滞后的能力。属判据边界，不是缺陷。

4. **cid 校正与 stale 判定都在 guest 侧**：若 webview executeJavaScript 超时/失败，
   `biliPlayedCid` 返回 null，`partUnstable` 为 undefined（不误报），
   行为退回"只信 URL"。与修复前相同。

## 八、验证清单（仅列实际执行）

| 项 | 结果 |
| --- | --- |
| `npm run test:core` | **378 通过**（logic 53 + Node 325） |
| `npm run test:future` | 28 通过 |
| `npm run check:catch` | 通过（11 样本 + 23 文件） |
| `npm run check:stats` | 通过 |
| 架构门禁（domain / ai / note / application） | 干净 |
| `npm run build` | 378.2kb |
| 真机：stale 判据捕获滞后窗口 | 7 次 / 420ms |
| 真机：meta 层传导 | stale→true；part≠hrefP→URL 校正 |
| 真机：采样跳过 | snapshot 增量 0，移除标记后恢复 |
| 真机：needsNoteChoice 修复 | false → true，errors 0 |
| 真机：检查中文案 | "请在上方选择笔记…" |
| 真机：checking 自愈 | 超时放行、新生仍挡住 |
| 真实跳集账本归属 | 错配 0 段 |
| 正式库哈希 | 四个文件与基线逐一相同，`pipeline2/` 不存在 |

未执行：跨不同网络条件的滞后窗口复测；`videoData.pages` 缺失场景的真实复现。
