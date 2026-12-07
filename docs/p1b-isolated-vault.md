# P1-B 隔离 Vault 实机加载记录

本文件记录**真实执机取证**。每条都给出可复现的判定方式与实测值。

## 环境

| 项 | 值 |
| --- | --- |
| Obsidian | 1.15.1，`D:\2_Download_Main\1_Obsidian_efficiency\Obsidian.exe` |
| 正式库（**只读，全程未改动**） | `D:\10_Study\0-Obsidian` |
| 隔离库 | `D:\9_Code_Workspace\_work\vm-isolated-vault` |
| 独立用户数据目录 | `D:\9_Code_Workspace\_work\vm-obsidian-userdata` |
| 开发版产物 | 仓库 `dist.main.js` 复制为 `main.js`，SHA256 与仓库一致 |

## 启动方式（关键：不干扰正式库）

正式库实例已在运行，直接 `obsidian://open` 会被它接收而不切换库。必须用**独立用户数据目录**
起第二个实例：

```powershell
$exe = "D:\2_Download_Main\1_Obsidian_efficiency\Obsidian.exe"
$ud  = "D:\9_Code_Workspace\_work\vm-obsidian-userdata"
$iso = "D:\9_Code_Workspace\_work\vm-isolated-vault"
Start-Process $exe -ArgumentList "--user-data-dir=`"$ud`"", "--no-sandbox", "--vault=`"$iso`""
```

`$ud\obsidian.json` 必须先登记该 vault，否则 `--vault` 不生效，界面会退回仓库选择器。

## 走过的弯路（不要重走）

1. 只写 `--user-data-dir` 而目录里没有 `obsidian.json` → 弹仓库选择器，库没加载。
2. `obsidian://open?path=...` 在未登记时 → 报 "Vault not found"。
3. 每次启动都弹「你是否信任这个仓库的作者？」→ 确认它只关掉对话框，**不会**让插件加载。

## 真正的根因：受限模式（受限模式下第三方插件一律不运行）

异常现象：插件目录存在、`community-plugins.json` 里有 `video-margin`、`main.js` 可正常解析，
但命令面板搜不到任何命令，界面也无插件痕迹。

判定（设置 → 第三方插件）：

- 显示「退出受限模式」按钮 = **仍在受限模式**，插件不会运行；
- 显示「安全模式 → 开启」按钮 = 已退出。

解除后，「已安装插件」立即列出 `Video Margin v0.4.12 作者 RSLN-creator`，开关为开。

## 验收判定（可复现）

| 判据 | 通过形态 | 失败形态 |
| --- | --- | --- |
| 插件是否加载 | 命令面板出现 `Video Margin: 打开视频` | 「未找到命令」 |
| 插件是否真的运行 | `data.json` 被写出（设置持久化） | 无 `data.json` |
| 播放器是否启动 | 新标签页标题为视频名，控件浮层渲染 | 空白页或报错 |
| 媒体时钟是否走 | 底部时间从 `0:00` 推进到 `0:12 / 0:30` | 停在 `0:00` |

## 实测结果（2026-12-07）

测试素材：`课程/测试视频.mp4`，30 秒，640×360，H.264，由 ffmpeg 生成
（`color` + `geq` 渐变，不依赖字体，避免 drawtext 在无 Fontconfig 时崩溃）。

| 检查项 | 结果 | 证据 |
| --- | --- | --- |
| 隔离库真实加载 | ✅ | 窗口标题 `新标签页 - vm-isolated-vault - Obsidian 1.15.1` |
| 开发版产物部署一致 | ✅ | `main.js` SHA256 `74397D40…298DB0A` 与仓库 `dist.main.js` 相同 |
| 插件在隔离库启用 | ✅ | 设置页列出 v0.4.12，开关为开 |
| 命令注册成功 | ✅ | 命令面板出现三条 Video Margin 命令 |
| 设置持久化 | ✅ | `data.json` 1313 字节，写出全部 25 个配置键 |
| 库内播放器启动 | ✅ | 打开「测试视频」后进入 VS `video` 视图，控件浮层渲染 |
| 视频解码正常 | ✅ | 首帧渐变画面正常显示 |
| 媒体时钟推进 | ✅ | `0:00` → `0:12 / 0:30` |
| 未开启时不写笔记 | ✅ | 笔记 SHA256 前后一致 `D32C2836…18A245` |
| 未开启时不产生附件 | ✅ | 隔离库无新建 assets 目录 |

## 退出受限模式后的安全行为

`data.json` 实测默认值（节选）：`autoCreateNotes: false`、`apiKey: ""`、`recordIntervalSec: 45`、
`noteFolder: "Video Notes"`、`noteHeading: "## 随堂笔记"`。

即：即使插件在隔离库里完整运行、视频真实播放，**只要没显式开启，它不会写任何笔记**。
隔离库笔记的手写内容在整轮播放后逐字节未变。

## 仍未验收（不得写成已通过）

| 项 | 状态 |
| --- | --- |
| 截图采集与时间对应 | ❌ 未验证（需要开启记录并配置 API Key） |
| 字幕 / ASR 通道 | ❌ 未验证 |
| 音频提取 | ❌ 未验证 |
| B 站 Web Viewer 字幕归属 | ❌ 未验证 |
| 插件卸载/重载后任务不丢 | ❌ 未验证（需要真实的 2.0 任务链路，见 P1-C） |
| 连续播放 60 分钟 / 2 倍速 | ❌ 未验证 |
| 明暗主题、285px 窄栏 | ❌ 未验证 |

**上一行任何一项未执行，都不得在报告中写成"实机通过"。**
