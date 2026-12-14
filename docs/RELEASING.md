# 发布与安装途径

## 当前状态

- 版本：`0.5.0`（`manifest.json` 与 `package.json` 一致）。
- 分发方式：GitHub Releases 预览构建。发布工作流为 `.github/workflows/release.yml`，推送与 `manifest.json` 完全相同的 tag 时触发。
- Obsidian Community 目录：**尚未提交/上架**。上架前用户只能在 GitHub Releases 手动安装，或通过 BRAT 等第三方测试版安装器安装。

## 每次发布步骤

1. 更新 `manifest.json` 与 `package.json` 的 `version`，提交并推送默认分支。
2. 创建与 manifest 版本**完全相同**的 tag（不要加 `v` 前缀）：

   ```bash
   git tag -a 0.5.0 -m "0.5.0"
   git push origin 0.5.0
   ```

3. GitHub Actions `Release Obsidian plugin` 自动执行：安装依赖 → 校验 tag = manifest.version → 五道项目闸门 → `package-release.ps1` 打包 → 生成构建来源证明 → 创建 GitHub Release。
4. 检查 Release 附件必须包含：
   - `main.js`
   - `manifest.json`
   - `styles.css`
   - `video-margin-<版本>.zip`（含 `video-margin/` 目录及 `licenses/`，供手动安装）

5. Release 详情页：<https://github.com/RSLN-creator/video-margin/releases>

## 用户安装

- **手动/GitHub**：保持 Obsidian 关闭，解压 `video-margin-<版本>.zip` 到 `<Vault>/.obsidian/plugins/`，确认存在 `<Vault>/.obsidian/plugins/video-margin/manifest.json`，重开 Obsidian 并在第三方插件里启用。
- **BRAT 等测试版安装器**：仓库填 `RSLN-creator/video-margin`。
- **官方 Community 目录（审核通过后）**：Obsidian → 设置 → 第三方插件 → 浏览 → 搜索 Video Margin → 安装并启用。

## 提交到 Obsidian Community 目录（需要仓库所有者操作）

官方说明（2026-12 查阅）：

- [Submit your plugin](https://docs.obsidian.md/plugins/releasing/submit-plugin)
- [Release your plugin with GitHub Actions](https://docs.obsidian.md/plugins/releasing/github-actions)
- [Submission requirements for plugins](https://docs.obsidian.md/community-directory/submission-requirements-for-plugins)
- [Developer policies](https://docs.obsidian.md/community-directory/developer-policies)

官方新流程**不再通过向 `obsidianmd/obsidian-releases` 提交 PR 上架**，而是：

1. 仓库根目录准备 `README.md`、`LICENSE`、`manifest.json`，并符合开发者政策与提交要求。
2. `manifest.json` 版本使用 `x.y.z`，在默认分支提交；创建同名 tag 的 GitHub Release，并直接挂载 `main.js`、`manifest.json`、`styles.css` 三个附件（本仓库工作流已自动完成）。
3. 用 Obsidian 账号登录 <https://community.obsidian.md>，在个人资料中关联拥有该仓库的 GitHub 账号。
4. 进入 Plugins → New plugin，提交仓库 `https://github.com/RSLN-creator/video-margin`，确认维护承诺并提交审核。
5. 自动审核反馈会在目录页面显示；修正后递增版本并发布新的 GitHub Release，无需重新走初次提交。

### 提交前仍缺的人类决策/操作

- **根目录 `LICENSE` 尚未添加**：许可证是仓库所有者的法律选择，不能由自动流程代替决定。选择许可证并在根目录加入 `LICENSE`、在 `README.md` 标明之前，不应向官方目录提交。
- 需要使用仓库所有者的 **Obsidian 账号登录** `community.obsidian.md` 并关联 GitHub；自动代理不在第三方网站代替账号登录或接受政策。
- 官方目录会做自动审核，可能存在政策整改项；通过前不要宣称“已在社区市场可安装”。
- 当前 `0.5.0` 的新知识地图主线仍为实验性、默认关闭，定位为预览发布；是否作为正式稳定版提交社区需先完成蓝图中的真实长课验收。
