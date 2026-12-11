# 正式库跟随：第二轮仍未跑通（插件命令不出现）

## 本轮做了什么

1. 在 Obsidian 打开知识区视频 `BV11eZ8YLEZ6`，登录态正常；
2. 检查发现：**Obsidian 关闭时会用内存状态覆写 `community-plugins.json`**，
   所以"运行中改文件"必然被冲掉——这解释了第一轮为什么白改；
3. 改为**先完整退出 Obsidian、再写入启用项**：
   ```json
   ["better-plugins-manager", "video-margin"]
   ```
   重启后该文件保持住了（已确认）；
4. 重启（新 PID 28548）后搜索「随堂笔记」仍然 **未找到命令**；
5. 用最小 obsidian 桩在 Node 里直接加载已部署的 `main.js`：
   - **加载成功**，导出类 `VideoMarginPlugin`；
   - `onload` 报 `this.loadData is not a function`——这是桩缺 API，不是插件缺陷。

## 结论

- 插件 bundle 本身能从磁盘正常加载，语法与导出都没问题；
- 启用列表也确认写对了、并保持住了；
- 命令仍然不出现 ⇒ 大概率是 **Better Manager 接管了插件加载/启停**，
  它不认这条启用项，或者在加载前做了拦截。
  （库内 `community-plugins.json` 原本只有 `better-plugins-manager` 一个也印证这一点。）

## 下一步（两条路，都不需要你操作）

1. 读 Better Manager 的 main.js，找到它的插件启用清单存储位置，按它的格式登记；
2. 或者临时禁用 Better Manager，让 Obsidian 原生的启用列表生效，验证完再恢复。

截图：`vault-bili-logged-in.png`、`plugin-command-missing.png`、`after-restart-still-missing.png`。
