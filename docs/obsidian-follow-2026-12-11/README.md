# 正式库真实跟随：本轮未跑通，原因是插件没有加载

## 已做到的

1. 在 Obsidian 里用 Web Viewer 打开了知识区视频
   `https://www.bilibili.com/video/BV11eZ8YLEZ6`（《再见，Switch……》，86 条字幕，播放正常）；
2. 库内 B 站登录态可用（首页可见头像与「已关注」）；
3. 把 `video-margin` 写进了 `.obsidian/community-plugins.json`
   （原文件已备份为 `community-plugins.json.bak-vm-20261211`），manifest 与已部署 main.js 都在。

## 没做到的：命令找不到

命令面板里搜「随堂笔记」「跟随」「Video Margin」都返回**未找到命令**，
说明插件没有被加载。随后执行「重新加载 Obsidian」，视频仍在原进度播放、面板依旧搜不到命令，
说明重载没有真正生效。

因此：**没有触发跟随，也没有生成新笔记**。本轮不声称跑通。

## 判断（待确认项）

- `community-plugins.json` 里原本只有 `better-plugins-manager`，说明插件是被 Better Manager
  以「按需/延迟加载」方式托管的；
- 插件 main.js 是 1,194,174 B（与本仓 dist 一致），文件本身没问题；
- 因此要么需要 Better Manager 里显式启用，要么需要真正重启 Obsidian 一次。

## 下一步（需一次真实重启或显式启用）

1. 用 Better Manager 界面把 Video Margin 设为启用；或
2. 完整退出并重开 Obsidian（不是「重新加载」）；
3. 再在视频页执行「开关随堂笔记」，跟随后检查 `Video Notes/` 下是否出现新笔记与待核实块。
