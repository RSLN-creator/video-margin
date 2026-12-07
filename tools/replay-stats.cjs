'use strict';

/**
 * 重播偏差统计的可复现核算。
 *
 * 这个脚本是什么：把 `docs/p2-replay-measurement.md` 表格里的**聚合统计量**
 * （n / min / max / 跨度 / 均值 / SD / P95）当作输入，用数学关系互相校验。
 *
 * 为什么这样做，而不是录入 33 个样本值：原始逐轮日志没有进仓库
 * （测量脚本是临时探针，输出留在隔离库里）。凭空补出"33 个看起来合理的样本"
 * 就是把猜测写成数据——那比不核算更糟。而聚合量之间存在强制关系，
 * 足以证明表格不是手写的、跨度口径是什么、有没有内部矛盾：
 *
 *   n=3 组（600s/900s，每位置 3 轮）：
 *     min、max、mean 三个量**唯一确定**中间值：mid = n*mean - min - max，
 *     因而 SD 也被唯一确定。SD 能对上，说明这三个数字来自同一批真实观测。
 *     这是可验证的强约束，不是巧合。
 *
 *   任意组：
 *     span 必须等于 max - min；
 *     总体 SD 必须 <= span/2（样本全落在 [min,max] 内时的最大可能标准差）。
 *
 *   合并口径：
 *     总均值可由各组 (n, mean) 精确重建；
 *     总 SD 可由各组 (n, mean, SD) 通过组内+组间平方和精确重建。
 *     两者都能复现，说明"n 的分布"（5/5/5/3/3/3/3/3/3 = 33）与表格一致。
 *
 * 用法：node tools/replay-stats.cjs          打印核算过程
 *       node tools/replay-stats.cjs --check  不一致时退出码 1（供 CI 使用）
 */

/**
 * 文档表格的原始数值（毫秒）。这是**输入数据**，不是重算结果。
 *
 * 分组键是 (起播位置, 逻辑段序号)：同一键下的多轮值才可比，
 * 跨轮错配不同片段是这类统计最常见的错误。
 */
const DOCUMENTED = Object.freeze({
  '300s+0s': { n: 5, min: 881, max: 1927, span: 1046, mean: 1412, sd: 331, p95: 1927 },
  '300s+30s': { n: 5, min: 882, max: 2298, span: 1416, mean: 1588, sd: 476, p95: 2298 },
  '300s+60s': { n: 5, min: 1377, max: 2382, span: 1005, mean: 1888, sd: 419, p95: 2382 },
  '600s+0s': { n: 3, min: 229, max: 1282, span: 1053, mean: 766, sd: 430, p95: 1282 },
  '600s+30s': { n: 3, min: 231, max: 1777, span: 1546, mean: 932, sd: 639, p95: 1777 },
  '600s+60s': { n: 3, min: 732, max: 1778, span: 1046, mean: 1257, sd: 427, p95: 1778 },
  '900s+0s': { n: 3, min: 605, max: 1487, span: 882, mean: 1075, sd: 362, p95: 1487 },
  '900s+30s': { n: 3, min: 607, max: 1630, span: 1023, mean: 1242, sd: 453, p95: 1630 },
  '900s+60s': { n: 3, min: 608, max: 2129, span: 1521, mean: 1576, sd: 687, p95: 2129 },
});

/** 文档里"合并 33 个起点样本"那一行的数值。 */
const DOCUMENTED_POOLED = Object.freeze({
  n: 33, min: 229, max: 2382, span: 2153, mean: 1363, sd: 578, p95: 2299,
  maxGroupSpan: 1546,
});

const TOL = 1.5; // 文档的均值/SD 是取整值，允许 1 位取整误差

/**
 * n=3 组的中间值反推与 SD 复算。
 *
 * mid = n*mean - min - max；三个值定下来后，SD 就被唯一确定，
 * 所以"表格里的 SD"和"由 min/max/mean 推出的 SD"必须相等。
 */
function reconstructTriplet({ n, min, max, mean }) {
  if (n !== 3) return null;
  const mid = n * mean - min - max;
  return {
    mid,
    inRange: mid >= min && mid <= max,
    sd: populationSd([min, mid, max]),
  };
}

/** 总体标准差（除以 n），与文档 SD 列同口径。 */
function populationSd(values) {
  const m = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((s, v) => s + (v - m) ** 2, 0) / values.length);
}

/** 由各组 (n, mean, sd) 重建合并均值与合并 SD（组内 + 组间平方和）。 */
function reconstructPooled(groups) {
  const n = groups.reduce((s, g) => s + g.n, 0);
  const grandMean = groups.reduce((s, g) => s + g.n * g.mean, 0) / n;
  let ss = 0;
  for (const g of groups) {
    // 组内平方和 = n * 组方差；组间平方和 = n * (组均值 - 总均值)^2
    ss += g.n * g.sd ** 2;
    ss += g.n * (g.mean - grandMean) ** 2;
  }
  return { n, mean: grandMean, sd: Math.sqrt(ss / n) };
}

/** 逐项校验，返回问题清单。 */
function verify() {
  const issues = [];
  const groups = [];

  for (const [key, g] of Object.entries(DOCUMENTED)) {
    // 1. 跨度必须定义为极差
    if (g.span !== g.max - g.min) {
      issues.push(`${key} 跨度 ${g.span} != max-min ${g.max - g.min}`);
    }
    // 2. 总体 SD 的数学上界：样本全在 [min,max] 内时 SD <= span/2
    if (g.sd > (g.max - g.min) / 2 + 1e-9) {
      issues.push(`${key} SD ${g.sd} 超过理论上界 ${(g.max - g.min) / 2}`);
    }
    // 3. P95 不得超过 max，且 n=3 时最近秩法 P95 就是 max
    if (g.p95 > g.max) issues.push(`${key} P95 ${g.p95} > max ${g.max}`);
    if (g.n === 3 && g.p95 !== g.max) {
      issues.push(`${key} n=3 时最近秩 P95 应等于 max=${g.max}，表格写 ${g.p95}`);
    }
    // 4. n=3 组：由 min/max/mean 唯一确定中间值与 SD
    const tri = reconstructTriplet(g);
    if (tri) {
      if (!tri.inRange) {
        issues.push(`${key} 反推中间值 ${tri.mid.toFixed(0)} 落在 [${g.min},${g.max}] 之外，表格自相矛盾`);
      } else if (Math.abs(tri.sd - g.sd) > TOL) {
        issues.push(`${key} SD 不自洽：由 min/max/mean 推出 ${tri.sd.toFixed(1)}，表格写 ${g.sd}`);
      }
    }
    groups.push(g);
  }

  // 5. 合并口径必须能由各组精确重建
  const pooled = reconstructPooled(groups);
  if (pooled.n !== DOCUMENTED_POOLED.n) {
    issues.push(`合并样本数 ${pooled.n} != 文档 ${DOCUMENTED_POOLED.n}`);
  }
  if (Math.abs(pooled.mean - DOCUMENTED_POOLED.mean) > TOL) {
    issues.push(`合并均值重建 ${pooled.mean.toFixed(1)} != 文档 ${DOCUMENTED_POOLED.mean}`);
  }
  if (Math.abs(pooled.sd - DOCUMENTED_POOLED.sd) > TOL) {
    issues.push(`合并 SD 重建 ${pooled.sd.toFixed(1)} != 文档 ${DOCUMENTED_POOLED.sd}`);
  }
  const maxGroupSpan = Math.max(...groups.map((g) => g.span));
  if (maxGroupSpan !== DOCUMENTED_POOLED.maxGroupSpan) {
    issues.push(`同分组跨度最大值 ${maxGroupSpan} != 文档 ${DOCUMENTED_POOLED.maxGroupSpan}`);
  }

  return { issues, groups, pooled, maxGroupSpan };
}

if (require.main === module) {
  const { issues, groups, pooled, maxGroupSpan } = verify();

  console.log('分组\t\tn\tmin\tmax\t跨度\t均值\tSD\tP95\t反推中间值\t反推SD');
  for (const [key, g] of Object.entries(DOCUMENTED)) {
    const tri = reconstructTriplet(g);
    console.log([
      key.padEnd(10), g.n, g.min, g.max, g.span, g.mean, g.sd, g.p95,
      tri ? tri.mid.toFixed(0) : '—', tri ? tri.sd.toFixed(1) : '—',
    ].join('\t'));
  }

  console.log(`\n合并重建：n=${pooled.n} 均值=${pooled.mean.toFixed(1)} SD=${pooled.sd.toFixed(1)}`);
  console.log(`文档合并值：n=${DOCUMENTED_POOLED.n} 均值=${DOCUMENTED_POOLED.mean} SD=${DOCUMENTED_POOLED.sd}`);
  console.log(`同分组跨度最大值：重建 ${maxGroupSpan}ms / 文档 ${DOCUMENTED_POOLED.maxGroupSpan}ms`);

  console.log('\n"跨度"三种可能定义的对照（以 600s+0s 为例）：');
  const g = DOCUMENTED['600s+0s'];
  console.log(`  max - min  = ${g.max - g.min}   ← 与表格 ${g.span} 一致，确认是极差`);
  console.log(`  max - mean = ${(g.max - g.mean).toFixed(0)}   （若为此定义，表格应写这个数）`);
  console.log(`  max - P95  = ${g.max - g.p95}   （若为此定义，表格应写 0）`);

  if (issues.length) {
    console.error('\n❌ 表格内部不一致：');
    for (const i of issues) console.error(`   ${i}`);
    if (process.argv.includes('--check')) process.exitCode = 1;
  } else {
    console.log('\n✅ 表格全部数字自洽：跨度 = max - min；n=3 组的 SD 可由 min/max/mean 精确复现；');
    console.log('   合并 n/均值/SD 可由各组精确重建（证明 5/5/5/3/3/3/3/3/3 = 33 的口径成立）。');
  }
}

module.exports = {
  DOCUMENTED, DOCUMENTED_POOLED, populationSd, reconstructTriplet, reconstructPooled, verify,
};
