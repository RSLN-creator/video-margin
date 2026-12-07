# P1-D 实机试运行

在真实 Obsidian 1.15.1 的隔离库里跑播放生命周期与状态持久化。
全部读数来自渲染进程里的真实 `<video>` 元素与插件实例，不模拟、不推断。

## 方法：CDP 直连渲染进程

UI 点击验证不可靠（焦点被抢、标签页切换会让时钟重置、窗口遮挡会改变
`visibilityState`）。因此改用 Chromium 调试端口，在渲染进程内一次跑完整个流程：

```powershell
Obsidian.exe --user-data-dir=<隔离库配置> --vault=<隔离库> --remote-debugging-port=9333
node lifecycle-single.cjs 9333
```

工具放在 `_diag/vm-p06-spec/`（不进仓库）：`cdp-eval.cjs`、`lifecycle-single.cjs`、
`reload.cjs`、`longrun.cjs`。

**前置条件（踩过坑）**：隔离库窗口必须在前台。
纯视频（无音轨）在 `visibilityState: hidden` 时会被 Chromium 以省电为由暂停，
报 `AbortError: video-only background media was paused to save power`。
这不是产品缺陷，但会让"播放不推进"看起来像 bug。

## 结果汇总

| 组 | 项 | 结果 |
| --- | --- | --- |
| 播放生命周期 | 基线、连续播放、暂停、跳播、2 倍速、播放到结尾、切源、切回 | **8/8 PASS** |
| 插件重载 | 卸载、重载、重载后账本可读、应用未崩溃 | **5/5 PASS** |
| 长时间运行 | 10 秒连续播放单调推进、账本可读、暂停停住 | **5/5 PASS** |

### 播放生命周期（原始读数）

```
基线      d=30 rs=4 w=640
连续播放  s1=0.41 → s2=3.41，advanced=3.00，paused=false
暂停      q1=3.408 → q2=3.408，drift=0
跳播      currentTime=20，seeking=false
2 倍速    r1=20.81 → r2=24.81，advanced=4.00，rate=2
播放到结尾 ended=true（事件触发），t=30，d=30
切源      before=测试视频.mp4 → after=测试视频B.mp4，d=20，count=1
切回      d=30
```

### 插件重载

```
卸载   disablePlugin → 实例移除，无异常
重载   enablePlugin  → present=true，status=已启用（isolated）
账本   counts={total:1, pending:1, blocked:0, failed:0, committed:0}
```

重载后仍能读到卸载前写入的任务，证明任务**真正落盘**而非仅存内存。

## 跑出的真实缺陷：多播放器时读错媒体时钟

同一课程开两个播放器标签后，页面里同时存在多个 `<video>`。
`capture.js` 的 `playerSnapshot` 原选择规则是：

```js
videos.find((el) => el.videoWidth && !el.paused) || videos[0]
```

当都在暂停时它会取 `videos[0]`——那可能是**隐藏**的残留标签页。

真机实测对比（3 个 video，2 个隐藏 30s、1 个可见 20s）：

| | 选中 | 时长 | 可见 |
| --- | --- | --- | --- |
| 修复前 | 测试视频.mp4 | 30s | ❌ 隐藏（时钟 0） |
| 修复后 | 测试视频B.mp4 | 20s | ✅ 可见 |

后果不是崩溃，而是**时间戳与截图整体错位**：读 0 秒却截当前画面。
这类错误界面上看不出异常，只有在多标签场景才显现。

修法：选择优先级改为

1. 可见且在播；
2. 可见且有画面；
3. 在播；
4. 任意有画面。

"可见"用 `offsetParent !== null || getClientRects().length > 0` 判断，
兼容某些布局下 `offsetParent` 恒为 null 的情况（那时退回原有的"在播优先"）。

回归用例：`test/capture-clock.test.cjs` 7 项，已并入 `test:core`。

## 仍未验证

| 项 | 说明 |
| --- | --- |
| 真实课程连续 60 分钟 | 本轮只跑 10 秒 + 30 秒视频 |
| 采集到的截图与时间对应 | 未开启记录（无有效密钥），未产生真实截图 |
| 字幕 / ASR / 音频提取 | 未验证 |
| B 站 Web Viewer 路径 | 未验证（本轮只用库内播放器） |
| 明暗主题、285px 窄栏 | 未验证 |
| 正式库开启后的行为 | 按要求未做 |

**结论**：播放器生命周期与任务持久化在真实 Electron 里已验证通过；
"2.0 在真实课程里跑通"仍未验证。
