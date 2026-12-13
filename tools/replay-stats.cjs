'use strict';

/**
 * Reproducible verification of replay-variance statistics.
 *
 * This script treats the aggregate statistics in `docs/p2-replay-measurement.md`
 * (n / min / max / range / mean / SD / P95) as inputs and checks them against one another using mathematical relationships.
 *
 * Why verify aggregates instead of entering 33 individual observations: raw per-round logs were not committed to the repository
 * because the measurement script was a temporary probe and its output remained in an isolated vault. Inventing 33 plausible-looking observations
 * would turn guesses into data, which is worse than not checking them. Aggregate statistics have mandatory relationships
 * that can verify whether the table is internally consistent and what definition of range it uses:
 *
 * For groups with n=3 (600s/900s, three rounds per playback position):
 *     min, max, and mean uniquely determine the middle value: mid = n*mean - min - max,
 *     so SD is also uniquely determined. A matching SD shows that all three values came from the same observations.
 *     This is a verifiable constraint, not a coincidence.
 *
 * For every group:
 *     span must equal max - min.
 *     population SD must be <= span/2, the maximum possible standard deviation when all samples lie in [min, max].
 *
 * For the combined statistics:
 *     reconstruct the overall mean exactly from each group's (n, mean).
 *     reconstruct the overall SD exactly from each group's (n, mean, SD) using within-group and between-group sums of squares.
 *     Reproducing both confirms that the sample-size distribution (5/5/5/3/3/3/3/3/3 = 33) matches the table.
 *
 * Usage: node tools/replay-stats.cjs          Print the verification steps.
 *        node tools/replay-stats.cjs --check  Exit with code 1 on inconsistency (used by CI).
 */

/**
 * Original values from the documentation table (milliseconds). These are inputs, not recalculated results.
 *
 * The grouping key is (playback start position, logical segment index); measurements are comparable only within the same key.
 * Pairing different segments across rounds is the most common source of error in this kind of statistic.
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

/** Values for the documentation row that combines the 33 playback-start samples. */
const DOCUMENTED_POOLED = Object.freeze({
  n: 33, min: 229, max: 2382, span: 2153, mean: 1363, sd: 578, p95: 2299,
  maxGroupSpan: 1546,
});

const TOL = 1.5; // the documented means/SDs are rounded, so allow one digit of rounding error

/**
 * Infer the middle value and recompute SD for groups with n=3.
 *
 * mid = n*mean - min - max. Once all three values are known, SD is uniquely determined,
 * so the SD reported in the table must equal the SD derived from min/max/mean.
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

/** Population standard deviation (divide by n), matching the SD definition used in the document. */
function populationSd(values) {
  const m = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((s, v) => s + (v - m) ** 2, 0) / values.length);
}

/** Reconstruct combined mean and SD from group (n, mean, sd) values using within-group and between-group sums of squares. */
function reconstructPooled(groups) {
  const n = groups.reduce((s, g) => s + g.n, 0);
  const grandMean = groups.reduce((s, g) => s + g.n * g.mean, 0) / n;
  let ss = 0;
  for (const g of groups) {
    // Within-group sum of squares = n * group variance; between-group sum of squares = n * (group mean - overall mean)^2.
    ss += g.n * g.sd ** 2;
    ss += g.n * (g.mean - grandMean) ** 2;
  }
  return { n, mean: grandMean, sd: Math.sqrt(ss / n) };
}

/** Validate each statistic and return a list of issues. */
function verify() {
  const issues = [];
  const groups = [];

  for (const [key, g] of Object.entries(DOCUMENTED)) {
    // 1. Range must be defined as max - min.
    if (g.span !== g.max - g.min) {
      issues.push(`${key} 跨度 ${g.span} != max-min ${g.max - g.min}`);
    }
    // 2. Population SD upper bound: when all samples lie in [min, max], SD <= span/2.
    if (g.sd > (g.max - g.min) / 2 + 1e-9) {
      issues.push(`${key} SD ${g.sd} 超过理论上界 ${(g.max - g.min) / 2}`);
    }
    // 3. P95 cannot exceed max; with n=3, the nearest-rank P95 equals max.
    if (g.p95 > g.max) issues.push(`${key} P95 ${g.p95} > max ${g.max}`);
    if (g.n === 3 && g.p95 !== g.max) {
      issues.push(`${key} n=3 时最近秩 P95 应等于 max=${g.max}，表格写 ${g.p95}`);
    }
    // 4. For n=3 groups, min/max/mean uniquely determine the middle value and SD.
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

  // 5. Combined statistics must be exactly reconstructible from the individual groups.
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
