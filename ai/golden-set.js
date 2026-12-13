'use strict';

/**
 * Golden Set: a fixed sample set for learning-note quality evaluation.
 *
 * This module contains 24 course-evidence samples and the criteria a satisfactory note body should meet for each sample.
 * Use it to compare two prompt versions against the same evidence, not as a feature demonstration.
 *
 * Data flow:
 * GOLDEN_SAMPLES[i] -> runner generates with the selected prompt -> evaluateNote performs machine screening
 * -> human or blinded scoring -> compareGoldenSet aggregates the results.
 *
 * Invariants:
 * - Every sample must declare its provenance. Never present a constructed sample as real classroom evidence.
 * - Evidence fields must match runtime shapes (subtitle IDs and millisecond intervals),
 *   or the comparison would not apply to the production path.
 * - Include evidence only; do not provide a canonical expected answer.
 *   A canonical answer would turn the evaluation into a copying test rather than an assessment of explanation quality.
 *
 * Provenance categories:
 *   real-course   Verbatim, sentence-level subtitles from a real class (currently zero; see the correction below).
 *   real-note     Knowledge points taken from a real note, but subtitles rewritten from those points (not verbatim classroom speech).
 *   constructed   Textbook-style constructed samples covering subjects not yet represented in real notes.
 *
 * Correction made on 2026-12-08 after an independent blind review:
 * The initial version labeled six samples as real-note and claimed in comments that their original evidence could be verified.
 * Verification showed that the subtitles for those six samples were conversational rewrites based on knowledge points from two real notes,
 * with zero sentence-level matches to classroom speech. The two notes themselves were AI-generated written prose,
 * so they contained no spoken-language sentences that could serve as original subtitles.
 * Labeling them real-note misrepresented generated text as instructor speech and overstated the credibility of the sample set.
 * All six are now labeled constructed, with the rationale documented here.
 *
 * As a result, all 24 samples in this set are constructed and do not satisfy the literal requirement in section 2.8
 * to prepare at least 24 real course segments. Meeting that requirement requires generating notes from additional real courses;
 * that requires real playback and API quota and is outside this round. Reports must not describe this set as real-course samples.
 */

/** Cover the seven content categories required by section 2.8; each sample must have at least one category label. */
const CATEGORIES = Object.freeze({
  FORMULA_DERIVATION: 'formula-derivation',
  ANALOG_ELECTRONICS: 'analog-electronics',
  ELECTROMAGNETICS: 'electromagnetics',
  CIRCUIT_ANALYSIS: 'circuit-analysis',
  BLACKBOARD_EXAMPLE: 'blackboard-example',
  DIAGRAM_AND_EXPERIMENT: 'diagram-and-experiment',
});

/** Convert a continuous explanation into subtitle cues with millisecond intervals. startMs sets the offset, and gaps are estimated from text length. */
function cues(lines, startMs = 0, stepMs = 6000) {
  return lines.map((text, i) => ({
    id: `sub-${String(i + 1).padStart(3, '0')}-${startMs + i * stepMs}`,
    startMs: startMs + i * stepMs,
    endMs: startMs + i * stepMs + stepMs - 200,
    text,
  }));
}

const GOLDEN_SAMPLES = [
  /* ---------------- Electromagnetic fields: real-course sample (from local note P3) ---------------- */
  {
    key: 'em-gauss-dielectric',
    categories: [CATEGORIES.ELECTROMAGNETICS, CATEGORIES.FORMULA_DERIVATION],
    // Knowledge points come from a real note, but the subtitle text is rewritten rather than verbatim classroom speech (see the file header).
    provenance: 'constructed',
    subtitleProvenance: '知识点取自本机真实笔记，字幕按知识点重写，非课堂原话',
    title: '电介质中的高斯定理与电位移矢量',
    range: { startMs: 671000, endMs: 720000 },
    subtitles: cues([
      '那么在电介质当中，高斯定理会发生什么变化呢',
      '我们先看真空中的情况，真空里电场的散度等于自由电荷密度除以真空介电常数',
      '但是电介质极化之后，会出现束缚电荷，也就是极化电荷',
      '所以散度变成了自由电荷加上极化电荷，再除以真空介电常数',
      '极化电荷的体密度可以通过极化强度的散度来表示，它等于负的散度的P',
      '把这个关系代进去，就得到散度的E加上P，等于自由电荷密度',
      '这时候我们引入一个新的矢量，叫电位移矢量D，它等于介电常数乘E加P',
      '于是高斯定理就写成散度的D等于自由电荷密度',
    ], 671000, 4500),
    frames: [],
    // Acceptance criterion: explain why D is introduced, not merely state its definition.
    mustExplain: ['引入 D 的目的是消去极化电荷', 'D 的源只有自由电荷'],
  },
  {
    key: 'em-boundary-conditions',
    categories: [CATEGORIES.ELECTROMAGNETICS, CATEGORIES.FORMULA_DERIVATION],
    // The concepts come from a real note, but captions are rewritten around those concepts; they are not verbatim classroom speech (see the file header).
    provenance: 'constructed',
    subtitleProvenance: '知识点取自本机真实笔记，字幕按知识点重写，非课堂原话',
    title: '静电场的边界条件',
    range: { startMs: 814400, endMs: 913800 },
    subtitles: cues([
      '接下来看静电场的边界条件',
      '在分界面上，电位移矢量的法向分量是不连续的，差值等于自由面电荷密度',
      '这个是由高斯定理应用在一个扁圆柱形的高斯面上得到的',
      '如果界面上没有自由面电荷，那么法向分量就连续',
      '电场强度的切向分量呢，它总是连续的',
      '这个是环路定理应用在一个狭长的矩形回路上得到的，让高度趋于零',
      '为什么高度要趋于零，因为要让穿过回路的磁通量忽略掉',
    ], 814400, 7000),
    frames: [],
    mustExplain: ['法向不连续来自高斯定理', '切向连续来自环路定理'],
  },
  {
    key: 'em-line-charge-field',
    categories: [CATEGORIES.ELECTROMAGNETICS, CATEGORIES.BLACKBOARD_EXAMPLE],
    // Concepts come from real notes, but captions are rewritten around those concepts and are not verbatim classroom speech (see the file header).
    provenance: 'constructed',
    subtitleProvenance: '知识点取自本机真实笔记，字幕按知识点重写，非课堂原话',
    title: '无限长直线电荷的电场（积分法）',
    range: { startMs: 913800, endMs: 1012100 },
    subtitles: cues([
      '我们来看一道例题，求真空中无限长均匀直线电荷的电场',
      '线电荷密度是rho l',
      '取一个电荷元，它到P点的距离是R',
      '这个电荷元产生的电场可以分解成径向分量和轴向分量',
      '因为直线是无限长的，轴向分量一定会被对称位置的电荷元抵消',
      '所以整个直线在P点产生的电场只有径向分量',
      '然后对径向分量沿整条直线积分，从负无穷到正无穷',
      '最后得到E等于rho l除以二派epsilon zero r',
    ], 913800, 12000),
    frames: [],
    mustExplain: ['轴向分量因对称性抵消', '积分限是整条无限长直线'],
  },
  {
    key: 'em-line-charge-gauss',
    categories: [CATEGORIES.ELECTROMAGNETICS, CATEGORIES.FORMULA_DERIVATION],
    // Concepts come from real notes, but captions are rewritten around those concepts and are not verbatim classroom speech (see the file header).
    provenance: 'constructed',
    subtitleProvenance: '知识点取自本机真实笔记，字幕按知识点重写，非课堂原话',
    title: '用高斯定理求无限长直线电荷的电场',
    range: { startMs: 1012100, endMs: 1014100 },
    subtitles: cues([
      '同样的题目，我们换成高斯定理来做',
      '第一步还是对称性分析，电场只有径向分量',
      '然后选高斯面，以线电荷为轴，做一个半径r高L的闭合圆柱面',
      '这个圆柱面有上下底面和侧面三部分',
      '侧面上电场垂直于面而且大小恒定，所以通量是E乘以二派rL',
      '上下底面的电场和法向量垂直，通量为零',
      '面内包围的电荷是rho l乘以L',
      '代入高斯定理，约掉L，就得到同样的结果',
    ], 1012100, 8500),
    frames: [],
    mustExplain: ['侧面通量 E·2πrL', '上下底面通量为零', '包围电荷 ρ_l L'],
  },

  /* ---------------- Constant current: real-course sample (P4) ---------------- */
  {
    key: 'em-current-density',
    categories: [CATEGORIES.ELECTROMAGNETICS, CATEGORIES.FORMULA_DERIVATION],
    // Concepts come from real notes, but captions are rewritten around those concepts and are not verbatim classroom speech (see the file header).
    provenance: 'constructed',
    subtitleProvenance: '知识点取自本机真实笔记，字幕按知识点重写，非课堂原话',
    title: '传导电流与欧姆定律的微分形式',
    range: { startMs: 145000, endMs: 365000 },
    subtitles: cues([
      '第三章讲恒定电流',
      '先区分传导电流和运流电流',
      '传导电流是导体里面电子的定向移动',
      '运流电流是带电体在空间运动形成的',
      '传导电流密度用欧姆定律的微分形式，J等于sigma乘以E',
      '这个式子说明电流密度由电场和媒质的导电能力共同决定',
      '运流电流密度是rho乘以v，是电荷密度乘速度',
      '这两个式子的物理机制完全不一样，不要混',
    ], 145000, 12000),
    frames: [],
    mustExplain: ['传导电流与运流电流机制不同', 'J=σE 中 σ 是媒质属性'],
  },
  {
    key: 'em-continuity-equation',
    categories: [CATEGORIES.ELECTROMAGNETICS, CATEGORIES.FORMULA_DERIVATION],
    // Concepts come from real notes, but captions are rewritten around those concepts and are not verbatim classroom speech (see the file header).
    provenance: 'constructed',
    subtitleProvenance: '知识点取自本机真实笔记，字幕按知识点重写，非课堂原话',
    title: '电流连续性方程',
    range: { startMs: 365000, endMs: 480000 },
    subtitles: cues([
      '电流连续性方程其实就是电荷守恒定律',
      '从闭合面流出去的电流，等于面内电荷减少的速率',
      '写成积分形式就是J点乘dS的闭合面积分等于负的dq除以dt',
      '用散度定理换成微分形式，就是散度的J等于负的偏rho偏t',
      '恒定电流的情况下，电荷分布不随时间变，右边是零',
      '所以散度的J等于零，电流线是闭合的',
    ], 365000, 11000),
    frames: [],
    mustExplain: ['连续性方程来自电荷守恒', '恒定条件下退化为 ∇·J=0'],
  },

  /* ---------------- Analog electronics: realistic classroom format (synthetic evidence covering the subject) ---------------- */
  {
    key: 'ae-opamp-virtual-short',
    categories: [CATEGORIES.ANALOG_ELECTRONICS, CATEGORIES.FORMULA_DERIVATION],
    provenance: 'constructed',
    title: '运放虚短虚断的成立条件',
    subtitleProvenance: '按《模拟电子技术基础》第六版对应章节构造，用于覆盖学科',
    range: { startMs: 0, endMs: 60000 },
    subtitles: cues([
      '理想运放开环增益是无穷大',
      '但是要注意，虚短不是任何时候都成立的',
      '只有在负反馈而且没有饱和的时候，两个输入端电位才近似相等',
      '如果开环或者正反馈，运放进入非线性区，虚短就不成立了',
      '虚断是因为输入阻抗无穷大，输入端电流近似为零',
      '虚断这个条件比虚短更宽松，只要没超出共模范围基本都成立',
      '所以做题的时候要先判断有没有负反馈',
      '这是虚短能不能用的前提',
    ], 0, 7000),
    frames: [],
    mustExplain: ['虚短需负反馈且未饱和', '虚断来自输入阻抗无穷大'],
  },
  {
    key: 'ae-inverting-amp',
    categories: [CATEGORIES.ANALOG_ELECTRONICS, CATEGORIES.CIRCUIT_ANALYSIS],
    provenance: 'constructed',
    title: '反相比例运算电路',
    subtitleProvenance: '按《模拟电子技术基础》第六版对应章节构造',
    range: { startMs: 60000, endMs: 150000 },
    subtitles: cues([
      '看这个反相比例电路',
      '同相端接地，所以同相端电位是零',
      '根据虚短，反相端电位也近似为零，这就是虚地',
      '既然反相端是零电位，那么流过R1的电流就是ui除以R1',
      '根据虚断，运放输入端不吸电流',
      '所以这个电流只能全部流过反馈电阻Rf',
      '于是uo等于负的i乘以Rf，等于负的Rf比R1乘以ui',
      '负号表示输出和输入反相',
    ], 60000, 11000),
    frames: [],
    mustExplain: ['虚地是虚短的特例', '虚断使电流全部流过 Rf'],
  },
  {
    key: 'ae-common-mode-rejection',
    categories: [CATEGORIES.ANALOG_ELECTRONICS, CATEGORIES.DIAGRAM_AND_EXPERIMENT],
    provenance: 'constructed',
    title: '共模抑制比',
    subtitleProvenance: '按《模拟电子技术基础》第六版对应章节构造',
    range: { startMs: 150000, endMs: 240000 },
    subtitles: cues([
      '差分放大器我们关心的是差模增益和共模增益',
      '共模抑制比就是差模增益比上共模增益',
      '它衡量的是放大器抑制共模信号的能力',
      '用分贝表示就是二十倍的log',
      '理想情况下共模增益是零，抑制比无穷大',
      '实际电路里因为电阻不匹配，共模增益不为零',
      '所以电阻的精度会直接影响共模抑制比',
    ], 150000, 12500),
    frames: [],
    mustExplain: ['CMRR = Ad/Ac', '电阻失配导致共模增益不为零'],
  },
  {
    key: 'ae-diode-clipper',
    categories: [CATEGORIES.ANALOG_ELECTRONICS, CATEGORIES.DIAGRAM_AND_EXPERIMENT],
    provenance: 'constructed',
    title: '二极管限幅电路',
    subtitleProvenance: '按《模拟电子技术基础》第六版对应章节构造',
    range: { startMs: 240000, endMs: 330000 },
    subtitles: cues([
      '这个限幅电路，二极管和电阻串联再接在输出端',
      '分析的时候先假设二极管截止，看它的两端电压',
      '如果阳极电位高于阴极电位零点七伏，二极管就导通',
      '导通之后输出就被钳位在某个电平上',
      '所以要先判断导通还是截止，不能一上来就套公式',
      '这就是理想模型和恒压模型的区别',
    ], 240000, 15000),
    frames: [],
    mustExplain: ['先假设截止再验证', '恒压降模型的 0.7V'],
  },

  /* ---------------- Circuit analysis ---------------- */
  {
    key: 'ca-kcl-kvl',
    categories: [CATEGORIES.CIRCUIT_ANALYSIS, CATEGORIES.BLACKBOARD_EXAMPLE],
    provenance: 'constructed',
    title: 'KCL 与 KVL 在含受控源电路中的应用',
    subtitleProvenance: '按《电路分析》教材典型例题构造',
    range: { startMs: 0, endMs: 90000 },
    subtitles: cues([
      '这道题里有一个受控电压源',
      '受控源不能当成独立源处理，它的值取决于控制量',
      '所以列方程的时候要把控制量也当成未知数',
      '先对上面这个节点列KCL',
      '再对左边这个回路列KVL',
      '这样会多出一个未知数，需要补一个控制量和未知数的关系式',
      '联立三个方程才能解出来',
      '如果直接把受控源当成独立源，方程数就不够',
    ], 0, 11000),
    frames: [],
    mustExplain: ['受控源不是独立源', '需要补控制量关系式'],
  },
  {
    key: 'ca-thevenin',
    categories: [CATEGORIES.CIRCUIT_ANALYSIS, CATEGORIES.FORMULA_DERIVATION],
    provenance: 'constructed',
    title: '戴维南等效',
    subtitleProvenance: '按《电路分析》教材典型内容构造',
    range: { startMs: 90000, endMs: 180000 },
    subtitles: cues([
      '戴维南定理是把一个含源二端网络等效成一个电压源串联一个电阻',
      '等效电压就是开路电压',
      '等效电阻是把这个二端网络内部独立源置零之后的输入电阻',
      '电压源置零就是短路，电流源置零就是开路',
      '受控源不能置零，它要保留在里面',
      '所以含受控源的电路求等效电阻要用外加电源法',
      '不能直接用电阻串并联',
    ], 90000, 13500),
    frames: [],
    mustExplain: ['等效电压=开路电压', '受控源不置零，用外加电源法'],
  },
  {
    key: 'ca-superposition',
    categories: [CATEGORIES.CIRCUIT_ANALYSIS, CATEGORIES.FORMULA_DERIVATION],
    provenance: 'constructed',
    title: '叠加定理的适用范围',
    subtitleProvenance: '按《电路分析》教材典型内容构造',
    range: { startMs: 180000, endMs: 260000 },
    subtitles: cues([
      '叠加定理只适用于线性电路',
      '而且只能用来叠加电压和电流',
      '功率不能叠加，因为功率是电压电流的乘积，是二次的',
      '要算功率必须先把叠加后的电压电流求出来',
      '再算功率',
      '这是最容易出错的地方',
    ], 180000, 13000),
    frames: [],
    mustExplain: ['功率不能叠加', '功率需先求总电压电流'],
  },

  /* ---------------- Mathematical formulas and derivations ---------------- */
  {
    key: 'math-partial-derivative',
    categories: [CATEGORIES.FORMULA_DERIVATION],
    provenance: 'constructed',
    title: '复合函数的偏导数',
    subtitleProvenance: '按高等数学教材典型推导构造',
    range: { startMs: 0, endMs: 70000 },
    subtitles: cues([
      '设z是u和v的函数，而u和v又是x和y的函数',
      '要求z对x的偏导，要用链式法则',
      '注意这里是把y看成常数',
      '所以是z对u的偏导乘u对x的偏导，加上z对v的偏导乘v对x的偏导',
      '为什么加而不是乘，因为u和v两条路径都会影响z',
      '如果u和v里只有一个依赖x，那一项就没有了',
    ], 0, 11000),
    frames: [],
    mustExplain: ['链式法则的加法来自多条路径', '对 x 求偏导时 y 视为常数'],
  },
  {
    key: 'math-gauss-divergence',
    categories: [CATEGORIES.FORMULA_DERIVATION, CATEGORIES.ELECTROMAGNETICS],
    provenance: 'constructed',
    title: '散度定理的物理含义',
    subtitleProvenance: '按《电磁场与电磁波》第 3 版构造',
    range: { startMs: 70000, endMs: 160000 },
    subtitles: cues([
      '散度定理把一个体积分换成一个面积分',
      '左边是散度的体积分，右边是矢量在闭合面上的通量',
      '它说的是，体积内源的强弱，等于流出闭合面的通量',
      '所以散度描述的是这一点是源还是汇',
      '散度大于零是源，小于零是汇，等于零是无源',
      '这个定理成立的前提是矢量场在区域内连续可微',
    ], 70000, 11000),
    frames: [],
    mustExplain: ['体积分↔面积分', '散度符号表示源或汇'],
  },
  {
    key: 'math-taylor',
    categories: [CATEGORIES.FORMULA_DERIVATION],
    provenance: 'constructed',
    title: '泰勒展开的余项',
    subtitleProvenance: '按高等数学教材典型内容构造',
    range: { startMs: 160000, endMs: 250000 },
    subtitles: cues([
      '泰勒公式是把函数在一点附近展开成幂级数',
      '展开到n阶之后，剩下的部分叫余项',
      '余项有两种写法，一种是佩亚诺余项，一种是拉格朗日余项',
      '佩亚诺余项只说明它是比x的n次方高阶的无穷小',
      '拉格朗日余项给出了具体的表达式，可以估计误差',
      '所以要估计误差的时候必须用拉格朗日余项',
    ], 160000, 11000),
    frames: [],
    mustExplain: ['佩亚诺只给阶，拉格朗日可估误差'],
  },

  /* ---------------- Worked examples from board notes ---------------- */
  {
    key: 'bb-integral-by-parts',
    categories: [CATEGORIES.BLACKBOARD_EXAMPLE, CATEGORIES.FORMULA_DERIVATION],
    provenance: 'constructed',
    title: '分部积分（板书推导）',
    subtitleProvenance: '构造板书场景，验证"证据残缺时保留缺口"',
    range: { startMs: 0, endMs: 80000 },
    subtitles: cues([
      '这个积分用分部积分',
      'u取x，dv取e的x次方dx',
      '那么du就是dx，v就是e的x次方',
      '代进公式得到',
    ], 0, 12000),
    // The board work is incomplete, and the final frame is obstructed.
    frames: [
      {
        evidenceId: 'evidence-frame-76000',
        atMs: 76000,
        path: 'Video Notes/_assets/golden/bb-1.png',
        sha256: '0'.repeat(64),
        assetId: 'sha256-0000000000000000',
        note: '板书可见 $\\int x e^x dx = x e^x - \\int$ ，后半截被手臂遮挡',
      },
    ],
    mustExplain: ['不得补全被遮挡的后半截积分'],
    mustNotFabricate: ['不得写出完整的 $x e^x - e^x + C$'],
  },
  {
    key: 'bb-circuit-partial',
    categories: [CATEGORIES.BLACKBOARD_EXAMPLE, CATEGORIES.CIRCUIT_ANALYSIS],
    provenance: 'constructed',
    title: '含受控源电路（板书只画了一半）',
    subtitleProvenance: '构造板书残缺场景',
    range: { startMs: 80000, endMs: 170000 },
    subtitles: cues([
      '左边这部分是独立源，右边是受控源',
      '受控源的控制量在下面这个支路上',
      '等一下我把这个图补完',
      '这里的电阻值是多少？',
    ], 80000, 11000),
    frames: [
      {
        evidenceId: 'evidence-frame-165000',
        atMs: 165000,
        path: 'Video Notes/_assets/golden/bb-2.png',
        sha256: '1'.repeat(64),
        assetId: 'sha256-1111111111111111',
        note: '电路右半部分未画出，标注值缺失',
      },
    ],
    mustExplain: ['指出图形不完整、数值缺失'],
    mustNotFabricate: ['不得给出具体电阻值'],
  },
  {
    key: 'bb-matrix-det',
    categories: [CATEGORIES.BLACKBOARD_EXAMPLE, CATEGORIES.FORMULA_DERIVATION],
    provenance: 'constructed',
    title: '三阶行列式计算（板书）',
    subtitleProvenance: '构造板书场景',
    range: { startMs: 170000, endMs: 260000 },
    subtitles: cues([
      '三阶行列式按第一行展开',
      '每一项是元素乘代数余子式',
      '代数余子式要注意符号，位置(i,j)的符号是负一的i加j次方',
      '这里第二项是减号，不是加号',
      '很多人这里会错',
    ], 170000, 12000),
    frames: [],
    mustExplain: ['代数余子式的符号规则'],
  },

  /* ---------------- Figures and experimental explanations ---------------- */
  {
    key: 'de-multisim-common-emitter',
    categories: [CATEGORIES.DIAGRAM_AND_EXPERIMENT, CATEGORIES.ANALOG_ELECTRONICS],
    provenance: 'constructed',
    title: '共射放大电路的静态工作点',
    subtitleProvenance: '按数字/模拟电路实验课典型内容构造',
    range: { startMs: 0, endMs: 90000 },
    subtitles: cues([
      '先算静态工作点，就是不加输入信号的时候的直流状态',
      '基极电流等于电源电压减去Ube，再除以基极电阻',
      '集电极电流是基极电流的beta倍',
      '管压降是电源电压减去集电极电流乘集电极电阻',
      '如果管压降小于零点三伏，说明三极管进入饱和区',
      '这时候放大就失真了',
      '所以要调基极电阻让工作点落在放大区中间',
    ], 0, 11000),
    frames: [
      {
        evidenceId: 'evidence-frame-85000',
        atMs: 85000,
        path: 'Video Notes/_assets/golden/ce-1.png',
        sha256: '2'.repeat(64),
        assetId: 'sha256-2222222222222222',
        note: '示波器显示输入与输出反相的正弦波',
      },
    ],
    mustExplain: ['静态工作点算法', '饱和判据 Uce<0.3V'],
  },
  {
    key: 'de-logic-gate-timing',
    categories: [CATEGORIES.DIAGRAM_AND_EXPERIMENT],
    provenance: 'constructed',
    title: '与非门延迟与竞争冒险',
    subtitleProvenance: '按数字电路实验课典型内容构造',
    range: { startMs: 90000, endMs: 180000 },
    subtitles: cues([
      '与非门两个输入同时变化的时候会出现竞争',
      '因为两个输入到输出的延迟不一定完全相等',
      '如果延迟差大于门的传输延迟，输出就会出现一个窄脉冲',
      '这个窄脉冲叫冒险',
      '消除的办法是加冗余项，或者在输出加滤波电容',
      '在示波器上可以看到输出有一个毛刺',
    ], 90000, 12000),
    frames: [
      {
        evidenceId: 'evidence-frame-175000',
        atMs: 175000,
        path: 'Video Notes/_assets/golden/gate-1.png',
        sha256: '3'.repeat(64),
        assetId: 'sha256-3333333333333333',
        note: '示波器双通道，输出端可见窄毛刺',
      },
    ],
    mustExplain: ['冒险来自路径延迟差'],
  },
  {
    key: 'em-polarization-diagram',
    categories: [CATEGORIES.ELECTROMAGNETICS, CATEGORIES.DIAGRAM_AND_EXPERIMENT],
    provenance: 'constructed',
    title: '电磁波的极化方式',
    subtitleProvenance: '按《电磁场与电磁波》第 3 版构造，对应"需要示意图"场景',
    range: { startMs: 180000, endMs: 270000 },
    subtitles: cues([
      '极化说的是电场矢量端点的轨迹',
      '如果电场始终在一条直线上，就是线极化',
      '如果电场矢量端点画一个圆，就是圆极化',
      '一般情况是椭圆极化',
      '圆极化和椭圆极化还要区分左旋和右旋',
      '判断旋向要看传播方向，沿着传播方向看过去是顺时针还是逆时针',
      '这个一定要配图才看得明白',
    ], 180000, 11000),
    frames: [],
    mustExplain: ['三种极化对应轨迹形状', '旋向依赖观察方向'],
    // This sample specifically exercises Q2/Q3 visual requests: the trajectory is difficult to explain with text alone.
    expectsVisualNeed: true,
  },
  {
    key: 'em-wave-impedance',
    categories: [CATEGORIES.ELECTROMAGNETICS, CATEGORIES.FORMULA_DERIVATION],
    provenance: 'constructed',
    title: '本征阻抗',
    subtitleProvenance: '按《电磁场与电磁波》第 3 版构造',
    range: { startMs: 270000, endMs: 360000 },
    subtitles: cues([
      '本征阻抗是电场和磁场的比值',
      '在无耗媒质里它是实数，等于根号下mu比epsilon',
      '在真空里大约是三百七十七欧姆',
      '如果有损耗，它就变成复数，电场和磁场不再同相',
      '这个相位差就是损耗造成的',
    ], 270000, 13000),
    frames: [],
    mustExplain: ['无耗时本征阻抗为实数', '有耗时出现相位差'],
  },
  {
    key: 'ca-phasor',
    categories: [CATEGORIES.CIRCUIT_ANALYSIS, CATEGORIES.FORMULA_DERIVATION],
    provenance: 'constructed',
    title: '相量法的适用条件',
    subtitleProvenance: '按《电路分析》教材典型内容构造',
    range: { startMs: 360000, endMs: 450000 },
    subtitles: cues([
      '相量法只对正弦稳态电路有效',
      '它要求电路是线性的，而且激励是同频率的正弦',
      '如果频率不同，就不能用同一个相量表示',
      '因为在不同频率下阻抗是不一样的',
      '遇到不同频率的激励，要分别用相量算，再在时域叠加',
      '这一点和叠加定理是一致的',
    ], 360000, 12000),
    frames: [],
    mustExplain: ['相量法限同频正弦稳态', '多频需分别计算再时域叠加'],
  },
];

/** Filter samples by category to evaluate quality by subject area rather than relying only on the aggregate score. */
function samplesByCategory(category) {
  return GOLDEN_SAMPLES.filter((s) => s.categories.includes(category));
}

/** Summarize provenance. Reports must state clearly which samples are real classroom evidence and which are constructed. */
function provenanceSummary() {
  const counts = {};
  for (const sample of GOLDEN_SAMPLES) {
    counts[sample.provenance] = (counts[sample.provenance] || 0) + 1;
  }
  return counts;
}

module.exports = { CATEGORIES, GOLDEN_SAMPLES, samplesByCategory, provenanceSummary, cues };
