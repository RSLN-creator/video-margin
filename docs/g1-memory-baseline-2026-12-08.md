# Electron 真机内存基线（2026-12-08 · Issue #18）

> 这份报告补上 `perf-baseline.cjs` 明确列为"未测"的那一半：
> **渲染进程的真实内存**。Node 的 `process.memoryUsage()` 不代表渲染进程，
> 之前所有 Node 侧数字都不能用来谈"内存优化"。
>
> 单次运行**不能当 P95**。本文只回答"做一轮业务会不会持续涨"。
> 测试项数以 `node tools/test-counts.cjs` 为准。

## 1. 方法

脚本：`node tools/mem-probe.cjs --cycles N`
环境：隔离库 `_work/vm-isolated-vault` + 真实 Obsidian 进程（CDP）。
指标来源（都是渲染进程自己的真实数据）：

| 指标 | 来源 | 说明 |
| --- | --- | --- |
| `rssMB` / `heapUsedMB` / `externalMB` / `arrayBuffersMB` | `process.memoryUsage()` | Electron 渲染进程里同样有效 |
| `ElectronPrivate` / `Shared` / `Resident` | `process.getProcessMemoryInfo()` | Electron 专属进程级数据 |
| `CDPHeap` / `EmbedderHeap` | CDP `Runtime.getHeapUsage` | Chromium 的真实堆 |
| `JSHeap*` / `Nodes` / `Documents` | CDP `Performance.getMetrics` | 对象与 DOM 计数 |

负载：每轮做一次「生成复习卡」+ 一次「视觉版面提取与规划」（3 张真实截图），
跑完采样，然后 `HeapProfiler.collectGarbage` 再采样一次，再空转 3 秒采样一次。

## 2. 结果

### 3 轮

| 时点 | RSS | heapUsed | external | ElectronPrivate | CDPHeap |
| --- | --- | --- | --- | --- | --- |
| baseline | 198.5 MB | 20.7 MB | 9.3 MB | 0.2 MB | 20.7 MB |
| after-3-rounds | **227.6 MB** | 21.4 MB | **27.0 MB** | 0.2 MB | 21.4 MB |
| after-gc | 202.4 MB | 20.7 MB | 9.3 MB | 0.2 MB | 20.7 MB |
| after-idle-3s | 199.6 MB | 20.7 MB | 9.3 MB | 0.2 MB | 20.7 MB |

基线→最终：RSS **+1.1 MB**，heapUsed **0**，external **0**，GC 后仍增长 **0 MB**。

### 8 轮（看趋势）

| 时点 | RSS | heapUsed | external | CDPHeap |
| --- | --- | --- | --- | --- |
| baseline | 198.8 MB | 20.7 MB | 9.3 MB | 20.7 MB |
| after-8-rounds | **236.7 MB** | 21.3 MB | 25.3 MB | 21.3 MB |
| after-gc | 203.6 MB | 20.7 MB | 9.3 MB | 20.7 MB |
| after-idle-3s | 201.3 MB | 20.8 MB | 9.3 MB | 20.8 MB |

基线→最终：RSS **+2.5 MB**，heapUsed **+0.1 MB**，GC 后仍增长 **+0.1 MB**。

## 3. 结论

**这三件事可以确定：**

1. **没有线性泄漏。** 3 轮峰值 RSS +29.1 MB，8 轮峰值 +37.9 MB。
   如果每轮都泄漏，8 轮应当接近 3 轮的 2.7 倍（约 +78 MB），实际只多 8.8 MB。
   堆（heapUsed）在两种轮次下都只涨 0.6–0.7 MB，说明涨的主要是
   **Chromium 的 external/图像缓冲**，不是 JS 对象滞留。
2. **峰值可回收。** 每轮采样后触发 GC，RSS 与 external 都回到基线
   （202–204 MB / 9.3 MB），8 轮后增量只有 +2.5 MB / +0.1 MB。
3. **空转不继续涨。** `after-idle-3s` 与 `after-gc` 几乎一致，
   说明没有后台定时器在悄悄占内存。

**这不能确定的事：**

- **P95**：所有数字都是单次采样，不是分布；
- **30 分钟连续跟随**的真实曲线（本轮负载是"生成卡片 + 视觉规划"，不是播放器采样）；
- **ASR 开启 + 90 秒音频缓冲**下的峰值（需要真实音频流）；
- **5 / 12 / 20 段积压**时的队列内存（本轮没有制造积压）；
- 大 Vault（1 万 / 5 万 Markdown）下的扫描峰值——`perf-baseline.cjs` 已测纯逻辑，
  但渲染进程侧未测。

## 4. 与本轮改动的关系

一个值得注意的点：**8 轮里 `external` 峰值 25.3 MB 主要是图像缓冲**。
这印证了 `perf-baseline.cjs` 里"dataURL 峰值 2.33×"那条推断——
一张图在 dataURL 字符串与解码 Buffer 同时存在时确实会翻倍。
本轮没有改这条路径（缺少真机 P95 时不改架构），但**现在有了改进的判据**：
如果将来在 30 分钟长课里看到 external 持续走高而不回落，就先从"逐帧落盘后立刻释放 dataURL"入手。

## 5. 仍未做（issue #18 的验收主体）

| 要求 | 状态 |
| --- | --- |
| idle / 正常跟随 30 分钟 / 无字幕 ASR / 积压 / 长历史 Vault 的 RSS + heap + CPU | ❌ 只做了"卡片 + 视觉"这一种负载 |
| P95 | ❌ 全是单次采样 |
| 每种缓存/队列/二进制数据的生命周期与硬上限 | ⚠ 部分（队列有 maxPending=24、资产有配额，但没有统一的生命周期文档） |
| 每项性能修改的修改前后对比 | ✅ WAV 编码有一条（24ms → 3ms，字节一致） |

**结论：不能说"内存已优化"。只能说"这一种负载下没有泄漏，峰值可回收"。**
