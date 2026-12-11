# 写作密度口径（2026-12-11）

## 问题

#117 的核心症状是短段膨胀（15.5 秒 → 831 字、3.5 秒 → 727 字），但代码里没有
“证据增量 → 写作预算”的度量：输出预算只由模型窗口决定，质量 rubric 也没有接入提交路径。
在没有任何真实分布时直接拍阈值，会误杀正常的长讲解段。

## 做法

只做**测量与记录**，不判定好坏、不阻塞提交：

| 文件 | 职责 |
| --- | --- |
| `domain/writing-density.js` | 纯计算：本段字幕/ASR 字符、草稿字符、时长、字每分、草稿÷证据 |
| `application/pipeline-coordinator.js` | 提交成功时把 `writingMetrics` 随 COMMITTED 迁移写入 Job；计算失败只记诊断，不拖垮已写入的笔记 |
| `contracts.js` | 校验 `writingMetrics` 的计数为非负安全整数、比值为非负有限数或 null |
| `tools/writing-density-report.cjs` | 只读报告：读 job-store，按真实 committed 片段输出表格与描述统计；支持 `--target` 过滤 |

口径：

- `evidenceChars` 只数本段 `bundle.subtitles` + `bundle.transcripts` 的文本，不把上下文、
  标题、图片/图注算成证据；
- `draftChars` 取模型原始正文（`job.draft.markdown`），不含后插的图片；
- `durationMs = range.endMs - startMs`；`charsPerMinute` 在 0 时长时为 null；
- `evidenceRatio = draftChars / evidenceChars`；无文本证据时为 null，不返回 Infinity/NaN。

## 真实分布（只读 job-store，2026-12-11）

《模电》笔记，16 个 committed 片段（prompt 3.5.1）：

| 指标 | 中位数 | P90 | 最大 |
| --- | ---: | ---: | ---: |
| 草稿字符 | 539 | 812 | 831 |
| 字/分 | 2155.1 | 3218 | 12304.7 |
| 草稿÷证据 | 7.14 | 12.26 | 42.76 |

最明显的离群点是 `04:00–04:03`：3.5 秒、17 字证据、727 字草稿，**12304.7 字/分、42.76 倍**。
这与 issue 里的“3.5 秒 → 727 字”吻合，是当前最强的膨胀证据。

全部课程 37 个 committed：草稿中位数 412 / P90 779，字每分中位数 1594.8 / P90 3143，
草稿÷证据中位数 6.41 / P90 13.71。说明不同课程/片段长度差异很大，不能只看字数绝对值。

3.8.1 的真实探针（3 个片段 × 3 档上下文 + baseline，共 12 次）输出 224–589 字，未复现 727 字；
但这 12 次没有写回 job-store，因此不能当作 3.8.1 的账本分布。

## 判断

- 3.5 秒 727 字是明确离群；如果要先做**诊断警告**，可考虑
  `charsPerMinute > 6000` 或 `evidenceRatio > 30`，但当前只有 1 个这种样本，**不应直接阻塞**。
- 下一步应积累至少 20 个 3.8.1 的真实 committed 片段，再决定闸门；同时区分
  `section.action=start` 与 `continue`，避免把正常的新章节长文误判为膨胀。
- 当前版本只记录，不下结论；报告也不进入笔记正文。

## 未验证 / 边界

- 未在真实新提交上观察到 `writingMetrics` 落盘；当前只有纯函数/契约测试与旧账本离线计算。
- 没有人工质量标注；高密度不必然是坏事（新章节、长推导可能确实需要更多字）。
- 证据字符只覆盖字幕/ASR；纯板书段 `evidenceChars=0`，比值不可用。
- 报告是只读诊断，不改变任务状态、不减少输出、不自动重试。

## 回退

删除 `writingMetrics` 写入与报告工具即可；旧 Job 没有该字段仍可读，数据格式无迁移。
