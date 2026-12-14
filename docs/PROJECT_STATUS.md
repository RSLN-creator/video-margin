# Video Margin — Project Status（Round 16）

**日期：** 2026-12-14
**源码版本：** `0.7.0`（开发分支；未创建 GitHub Release/tag）
**基线：** `e71d833`（原 0.6.0 已提交线）；整理提交与逐轮审计记录见仓库历史及 `_diag/migration-audit/`。

## 已完成

- 全盘静态审计：逐文件台账、可达性、能力矩阵与 Round 0–15 每轮记录保存在 `_diag/migration-audit/`。
- 新课程流单一生成路径：旧 pipeline/FollowSession/rollup/资产覆盖/旧设置页全部退出源码树。
- 生产可达性最终复核：所有生产 `.js` 都从 main.js require 可达；旧视觉/搜图/OCR/语义检索/质量守卫/评估蓝图模块已整体退役到 Git HEAD。
- Wave D：旧评估与一次性质检工具删除，只保留 gates/build/test/asr 相关工具；入口文档（README/ARCHITECTURE/ACCEPTANCE/IMPLEMENTATION_RULES/本页）已改为当前单主线。
- ASR M1：无字幕时默认启用新课程流 ASR 回退；真实 PCM→WAV、窗口/尾段、部分失败明示、预算硬闸与 `priorSpent` 费用传递、v2 设置开关。
- 最终构建与五道闸门见本轮报告；测试数、文件数由 `node tools/test-counts.cjs` 给出。

## 当前阶段与后续路线

- **现在处于 R0 完成、待进入 R1 真机验收**：0.7.x 冻结新增大规模架构变动，先按 [0.7.x 后续路线](plans/0.7.0-next-phase-plan.md) 完成真实 B 站有字幕课程 → R2 经授权 ASR → R3 真实课程教学质量验收。
- 计划评估、事实复核与取舍见 [计划讨论与评估](plans/0.7.0-plan-assessment.md)。`main.js` 渐进收敛、性能/存储优化均以真实证据触发，不预先大重构。
- **尚未恢复的能力**：课堂视觉证据、完整复习调度/FSRS、外部搜图/OCR、语义时间线、旧任务恢复/rollup；它们作为新主线服务需求列入 R4/后续，不因旧码在 Git 历史中而宣称可用，也不做旧版本兼容层。
- 旧重建计划 [rebuild-plan-single-pipeline-2026-12-14.md](rebuild-plan-single-pipeline-2026-12-14.md) 已标为历史归档。

## 当前可用能力

- B 站 WebViewer/库内播放器跟随、真实分P刷新、平台字幕或 ASR 无字幕回退。
- 新课程流：结构大纲→有界路由→随堂草稿→成稿/总结→备份与用户编辑待确认。
- Home 状态/最近整理/最近学习/续播/复习入口；用户命令触发的复习卡。
- v2 设置五页与费用/正式库写入保护。

## 仍需真实环境确认

- 真实付费 DeepSeek ASR 与无字幕视频的完整音频捕获/finalize：目前仅确定性测试，未真机实测。
- 真实 Obsidian 安装 smoke：正式库的部署文件与哈希可核对，但真实 Obsidian 界面内的完整音频/ASR 交互仍需人工验收。
- 长课教学质量、人工编辑冲突体验、provider 实际账单与估算误差需人工验收。
- 历史 `docs/` 中带日期/阶段文档是旧实验证据，部分描述已删除能力；不得据此宣称当前仍支持视觉/OCR/搜图/旧 pipeline/旧评估命令。

## 交付/发布状态

- 本轮改动提交到开发分支并推送云端；未创建 GitHub Release/tag，正式库仅做本地部署。
- 真实付费调用需单独明确授权后再做。
