# CI wall-clock 样本（2026-12-08）

## 口径

从 GitHub Actions API 读取当前主线 `main` 的成功 `push` 工作流运行，时间区间为 2026-12-08 18:03:37Z 至 21:15:25Z。每个样本取 `run_started_at` 到 `updated_at` 的秒数；不是本机计时，也不是仅取 Core tests 的耗时。

- 样本数：14 次成功的 main push verify
- 中位数：20 秒
- 最小值：17 秒
- 最近秩 P95：34 秒
- 最大值：34 秒
- 本组样本没有排队等待（`run_started_at` 与 `created_at` 相同）

## 原始样本

| Run | Commit | elapsed | 结果 |
|---|---|---:|---|
| [48125656583](https://github.com/RSLN-creator/video-margin/actions/runs/48125656583) | `4120c4e0` | 20s | success |
| [48128848214](https://github.com/RSLN-creator/video-margin/actions/runs/48128848214) | `7d3a8877` | 18s | success |
| [48129471466](https://github.com/RSLN-creator/video-margin/actions/runs/48129471466) | `5b68be67` | 23s | success |
| [48152668870](https://github.com/RSLN-creator/video-margin/actions/runs/48152668870) | `b38f4ed7` | 17s | success |
| [48152684636](https://github.com/RSLN-creator/video-margin/actions/runs/48152684636) | `0eee1c87` | 34s | success |
| [48152700992](https://github.com/RSLN-creator/video-margin/actions/runs/48152700992) | `b55078be` | 22s | success |
| [48152718475](https://github.com/RSLN-creator/video-margin/actions/runs/48152718475) | `673a5392` | 20s | success |
| [48157219912](https://github.com/RSLN-creator/video-margin/actions/runs/48157219912) | `9570836c` | 20s | success |
| [48157236776](https://github.com/RSLN-creator/video-margin/actions/runs/48157236776) | `23b22834` | 20s | success |
| [48161573112](https://github.com/RSLN-creator/video-margin/actions/runs/48161573112) | `c9862086` | 20s | success |
| [48162434784](https://github.com/RSLN-creator/video-margin/actions/runs/48162434784) | `5d4e8e10` | 19s | success |
| [48163007539](https://github.com/RSLN-creator/video-margin/actions/runs/48163007539) | `c1fca3fe` | 22s | success |
| [48163096323](https://github.com/RSLN-creator/video-margin/actions/runs/48163096323) | `55cb07b6` | 20s | success |
| [48166447349](https://github.com/RSLN-creator/video-margin/actions/runs/48166447349) | `293784d0` | 32s | success |

## 解读与限制

1. 这 14 次样本都是 CI 单次验证结果，不能单独证明 PR #23 之前/之后的提速倍率；仓库尚无同 runner、同负载、修复前的 3 次对照。
2. 34 秒样本是本组最大值，必须保留在统计中，不能因它是异常值而删除。
3. 这些数据不包括开发者本机 npm install、Obsidian 启动时间、用户 Vault 扫描、Electron RSS/heap、GPU、WebView 截图、模型/网络耗时。
4. 不能将 CI 的 20 秒中位数解释为用户操作速度提升 100x，也不能代表真实 Obsidian 运行时性能。
5. 目前只记录整条 workflow 的 wall-clock；本轮可用的 GitHub Jobs 结果只返回 step 状态，没有 step 起止时间，因此 Install / Core / Future / docs gate / Build 的独立耗时仍未测量。后续需补可复现的 step timer，并在同 runner 上至少重复 3 次。

该报告仅补充 Issue #18 / #40 的 CI wall-clock 观测，不作为关闭性能总目标的证据。
