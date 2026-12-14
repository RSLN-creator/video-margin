# Documentation Index

## 当前有效入口

当前产品与实现说明已收敛到仓库根：

- [README](../README.md)：当前单主线能力、使用、费用与边界。
- [ARCHITECTURE](../ARCHITECTURE.md)：当前活跃模块与数据流。
- [ACCEPTANCE](../ACCEPTANCE.md)：已验证项与尚未验证的真机验收。
- [IMPLEMENTATION_RULES](../IMPLEMENTATION_RULES.md)：修改代码的硬边界。
- [PROJECT_STATUS](PROJECT_STATUS.md)：当前版本、交付状态与剩余风险。
- [0.7.x 后续路线](plans/0.7.0-next-phase-plan.md) 与 [计划评估/讨论](plans/0.7.0-plan-assessment.md)：冻结大改动；继承 #233/#117 历史真实基线，R1a（无模型费用）/R1b（授权文本）/R2（单独授权 ASR）/R3（批次授权的五类真实课程）→ R4 服务化恢复课堂视觉证据与复习调度。当前仅规划，R1a 尚未执行。

测试数、测试文件数统一以 `node tools/test-counts.cjs` 为准。

## 历史档案（只读证据，不代表当前功能）

本目录其余带日期、阶段前缀（如 `p1*`、`p2*`、`q0*`、`s6*`、`g0*`、`g1*`）或主题目录（`quality/`、`prompt-references/`、`gpt-compare/`、`real-follow-acceptance/` 等）的文件是旧架构/旧实验当时的记录。它们可能提到已退役的旧 pipeline、FollowSession、视觉截图/搜图/OCR、语义时间线、旧评估脚本、旧设置页或旧命令；这些**不再属于当前产品**，不能据此宣称能力仍可用。

历史证据保持原样以便追溯；如需恢复旧能力，必须基于当前单主线重新设计、接入与验收，而不是从历史模块直接复活第二套路径。本轮逐文件可达性与退役台账位于 `_diag/migration-audit/`。
