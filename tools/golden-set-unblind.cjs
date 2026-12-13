'use strict';

/**
 * Run this script to unblind and aggregate results only after every reviewer has submitted independent scores.
 *
 * Example:
 *   node tools/golden-set-unblind.cjs \
 *     --key /private/run/paired-evaluation.blind-key.json \
 *     --reviews /private/run/paired-evaluation.reviewer-1.json,/private/run/paired-evaluation.reviewer-2.json \
 *     --out /private/run/human-review-summary.json
 *
 * The output reveals which version each reviewer saw; only the evaluation coordinator may run this script.
 */

const fs = require('node:fs');
const path = require('node:path');
const { unblindReviewSubmissions } = require('../ai/evaluation-pairing');

function parseArgs(argv) {
  const args = { key: null, reviews: [], out: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--key' && argv[i + 1]) args.key = argv[++i];
    else if (argv[i] === '--reviews' && argv[i + 1]) {
      args.reviews = argv[++i].split(',').map((value) => value.trim()).filter(Boolean);
    } else if (argv[i] === '--out' && argv[i + 1]) args.out = argv[++i];
  }
  if (!args.key) throw new Error('缺少 --key');
  if (args.reviews.length < 2) throw new Error('--reviews 至少需要两份独立提交');
  return args;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(path.resolve(filePath), 'utf8'));
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const key = readJson(args.key);
  const reviews = args.reviews.map(readJson);
  const report = unblindReviewSubmissions(reviews, key);
  const output = JSON.stringify(report, null, 2);
  if (args.out) {
    const filePath = path.resolve(args.out);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, output, { mode: 0o600 });
    process.stdout.write(`已写入解盲报告：${filePath}\n`);
  } else {
    process.stdout.write(`${output}\n`);
  }
  return report;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error('解盲失败：', error.message);
    process.exitCode = 1;
  }
}

module.exports = { parseArgs, readJson, main };
