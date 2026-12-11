# 成对盲评：生产 Prompt Profile 对照协议

本工具对应 Issue #110 的质量评测阶段。它提供可复现的成对生成、随机 A/B 盲化、独立评分和解盲汇总。**工具具备不等于候选质量已被验证；CI 通过也不等于模型生成质量提升。**

## 1. 比较对象与可证明范围

默认比较：

- **Baseline**：冻结的 `ai/prompts/follow-note-baseline-3.5.1.js`，Prompt 3.5.1。
- **Candidate**：当前生产模块 `ai/prompts/follow-note.js`，当前版本 3.8.1。

这是一次**端到端生产 Prompt Profile 比较**，不是单变量因果实验。Candidate 包含当前媒体类型适配、独立输出语言契约、完整目标笔记上下文接口和自适应格式参考；Baseline 保留历史 3.5.1 写法，不具备这些新增行为。因此即使 Candidate 胜出，也只能说明这组组合改动在本样本集与本次请求参数下整体表现较好，不能把改善单独归因于媒体分类、语言契约或格式参考中的某一项。若需要知道某一项的独立贡献，应再设计消融组，其他条件保持不变。

当前 `ai/golden-set.js` 有 24 条样本，**24/24 均为 constructed**，不是用户真实课程逐句字幕。不能把构造样本写成真实课程结果。样本来源必须按 `provenance` 分开统计：
- `constructed`：教材级构造样本。
- `real-course`：真实课堂原始字幕/ASR，且经过人工抽查。
- `real-media`：真实非课堂媒体证据。
- `real-note`：从真实笔记改编的样本；不等同于原始课堂字幕。

本工具只向模型发送文本消息。即使样本填写 `frames`，帧也只作为时间标记，不会读取图片路径、不会发送图片像素；因此带帧样本**不能证明视觉理解、智能裁图或公式图像识别能力**。该范围由 #125 单独用真实像素评测。

Candidate 的生成器可以接收 `courseNoteContext`。样本只有在实际填写完整目标笔记内容时，才能评估历史笔记上下文的收益；Baseline 3.5.1 不消费这个字段。因此包含该字段的结果也是上述端到端 Profile 比较，不能当作“同一输入、仅修改文字 Prompt”的单变量实验。

## 2. 准备样本

可以将自有样本放在仓库外的私有 JSON 文件中，格式为数组或带 `samples` 字段的对象：

```json
{
  "samples": [
    {
      "key": "real-english-lecture-001",
      "provenance": "real-course",
      "mediaType": "lecture",
      "categories": ["electromagnetics", "formula-derivation"],
      "title": "Electromagnetic fields",
      "goal": "follow-note",
      "sourceLanguage": "en",
      "transcriptLanguage": "en",
      "outputLanguage": "en",
      "taskInstruction": "Create a self-contained study note in English. Preserve technical terms and do not invent missing derivation steps.",
      "range": { "startMs": 120000, "endMs": 190000 },
      "subtitles": [
        {
          "id": "cue-001",
          "startMs": 120000,
          "endMs": 126000,
          "text": "The electric field in an electrostatic field is conservative."
        }
      ],
      "frames": [],
      "contextView": "",
      "courseNoteContext": "可选：当前目标笔记的完整原文。只有 candidate 3.8.1 会使用该字段。",
      "speechGap": ""
    }
  ]
}
```

字段规则：
- `key` 在数据集内唯一；字幕/帧的 evidence ID 在样本内唯一，所有时间必须是非负毫秒值。
- `provenance` 必须准确标注；人工重写、模型总结或从笔记改编的文字不得伪装成原始字幕。
- `sourceLanguage` 与 `transcriptLanguage` 分开填写；翻译字幕不代表视频原声语言。
- `outputLanguage` 可以是 `zh-CN`、`en` 或 `source`。
- `taskInstruction` 是这次用户明确任务；Baseline 与 Candidate 接收同一条任务指令。
- `courseNoteContext` 可放完整的当前目标笔记；不得用摘要冒充完整原文。
- `frames` 只能提供时间标记，不能证明视觉内容已进入模型请求。

## 3. 执行成对实验

真实模型调用会把样本发送到 DeepSeek。必须显式加 `--confirm-deepseek-send`，且只允许发送你有权发送并授权评审者查看的资料。

默认小规模 smoke run（前 2 条构造样本）：

```bash
npm run eval:paired -- --limit 2 --runs 1 --confirm-deepseek-send
```

使用自有数据集并按实际设置预算运行：

```bash
npm run eval:paired -- \
  --samples /private/eval/video-samples.json \
  --runs 2 \
  --input-budget-percent 90 \
  --output-budget-percent 100 \
  --timeout-ms 90000 \
  --reviewers reviewer_one,reviewer_two \
  --out-dir /private/eval/run-001 \
  --confirm-deepseek-send
```

参数：
- `--model`：默认 `deepseek-flash`。必须出现在 DeepSeek 官方 `GET /models` 列表中，且提供有效的 `context_window` 和 `max_output_tokens`。
- `--input-budget-percent`：输入预算比例，10–100%，默认 100。
- `--output-budget-percent`：输出预算比例，10–100%，默认 100。
- `--timeout-ms`：每次模型请求超时，5000–300000ms，默认 90000。
- `--runs`：每条样本重复次数，1–10。
- `--samples`：显式提供文件时默认运行完整数据集；可再用 `--limit` 抽样。没有 `--samples` 时默认只跑前 2 条构造样本；`--limit 0` 表示不截断。
- `--reviewers`：至少两位不同评审者 ID。
- `--out-dir`：父目录；工具会在其中创建唯一、权限隔离的本次运行子目录。

预算和输入估算：
- 运行开始时读取官方 `/models`，记录模型 `context_window` 与 `max_output_tokens`。
- `output-budget-percent` 作用于官方最大输出上限，结果直接作为 Chat Completions 的 `max_tokens`。
- `input-budget-percent` 作用于预留所选输出上限后剩余的上下文窗口。
- 每条样本的 Baseline/Candidate 分别进行输入预检；任何一侧超过输入预算时，该侧标为 `input-budget-exceeded`，不发送请求，不裁剪字幕、完整笔记或其他证据。
- 输入预检使用 DeepSeek 公布的字符比例启发式，不是官方 tokenizer；最终实际 Token 数以响应中的 `usage` 为准。
- 两个版本使用相同的模型、官方元数据、输入/输出比例、`max_tokens`、temperature、thinking 配置和超时。每组调用顺序独立随机化。
- 报告保存模型元数据时间、两份 Prompt 文件 SHA-256、每条样本证据哈希、每一版请求哈希、估算输入 Token、实际 usage、延迟和可识别时的估算成本区间。未知模型价格会显示未知，不编造金额。

## 4. 独立盲评

工具输出在私有运行目录下：
- `paired-evaluation.reviewer-*.json`：匿名评审包；不同评审者看到的 A/B 顺序分别随机化。
- `paired-evaluation.blind-key.json`：私有 A/B 与 Baseline/Candidate 映射。
- `paired-evaluation.raw.json`：原始输出、错误、版本和实验元数据，只由协调者保管。

匿名包不包含 Prompt 版本、Baseline/Candidate 字样、模块路径或 provider 错误细节。失败输出只显示为不可用；若某侧无法生成，评审者可选 `insufficient-evidence`。不同评审者必须独立评分，不能先讨论，也不能打开 raw 或 blind-key。

每对样本需分别对 A 和 B 进行 1–5 分评分，并选择 A、B、tie 或 insufficient-evidence。维度包括：
- 事实准确性、证据/时间戳可追溯性、用户目标完成度、输出语言符合度；
- 内容覆盖率、教学/决策价值、结构可读性、冗余控制；
- 不确定性与冲突处理、外部研究与来源质量（不适用时为 null）。

严重错误以结构化对象记录 side、type 和 description。不能只写笼统印象。评审者看不到图片像素这一限制也会体现在匿名包中。

## 5. 解盲与汇总

每位评审者保存并提交完整的 reviewer JSON 后，由协调者运行：

```bash
npm run eval:unblind -- \
  --key /private/eval/run-001/video-margin-paired-eval-<run-id>/paired-evaluation.blind-key.json \
  --reviews /private/eval/run-001/video-margin-paired-eval-<run-id>/paired-evaluation.reviewer-1.json,/private/eval/run-001/video-margin-paired-eval-<run-id>/paired-evaluation.reviewer-2.json \
  --out /private/eval/run-001/video-margin-paired-eval-<run-id>/human-review-summary.json
```

解盲校验要求每位评审者的提交集合与 blind-key 中其全部映射精确相等，不能共同漏评；映射自身的重复 pair ID 或重复样本也会报错。报告会包含各维度均值、精确评分一致率、平均绝对分差、偏好次数、偏好一致率、严重错误和逐样本结果。偏好一致率是原始一致率，不是 Cohen's kappa；小样本只作描述统计，不作显著性结论。

评审分歧必须保留；重要事实争议要回到证据仲裁，不能用多数投票取代事实核验。机器筛查分数与人工评分分别呈现。

## 6. 数据和安全

字幕、视频标题、完整笔记上下文及生成正文会发送给 DeepSeek；原始结果与评审包会写入本机。请只使用有权限发送和允许评审者查看的材料。不要把私人课堂、身份信息、商业机密或未经授权的版权材料放入数据集。

每次运行在父目录下创建独立子目录；POSIX 平台目录权限为 0700，输出文件权限为 0600。raw 与 blind-key 不得交给评审者。默认输出到操作系统临时目录；不要把运行结果或含真实课堂数据的样本提交到仓库。

## 7. 质量晋级门槛

本工具不会自行宣布 Candidate 胜出。生产晋级前至少要有：
1. 目标媒体和任务均有真实样本；构造样本与真实样本分开报告。
2. 同一证据上的配对运行、重复次数、模型、Prompt 文件哈希和请求参数完整可追溯。
3. 至少两位独立评审者完成盲评，评分完整，分歧得到记录。
4. 按媒体类型、任务目标和输出语言分别呈现结果，不能用总体均值掩盖局部退化。
5. 事实编造、虚构来源、用户指定语言错误、证据归属错误、误删用户内容等严重失败作为硬门槛。
6. 需要引入 critic/researcher 等额外角色时，另做消融，证明质量收益大于延迟和成本。

真实样本与人工评分尚未收集前，只能称“盲评工具已具备”，不能称“Prompt 已被验证更好”。
