'use strict';
/*
 * 构建：把 logic.js 内联进 main.js -> dist.main.js
 * Obsidian 只提供 `obsidian` 模块，插件内相对 require 在库里会失败。
 * logic.js 仍是唯一正本，tests 直接 require 它。
 */
const fs = require('node:fs');
const path = require('node:path');

const root = __dirname;
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const logic = read('logic.js');
const main = read('main.js');
const TOKEN = '/* __LOGIC_INLINE__ */';

if (!main.includes(TOKEN)) {
  console.error(`main.js 缺少占位符 ${TOKEN}`);
  process.exit(1);
}

const EXPORTS = [
  'formatTime',
  'parseTime',
  'scanBlocks',
  'indentBody',
  'upsertEntry',
  'sliceSubtitle',
  'dedupeCues',
  'keepLast',
  'sanitizeModelText',
  'encodeWavPcm16',
  'cleanSourceUrl',
  'timestampUrl',
];

const body = logic
  .replace(/^'use strict';\s*/m, '')
  .replace(/module\.exports\s*=\s*\{[\s\S]*?\};\s*$/m, '')
  .replace(/\/\*[\s\S]*?\*\//g, (m) => (m.includes('纯逻辑层') || m.includes('构建时') ? '' : m))
  .trim();

for (const name of EXPORTS) {
  if (!new RegExp(`function\\s+${name}\\s*\\(`).test(body)) {
    console.error(`logic.js 缺少函数 ${name}`);
    process.exit(1);
  }
}

const consts = ['VM_MARK', 'RE_HEAD_BOLD', 'RE_HEAD_MX']
  .filter((k) => new RegExp(`const\\s+${k}\\s*=`).test(body))
  .join(', ');

const inlined = [
  '/* ==== 由 build.cjs 从 logic.js 内联，勿手改 ==== */',
  'const L = (() => {',
  body,
  `  return { ${EXPORTS.join(', ')}, ${consts} };`,
  '})();',
  '/* ==== 内联结束 ==== */',
].join('\n');

const out = main.replace(TOKEN, inlined);
const target = path.join(root, 'dist.main.js');
fs.writeFileSync(target, out, 'utf8');

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
console.log(`构建完成 -> ${path.basename(target)}`);
console.log(`  main.js  ${kb(Buffer.byteLength(main))}`);
console.log(`  logic.js ${kb(Buffer.byteLength(logic))}`);
console.log(`  产物     ${kb(Buffer.byteLength(out))}`);
