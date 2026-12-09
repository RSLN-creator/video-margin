# 成对盲评：真实模型提示词对照协议

本工具对应 Issue #110 的 Phase B。它建立的是可复现的候选对照和人工评审入口，不是已经完成的质量验证，也不等同于多人实时讨论。

## 1. 当前基准与可证明范围

- ai/golden-set.js 当前 24 条样本均为 constructed，不是用户真实课程逐句字幕。
- 现有 runner 把帧作为时间标记，不发送图片像素。任何带 frames 的运行都不能证明视觉理解能力。
- 本工具只运行当前 follow-note 生产提示词模块。因此它当前适合比较学习笔记的提示词版本和语言契约，不代表已经验证音乐检索、产品参数研究、B 站嵌入或自主 Agent 工作流。
- 默认对照是冻结的 3.5.1 baseline 与当前 3.6.0 candidate。后续每个候选都应有递增的 PROMPT_VERSION，baseline 文件需保留，禁止事后改写历史版本。
- 构造样本、真实课堂字幕、真实媒体和从真实笔记改编的样本必须按 provenance 分开报告。

## 2. 准备样本

可以将自有样本保存为私有 JSON，结构为数组或带 samples 字段的对象：

    {
      "samples": [
        {
          "key": "real-english-lecture-001",
          "provenance": "real-course",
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
          "speechGap": ""
        }
      ]
    }

字段要求：

- provenance 必须是 real-course、real-media、real-note 或 constructed。
- 只有确实来自视频原始字幕/ASR 并经过抽查的样本才标 real-course。模型概括、人工补写或从笔记改编的字幕不能标成真实课堂原文。
- sourceLanguage 与 transcriptLanguage 分开填写；翻译字幕不代表视频原声语言。
- outputLanguage 可填 zh-CN、en 或 source。
- taskInstruction 是用户本次明确要求；对照两版时会逐字放入同一份请求，避免只给候选额外信息。
- 同一个 key 必须唯一。相同样本在 baseline 与 candidate 之间保持一致。
- 本 runner 是文本/字幕通路。即使提供 frames，也不会读取图片像素或把图片发给模型。\n- 未提供 `--samples` 时只跑前 2 条构造样本；提供自己的 `--samples` 文件时默认运行整份文件，除非明确设置 `--limit`。

## 3. 执行成对实验

先配置本地 DeepSeek API Key，再显式运行：

    npm run eval:paired -- --samples /private/eval/video-samples.json --runs 2 --reviewers reviewer_one,reviewer_two --out-dir /private/eval/run-001 --confirm-deepseek-send

不提供 --samples 时默认只使用前 2 条构造样本，避免无参数运行产生大量 API 费用；提供 --samples 时默认跑完整份自有数据集，可用 --limit 显式抽样，--limit 0 表示不截断：

    npm run eval:paired -- --limit 2 --runs 1 --out-dir /private/eval/smoke-run --confirm-deepseek-send

实验控制：

- baseline/candidate 使用同一模型请求参数：模型名、max_tokens、temperature、thinking 设置。
- 每一组重复实验中，baseline/candidate 调用顺序随机化；请求顺序会写入 raw report。
- 同一组记录样本证据哈希、两版请求哈希、提示词版本、模型实际回报名、token usage、延迟、失败与机器筛查结果。
- --runs 允许重复运行，以观察生成波动；建议真实基准至少跑 2–3 次，但需考虑 API 成本。
- 任一侧请求失败仍会保存配对及失败原因，并以非零状态退出；不能静默丢掉失败样本。

## 4. 独立盲评

程序输出：

- paired-evaluation.reviewer-1.json / reviewer-2.json：内容相同但 A/B 顺序分别随机化的匿名评审包。
- paired-evaluation.blind-key.json：私有版本映射，全部盲评完成前不得分享。
- paired-evaluation.raw.json：原始模型输出、prompt version 和实验元数据，禁止发给评审者。

将每份 reviewer JSON 分别交给不同评审者。评审者应先独立完成，不提前讨论或看版本映射。每个维度分别对 A 与 B 打 1–5 分，再选择 A、B、tie 或 insufficient-evidence。评分维度包括事实准确性、证据可追溯、任务完成、语言、覆盖、教学/决策价值、结构、冗余、不确定性处理和研究质量。

researchQuality 不适用时填 null。严重错误应以对象记录，例如包含 side=A、type=unsupported-claim 和 description=缺少证据，不能只写笼统印象。

## 5. 解盲与汇总

每次运行都会在 --out-dir 下自动创建一个独立的、仅本次评测使用的私有子目录；命令行会打印其完整路径。下面的路径应替换为该目录：\n\n所有评审者都保存完整提交后，由协调者运行：

    npm run eval:unblind -- --key /private/eval/run-001/video-margin-paired-eval-<run-id>/paired-evaluation.blind-key.json --reviews /private/eval/run-001/video-margin-paired-eval-<run-id>/paired-evaluation.reviewer-1.json,/private/eval/run-001/video-margin-paired-eval-<run-id>/paired-evaluation.reviewer-2.json --out /private/eval/run-001/video-margin-paired-eval-<run-id>/human-review-summary.json

工具会校验评分完整性，并报告 baseline/candidate 各维度均值、每个评分维度的精确一致率/平均绝对分差、偏好次数、偏好选择的一致率、严重错误和逐样本评审记录。当前偏好一致率是原始一致率，不是 Cohen's kappa；分数一致率与分差也只是描述性统计，不能代表专家资格或事实正确性。样本少时不作显著性结论。

解盲的完整性判据是"每位评审者的提交集合 == blind-key 中该评审者的全部映射"，不是"评审者之间集合相同"。两位评审共同漏掉同一对样本时，后者会放行并产出少一行样本、外观却完整的报告；前者直接失败并列出缺少/多出的配对。blind-key 自身也做唯一性检查：同一评审者下重复的 pairId，或两个 pairId 指向同一行 `sampleKey::runIndex`，都在解盲前报错。解盲失败是正确结果，不要通过删样本或放宽校验绕过。

评审分歧必须保留；重要事实争议要回到证据和来源仲裁，不能用多数投票取代事实核验。自动机器筛查与人工评分要分开报告。

## 6. 数据与安全

真实字幕、视频标题、上下文和生成正文会发送给 DeepSeek；原始结果及盲评包会写入本机。只上传你有权发送给该服务、并允许评审者查看的材料。不要把私人课堂、身份信息、商业机密或受版权限制的整段材料放入样本，除非你有相应授权。默认输出到临时目录；指定 --out-dir 时，该路径被当作父目录，工具会在其中创建一个独立的 0700 权限子目录（支持 POSIX 权限的平台）。每个输出文件按 0600 权限创建，避免覆盖此前评测。

## 7. 质量晋级门槛

本工具不会自行宣布 candidate 胜出。生产晋级前至少要有：

1. 真实任务样本覆盖目标场景；constructed 与 real-media 结果分开呈现。
2. 同一输入上的配对运行、重复次数、模型和请求参数完整可追溯。
3. 至少两位独立评审者完成盲评，评分完整，分歧得到记录。
4. 按任务/媒体/语言分别呈现结果；不能以总体平均数掩盖某类任务回退。
5. 事实造假、虚构来源、用户指定语言错误、证据归属错误、误删用户内容等严重失败作为硬门槛。
6. 对新增 critic/researcher 等角色做消融，证明收益大于额外延迟与成本。

在真实样本和人工评审尚未收集前，只能称“工具已具备”，不能称“提示词已被验证更好”。
