# 正式库真实跟随：跑通了（2026-12-11 13:32）

## 产物

- 真实笔记：`switch-note-real.md`（库内 `Video Notes/再见，Switch…….md`，1,278 B）
- Obsidian 渲染截图：`obsidian-render.png`（左侧 webview 播放，右侧笔记实时长出内容）

## 笔记里有什么

```
video: https://www.bilibili.com/video/BV11eZ8YLEZ6/
### Switch 的混合形态与「前所未见」的说法
三种用法：接电视当家机 / 拿起当掌机 / 拆 Joy-Con 与身边人同玩
![[…sha256-5f1fea79….png]]      ← 画面帧按段落插入
- 家用机 / 掌机 / 分享 三条
记忆点：三种形态不是三台机器，而是同一台机器的三种使用场景。
> [!question]- 待核实
> - 「Switch 的混」之后的具体论述……（核对：回看 01:20 之后的语音）
```

三项本次改动在真机都生效：**标题兜底**（标题有信息量、不是"复习导入"）、**图片插入**、**待核实块**。
这段是评测类，形态走"形态 + 用例 + 记忆点"，没有硬套知识点。

## 跑通前修掉的三个加载期崩溃

| # | 报错 | 根因 |
|---|---|---|
| 1 | `reading 'values'` | `syncStatusBar()` 早于 `this.sessions = new Map()` |
| 2 | `reading 'allMediaViews'`（回调） | 方法作为回调被调用时丢 `this` |
| 3 | `reading 'allMediaViews'`（装配） | `allMediaViews()` 直接读 `this.media`，而 media 之后才装配 |

连带查清：**插件加载失败时 Obsidian 会把它从 `community-plugins.json` 剔除**——
这就是前两轮"启用项总是消失、命令搜不到"的真正原因。

## 复现步骤（可照抄）

1. 关闭 Obsidian（运行中改 `community-plugins.json` 会被内存状态覆盖）；
2. 写入 `["video-margin","better-plugins-manager"]`；
3. 启动 Obsidian → Web Viewer 打开 B 站视频 → 状态栏点「开始跟随」；
4. 约 30s 后 `Video Notes/` 出现同名笔记，随播放持续追加。
