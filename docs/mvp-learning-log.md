# Video Margin MVP 学习日志

本文件只记录跨轮次仍然影响决策的事实。每轮以正式库真实产物为准，测试只作为回归门禁。

## Cycle 1 · 2026-12-11：可重复跟随闭环

### 起步状态

- `main@f903106`，部署版 `0.4.12 @ 7bb4b37`，构建与安装文件哈希一致。
- 正式库通过 Better Manager 实际加载了插件，但 `community-plugins.json` 不直接列出它。
- 活动页面是笔记/复习视图时，`video-margin:toggle` 的媒体视图检查会让命令不可用。
- 账本有 6 个 blocked：5 个旧提示词截断，1 个组装冲突。

### 已确认根因

1. 自动化必须先激活真实 `webviewer`，不能从任意活动叶子直接调用命令。
2. `enabled=true` 只代表 FollowSession 已创建，不表示首个证据片段已经持久化；原状态栏会过早显示“跟随中”。
3. 笔记级待核实收拢会移动历史 callout，旧 `validateAssembly` 把它误判成正文被改写，造成可恢复任务永久 blocked。
4. 旧摘要策略会为了 12 行上限删除疑点正文；折叠成单块已经足够降低视觉密度，不需要删信息。
5. 无字幕视频会走音频证据；播放器环形缓冲的样本边界比采集片段多出几十到几百毫秒，原实现直接落盘会让 `audioSegments` 越出 `bundle.range`，所有片段都卡在内存队列。

### 本轮改动

- 新增 `video-margin:follow-diagnostic`：输出插件、视图、媒体身份、跟随阶段、目标路径和最近任务的安全 JSON。
- 状态按 `waiting-first-capture / following / paused / sample-stalled / first-capture-timeout` 分类。
- 新增 `tools/real-follow-driver.cjs`：正式库激活 webview、绑定笔记、播放、等待 committed、截图并输出机器可读结果。
- 待核实只收拢成一个折叠 callout；组装校验允许 callout 移动，但逐条确认旧疑点仍存在。
- 所有路径的 PCM 都按片段半开区间精确切片；全量路径和覆盖率 partial 路径使用同一条裁剪规则。

### 正式库证据

| 验证 | 结果 |
| --- | --- |
| Driver smoke 1 | 2 committed，笔记 78 → 665 B |
| Driver smoke 2 | 观察到 `paused → waiting-first-capture → following`，2 committed，笔记 78 → 802 B |
| Driver 截图 | `artifacts/vm-mvp-driver2.png`，760,269 B，SHA256 `5950A087…` |
| 记录型视频 driver | `BV11eZ8YLEZ6` 自动新建 webview，4/4 committed，笔记 78 → 3,044 B |
| 记录型截图 | `artifacts/vm-mvp-record3.png`，602,627 B，SHA256 `4CE499CC…` |
| 历史 blocked 恢复 | 6/6 全部 committed；账本 184 committed、0 pending、0 blocked、0 failed |
| Coverage 对账 | 模电第 1 课 48 present / 0 missing / 2 unknown；Media Notes 3/3 present |

### 质量观察

- 新段落内容与模电课程主题一致，有公式、成立条件和画面帧，不再出现错误字幕串课。
- 两个短间隔段落仍会重复同一参考方向定义；下一轮应优先测量 `contextStrategy=balanced` 与去重规则，不继续堆提示词。
- 记录型视频的标题、三种形态、记忆点和待核实块均正常；说明按内容类型选形态的链路已实际生效。
- Cheese 全集笔记仍有 4 条历史 coverage 找不到正文草稿；这些是笔记重置前记录，保留待显式处理，不自动清除。

### 未完成

- 连续 6 次、120 分钟的稳定观察尚未完成。
- 本轮未执行每 3 轮一次的独立代理审查；Cycle 3 后执行。
