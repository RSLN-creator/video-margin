'use strict';

// The catalogue is guidance, not a schema. The model may ignore, combine, or adapt
// examples whenever another presentation better serves the evidence and user goal.
const PATTERNS = Object.freeze([
  {
    id: 'narrative',
    label: '连贯解释',
    use: '概念、原理、背景关系，适合用少量自然段讲清因果与意义。',
    sample: '先说明对象和核心关系，再解释为什么成立；只在能帮助理解时补充条件或例外。',
  },
  {
    id: 'formula',
    label: '公式与推导',
    use: '公式、数学关系、参数计算或连续板书推导。',
    sample: '给出证据支持的公式；解释符号和适用条件；按真实推理顺序保留关键变形，并说明结果含义。',
  },
  {
    id: 'worked-example',
    label: '完整例题',
    use: '存在可复现的题目、已知量、目标、图示或求解过程。',
    sample: '题干与必要图示 → 已知/求解目标 → 方法选择理由 → 关键计算步骤 → 结果与适用边界。缺失步骤不得编造。',
  },
  {
    id: 'comparison',
    label: '对比表',
    use: '多个对象在同一组维度上比较，或容易混淆的概念需要并列区分。',
    sample: '| 比较维度 | 对象 A | 对象 B |\n|---|---|---|\n| 核心差异 | 依据证据填写 | 依据证据填写 |',
  },
  {
    id: 'process',
    label: '流程/因果图',
    use: '步骤顺序、系统结构、因果链、依赖或状态变化能从材料中明确还原。',
    sample: 'A[输入/条件] --> B[处理/变化] --> C[结果]（Mermaid 示例；仅在关系明确且图比文字更清楚时使用。）',
  },
  {
    id: 'timeline',
    label: '语义时间轴',
    use: '有意义的事件、知识阶段、实验步骤或观点随时间推进。',
    sample: '- [00:12–00:38](来源时间链接)：引入问题\n- [00:39–01:15](来源时间链接)：完成关键推导',
  },
  {
    id: 'visual',
    label: '图示/图文解释',
    use: '理解依赖电路图、坐标图、结构图、板书、截图或表格。',
    sample: '图示紧邻对应解释；保留原图来源与时间链接。只引用已提供的资产，不要臆造路径或用生成图冒充原图。',
  },
  {
    id: 'podcast',
    label: '访谈/播客观点',
    use: '多人讨论、访谈、会议或辩论。',
    sample: '议题 → 发言者观点及理由 → 分歧/证据 → 可确认结论；观点归属清楚，不把个人意见改成事实。',
  },
  {
    id: 'music',
    label: '音乐/演出观察',
    use: '歌曲、翻唱、现场演奏与音乐视频。',
    sample: '作品/版本（仅在可确认时）→ 段落变化 → 演唱/演奏/编曲观察 → 有意义的字幕或舞台变化；避免逐帧外观流水账。',
  },
  {
    id: 'review',
    label: '产品/实验评测',
    use: '产品评测、实验记录、横向测试或性能对照。',
    sample: '对象 → 测试条件 → 观察结果 → 对照 → 结论与适用范围；区分口述、画面证据和外部核验。',
  },
]);

function buildOutputPatternReference() {
  const lines = [
    '## 输出呈现方式参考（示例是可选写法，不是固定模板）',
    '先判断用户目标、媒体类型、证据结构和读者需要，再选择最清楚的表达方式。可只用自然段，也可组合标题、列表、表格、公式、Mermaid、时间轴和原始图示；不必逐项覆盖，也不要为了展示形式而硬加内容。',
    '下面每项只给简短示意；仓库 docs/prompt-references/ 有完整范例。示意内容不是本段事实，不得照抄其中的具体事实。',
  ];
  for (const item of PATTERNS) {
    lines.push(`- **${item.label}**（${item.id}）：${item.use} 示例：${item.sample}`);
  }
  lines.push('选择规则：只保留能提高准确性、理解效率或回看效率的结构；若两种形式都能表达，优先更简洁的；所有结构都必须受当前证据和用户目标约束。');
  lines.push('不要固定标题数量、卡片数量、表格列数、颜色、章节间隔、每段字数或截图数量。不要凭空创建事实、来源链接、图像资产路径和时间戳。');
  return lines.join('\\n');
}

module.exports = { PATTERNS, buildOutputPatternReference };
