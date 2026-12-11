'use strict';

// The catalogue is a selectable library of presentation patterns, not a fixed schema.
// A deterministic first pass suggests a small subset from visible evidence; the model
// makes the final choice using the full content and user intent.
const PATTERNS = Object.freeze([
  { id: 'knowledge-positioning', label: '知识定位', use: '把当前单元放回课程、章节和相邻概念的层级中；只用证据或已有目录支持的路径。', sample: '用一句短定位说明“正在学什么、它解决什么问题”，然后直接进入解释。' },
  { id: 'narrative', label: '连贯解释', use: '概念、原理、背景关系，适合用少量自然段讲清因果与意义。', sample: '先说明对象和核心关系，再解释为什么成立；只在能帮助理解时补充条件或例外。' },
  { id: 'formula', label: '公式与推导', use: '公式、数学关系、参数计算或连续板书推导。', sample: '给出证据支持的公式；解释符号和适用条件；按真实推理顺序保留关键变形，并说明结果含义。' },
  { id: 'worked-example', label: '完整例题', use: '存在可复现的题目、已知量、目标、图示或求解过程。', sample: '题干与必要图示 → 已知/求解目标 → 方法选择理由 → 关键计算步骤 → 结果与适用边界。缺失步骤不得编造。' },
  { id: 'comparison', label: '对比表', use: '多个对象在同一组维度上比较，或容易混淆的概念需要并列区分。', sample: '| 比较维度 | 对象 A | 对象 B |\n|---|---|---|\n| 核心差异 | 依据证据填写 | 依据证据填写 |' },
  { id: 'process', label: '流程/因果图', use: '步骤顺序、系统结构、因果链、依赖或状态变化能从材料中明确还原。', sample: 'A[输入/条件] --> B[处理/变化] --> C[结果]（Mermaid 示例；仅在关系明确且图比文字更清楚时使用。）' },
  { id: 'timeline', label: '语义时间轴', use: '有意义的事件、知识阶段、实验步骤或观点随时间推进。', sample: '- [00:12–00:38](来源时间链接)：引入问题\n- [00:39–01:15](来源时间链接)：完成关键推导' },
  { id: 'visual-near-text', label: '图文就近', use: '电路、坐标图、结构图、板书或截图是理解当前知识点所必需的。', sample: '先定位知识点并解释关系，原图紧接对应段落；图片路径与时间由程序提供。' },
  { id: 'visual-side-by-side', label: '左右对比', use: '两张图表达可直接比较的结构、状态或前后差异。', sample: '两张图同组并列，各配简短对象名；正文只解释对比结论，不复述图内标注。' },
  { id: 'visual-grid', label: '多图组合', use: '三至四张图属于同一知识单元且各自补充不同信息。', sample: '按同一主题组成紧凑图组；每张图只承担一个不同信息角色，不重复放全页和局部。' },
  { id: 'visual-sequence', label: '上下顺序图', use: '连续板书、推导阶段、实验步骤或结构变化必须保留先后关系。', sample: '按真实时间从上到下排列；每一步只标必要变化，不把相邻帧当作独立知识点。' },
  { id: 'priority-tags', label: '重点标签', use: '证据明确标出重点、考点、易错点或学习状态，需要快速扫读。', sample: '少量使用 #重点、#易错、#必考 等短标签；没有证据或实际用途时不加标签。' },
  { id: 'podcast', label: '访谈/播客观点', use: '多人讨论、访谈、会议或辩论。', sample: '议题 → 发言者观点及理由 → 分歧/证据 → 可确认结论；观点归属清楚，不把个人意见改成事实。' },
  { id: 'music', label: '音乐/演出观察', use: '歌曲、翻唱、现场演奏与音乐视频。', sample: '作品/版本（仅在可确认时）→ 段落变化 → 演唱/演奏/编曲观察 → 有意义的字幕或舞台变化；避免逐帧外观流水账。' },
  { id: 'review', label: '产品/实验评测', use: '产品评测、实验记录、横向测试或性能对照。', sample: '对象 → 测试条件 → 观察结果 → 对照 → 结论与适用范围；区分口述、画面证据和外部核验。' },
]);

const COURSE_HINTS = /课程|章节|知识点|定理|公式|电路|模电|数电|数学|物理|化学|编程|算法|实验|推导|KCL|KVL/i;
const FORMULA_HINTS = /\$\$|\$[^\n$]+\$|KCL|KVL|公式|方程|推导|定律|定理|电压|电流|积分|求导|\\frac|\\sum/i;
const EXAMPLE_HINTS = /例题|习题|题目|求解|已知条件|求出|计算|代入|证明|解得|练习/i;
const COMPARISON_HINTS = /对比|比较|区别|异同|相同点|不同点|相比|优劣|优势|劣势|并列/i;
const PROCESS_HINTS = /步骤|首先|接着|随后|然后|最后|流程|因果|变化|状态|依赖|推导过程|操作顺序/i;
const PRIORITY_HINTS = /重点|必考|高频|易错|核心考点|必须掌握|五星|四星|三星|二星|一星|★/i;
const MEDIA_FRAME = /^\s*\[[^\]]+\]\s*画面（/gm;

function countFrames(sequence) {
  MEDIA_FRAME.lastIndex = 0;
  return (String(sequence || '').match(MEDIA_FRAME) || []).length;
}

function selectOutputPatterns({ title = '', sequence = '', contextView = '', courseNoteContext = '', historicalEvidence = '' } = {}) {
  const direct = [title, sequence].filter(Boolean).join('\n');
  const context = [contextView, courseNoteContext, historicalEvidence].filter(Boolean).join('\n');
  const patterns = ['narrative'];
  const frames = countFrames(sequence);

  if (COURSE_HINTS.test(direct) || /随堂笔记|课程目录|章节/.test(context)) patterns.unshift('knowledge-positioning');
  if (FORMULA_HINTS.test(direct)) patterns.push('formula');
  if (EXAMPLE_HINTS.test(direct)) patterns.push('worked-example');
  if (COMPARISON_HINTS.test(direct)) patterns.push('comparison');
  if (PROCESS_HINTS.test(direct)) patterns.push('process');
  if (/访谈|播客|圆桌|采访/.test(direct)) patterns.push('podcast');
  if (/音乐|歌曲|翻唱|演奏|演唱|舞台/.test(direct)) patterns.push('music');
  if (/评测|测评|对比测试|跑分|基准测试/.test(direct)) patterns.push('review');

  if (frames > 0) patterns.push('visual-near-text');
  if (frames >= 2 && COMPARISON_HINTS.test(direct)) patterns.push('visual-side-by-side');
  else if (frames >= 2 && PROCESS_HINTS.test(direct)) patterns.push('visual-sequence');
  else if (frames >= 3) patterns.push('visual-grid');
  if (PRIORITY_HINTS.test(direct)) patterns.push('priority-tags');

  return [...new Set(patterns)];
}

function buildOutputPatternReference(input = {}) {
  const selected = selectOutputPatterns(input);
  const byId = new Map(PATTERNS.map((item) => [item.id, item]));
  const lines = [
    '## 可选模板库与本段推荐（用于选择，不是固定表单）',
    '先理解本段新增知识，再从模板库筛选最合适的少数结构。下面的“推荐”只是证据线索给出的候选，最终由内容、读者目标和已有笔记决定；可以组合，也可以全部不用。',
    '本段初筛推荐：' + selected.map((id) => byId.get(id)?.label || id).join('、') + '。',
  ];
  for (const id of selected) {
    const item = byId.get(id);
    if (item) lines.push('- **' + item.label + '**（' + item.id + '）：' + item.use + ' 示例：' + item.sample);
  }
  lines.push('视觉布局可选：单图放在它所解释的知识段落旁；两张可比较图优先左右并列；三至四张同主题且互补的图可组成紧凑图组；连续推导/画面变化按时间上下排列。不要把同一张图的上半部分、全页和近重复帧一起堆叠。');
  lines.push('图文就近规则：图片必须紧邻对应知识点；图片本身的文字、箭头和标注不再被长图注复述。visualRequests.alt 是简短替代描述，不是让读者再读一遍图片的正文。relatedTopic 应与正文中的知识单元表述一致，帮助程序把图放到正确位置。');
  lines.push('标签规则：只有明确重要性或确有快速扫描价值时才用短标签，例如 #重点、#易错、#必考；优先级标签只能由课程明确强调或可核实的大纲标记支持。用少量标签，不要给每段、每个标题和每张图都贴标签。Obsidian 可用原生 callout 呈现重要提示；颜色只是语义提示，不是装饰。');
  lines.push('优先用清晰层级、短段落、相邻图文和必要公式；对比才用表格，连续推导保留步骤，流程图只在关系清楚时使用。模板应让读者更快理解，而不是让正文变成字段化报告。');
  lines.push('不要固定标题数量、段落长度、表格列数、卡片数量、颜色、章节间隔、标签数量或截图数量。不要凭空创建事实、来源链接、图像资产路径和时间戳。');
  return lines.join('\n');
}

module.exports = { PATTERNS, selectOutputPatterns, buildOutputPatternReference };
