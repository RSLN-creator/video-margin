'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { evaluateDataset } = require('../domain/transcript-retrieval-evaluation');

function parseArgs(argv) {
  const args = { dataset: null, out: null, force: false };
  for (let index = 0; index < argv.length; index += 1) {
    const option = argv[index];
    if (option === '--force') {
      args.force = true;
      continue;
    }
    if ((option === '--dataset' || option === '--out') && argv[index + 1]) {
      const value = argv[++index];
      if (value.startsWith('--')) throw new Error(option + ' is missing a value');
      if (option === '--dataset') args.dataset = value;
      else args.out = value;
      continue;
    }
    throw new Error('Unknown or incomplete argument: ' + option);
  }
  if (!args.dataset) {
    throw new Error('Usage: npm run eval:transcript -- --dataset <private.json> [--out <report.json>] [--force]');
  }
  if (args.force && !args.out) throw new Error('--force requires --out');
  return args;
}

function evaluateFile(datasetPath) {
  const resolved = path.resolve(datasetPath);
  const raw = fs.readFileSync(resolved, 'utf8');
  let dataset;
  try {
    dataset = JSON.parse(raw);
  } catch (error) {
    throw new Error('Cannot parse dataset JSON: ' + error.message);
  }
  return evaluateDataset(dataset, { datasetText: raw });
}

function writeReport(outputPath, report, { force = false } = {}) {
  const resolved = path.resolve(outputPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const payload = JSON.stringify(report, null, 2) + '\n';
  fs.writeFileSync(resolved, payload, {
    encoding: 'utf8',
    mode: 0o600,
    flag: force ? 'w' : 'wx',
  });
  if (process.platform !== 'win32') fs.chmodSync(resolved, 0o600);
  return resolved;
}

function main(argv = process.argv.slice(2), { stdout = process.stdout } = {}) {
  const args = parseArgs(argv);
  const report = evaluateFile(args.dataset);
  if (args.out) {
    const output = writeReport(args.out, report, { force: args.force });
    stdout.write('Transcript retrieval report written: ' + output + '\n');
  } else {
    stdout.write(JSON.stringify(report, null, 2) + '\n');
  }
  return report;
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    process.stderr.write('Transcript retrieval evaluation failed: ' + error.message + '\n');
    process.exitCode = 1;
  }
}

module.exports = { evaluateFile, main, parseArgs, writeReport };