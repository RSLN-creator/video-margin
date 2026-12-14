# Video Margin 实现规则（0.7.0 单主线）

测试项数以 `node tools/test-counts.cjs` 为准。

## 1. 单一生成路径

- 生产只允许 `main.js → ObsidianCourseFlow → CourseFlowEngine` 一条课程生成/成稿路径。
- 不得重新引入 `FollowSession`、`PipelineCoordinator`、`ObsidianPipeline` 或第二套设置页；旧实现只在 Git 历史。
- 新能力必须接入当前引擎/适配器，并有真实可达调用链；不得只留模块、命令或 UI 假开关。

## 2. 模块边界

- `domain/`、`ai/`、`note/` 纯逻辑不得 `require('obsidian')`；domain 不访问 DOM。
- 设置/界面逻辑不塞回 main；模型/存储通过适配器/端口注入。
- 生产入口只准 require 实际使用的模块；工具、评估与一次性质检不入运行时依赖。

## 3. 证据与笔记安全

- 证据（cue/transcript）必须有真实来源与可核对时间区间；ASR 只来自实际捕获 PCM，不伪造词级或句级时间。
- 上下文从笔记正文重建，不维护与正文竞争的长期索引。
- 笔记提交必须经应用层 notes 端口/账本与所有权检查；不得直接 `vault.modify` 绕过 CAS/备份。
- 用户改过的草稿、手写正文与用户属性必须保留；自动成稿遇到用户编辑只能显式待确认，不静默覆盖。
- 删除/清理只碰插件自己的退役数据与明确请求，不删除活跃账本、检查点或用户 Markdown。

## 4. 费用与不可用

- 所有付费请求（文本/ASR）必须受本课上限约束，并诚实记账/提示；ASR 与文本共享 `softCap`，费用带入使用 `priorSpent`。
- 无字幕且 ASR 关闭/不可用时明确拒绝并解释，不编造笔记。
- 不支持的视觉/OCR/搜图/旧评估不得留下空壳命令或 UI 假能力；若要恢复，按新产品能力重新设计并实测。

## 5. 验证

- 修改后运行 `node tools/gates.cjs`，全部通过方可交付；构建元数据 `BUILD.json` 属生成物，检查 diff 后按需恢复不混入源码提交。
- 不手抄测试总数进当前入口文档，统一写 `node tools/test-counts.cjs` 取数指针。
- 没在真实环境/付费调用验证的路径必须标为未验证；单元测试通过不能冒充真机通过。
