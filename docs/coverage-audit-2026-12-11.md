# Coverage 与正文对账（2026-12-11）

## 问题

`coverage.json` 只记录“某个时间范围提交过”，但提交成功后笔记仍可能被重置、
被用户改写或整篇替换。此时重播会命中 `covered` 短路，**静默跳过正文里已经不存在的段**。

真实《模电》账本只读对账结果：

```text
target: Video Notes/【模电-模拟电子技术基础】零基础 期末速成 全集.md
jobs 16 · records 16 · present 12 · missing 4 · unknown 0
missing:
  8194–23686    low    17 字草稿
  23686–39187   high  225 字草稿
  39187–54663   high  346 字草稿
  54663–70163   high  412 字草稿
```

manifest 已独立确认：这 4 段是第一串 committed（笔记重置前）的草稿，最终笔记里没有；
coverage 却仍保留它们。第 1 条草稿只有 17 字，按归一化子串判断仍缺失，但置信度标 low。

## 做法

只做**只读对账 + 用户显式确认后的选择性清除**，不自动删任何记录：

| 文件 | 职责 |
| --- | --- |
| `domain/coverage-audit.js` | 纯对账：coverage 记录 + job 草稿 + 正文 → present / missing / unknown |
| `infrastructure/coverage-store.js` | 新增 `removeByJobIds()`：一次原子写入，按 jobId 删除多区间记录 |
| `application/pipeline-coordinator.js` | `auditCoverage(targetPath)`；`clearStaleCoverage()` 清除前重新对账 |
| `ui/coverage-audit-modal.js` | 只列 missing/unknown；清除再弹确认；不清 present/unknown |
| `main.js` | 命令「2.0：检查当前笔记覆盖索引」 |

判据：

- 归一化去掉图片嵌入/图片语法与全部空白，再判断草稿是否为正文子串；
- 草稿归一化后 < 12 字 → `unknown`（无法可靠判断），不提供清除；
- 12–23 字 → 可判 missing，但标 `low` 置信度；≥ 24 字 → 高置信度；
- `clearStaleCoverage` 内部重新 audit，只删当前仍 `missing` 的 jobId；
- 清除只删除 coverage 记录，**不改笔记**；清除后必须重播对应时间段才会补回正文。

## 证据

- 本机 `test/coverage-audit.test.cjs`：5 项全过，覆盖 present/missing/unknown、
  低置信度短草稿、只删 missing、正文补回后不删、store 选择性删除。
- 真实 Vault 只读对账结果见上；未修改 Vault、未调用模型、未清除任何记录。
- `npm run test:core`、`test:future`、`check:catch`、docs gate、architecture gate、build 全绿。

## 未验证 / 风险

- 未在真实 Obsidian 里点击命令与 Modal；没有真实按钮点击证据。
- 归一化子串判据无法区分“被重置”与“用户手改”；因此清除必须人工确认。
  用户手改后清除记录并重播，可能产生重复内容——确认框已明确提示。
- 低置信度短草稿的 missing 可能是巧合；不自动清除。
- 清除后是否补回取决于重播时字幕/截图/模型是否成功，本功能不保证。

## 回退

删除命令与 Modal、移除 `removeByJobIds` 即可；coverage 文件格式未变，
已清除的记录无法从本模块恢复（清除前应让用户明确确认）。
