'use strict';

/**
 * 部署对账：比对"仓库源码/构建产物"与"实际安装到库里的插件"。
 *
 * 为什么需要它（真实踩坑）：
 * 正式库 `.obsidian/plugins/video-margin/manifest.json` 与仓库的版本号都是
 * 0.4.12，但 `main.js` 一个是 169 KB 的 1.x 单文件、一个是 710 KB 的 2.0 构建。
 * 光看版本号完全分辨不出差别，于是"修好的源码"和"用户实际在用的插件"
 * 可以长期分叉而无人发现。
 *
 * 这个脚本做三件事：
 *   1. 比对 main.js / styles.css / manifest.json 的 SHA256；
 *   2. 用架构特征判断安装版属于哪一代（2.0 有持久账本/协调器，1.x 有旧 helper）；
 *   3. 给出明确结论与下一步，而不是只打印一堆哈希。
 *
 * 用法：
 *   node tools/verify-deploy.cjs                      # 自动找默认正式库
 *   node tools/verify-deploy.cjs --vault "D:\path\to\vault"
 *   node tools/verify-deploy.cjs --plugin-id video-margin
 *
 * 只读：不写、不复制、不替换任何文件。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

/** 2.0 架构的判别特征：这些模块只在 2.0 构建里存在。 */
const V2_MARKERS = [
  'pipeline-coordinator',
  'job-store',
  'markdown-assembler',
  'course-context',
  'visual-region-planner',
  'model-request-config',
];

/** 1.x 旧链路的判别特征：这些 helper 在 2.0 里已删除。 */
const V1_MARKERS = ['collectEvidence', 'noteInput', 'generateSegment'];

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_) { return ''; }
}

/**
 * 按特征判断一份 main.js 属于哪一代。
 *
 * 只在**去掉注释后**的代码里找标记：2.0 的注释会刻意记录"旧写法曾经是
 * `generate: pipeline2 ? ingestIntoSegment : generateSegment`"这类历史，
 * 用原文匹配会把注释当成可执行代码，把 2.x 误判成 1.x。
 */
function detectGeneration(source) {
  const code = String(source || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  const v2 = V2_MARKERS.filter((marker) => code.includes(marker));
  const v1 = V1_MARKERS.filter((marker) => code.includes(marker));
  if (v2.length >= 3) return { generation: '2.x', v2, v1 };
  if (v1.length >= 1) return { generation: '1.x', v2, v1 };
  return { generation: 'unknown', v2, v1 };
}

/** 找默认正式库：用户已知的库位置优先，其次扫描常见盘符下的 .obsidian。 */
function findDefaultVault() {
  const known = ['D:\\10_Study\\0-Obsidian'];
  for (const candidate of known) {
    if (fs.existsSync(path.join(candidate, '.obsidian'))) return candidate;
  }
  return null;
}

function main() {
  const argv = process.argv.slice(2);
  const getArg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : null;
  };

  const vault = getArg('--vault') || findDefaultVault();
  const pluginId = getArg('--plugin-id') || 'video-margin';

  const buildPath = path.join(ROOT, 'dist.main.js');
  const sourcePath = path.join(ROOT, 'main.js');
  const cssPath = path.join(ROOT, 'styles.css');
  const manifestPath = path.join(ROOT, 'manifest.json');

  if (!fs.existsSync(buildPath)) {
    console.error('缺少 dist.main.js：请先 npm run build');
    process.exitCode = 1;
    return;
  }

  const lines = [];
  const say = (text = '') => { lines.push(text); console.log(text); };

  /** 从产物文件头读构建标识（build.cjs 会写一行）。 */
  const readBuildTag = (file) => {
    try {
      const head = fs.readFileSync(file, 'utf8').slice(0, 400);
      const m = /video-margin build (\S+) commit=(\S+) built=(\S+) sha256=(\S+)/.exec(head);
      return m ? { version: m[1], commit: m[2], builtAt: m[3], bodySha: m[4] } : null;
    } catch (_) { return null; }
  };

  say('=== 仓库侧 ===');
  const buildSource = readText(buildPath);
  const buildGen = detectGeneration(buildSource);
  const buildTag = readBuildTag(buildPath);
  say(`构建产物      : ${path.relative(ROOT, buildPath)}（${fs.statSync(buildPath).size} 字节）`);
  say(`  构建 SHA256 : ${sha256(buildPath)}`);
  if (buildTag) say(`  构建标识    : ${buildTag.version} @ ${buildTag.commit}（${buildTag.builtAt}）`);
  else say('  构建标识    : 无（旧版构建脚本；重新 npm run build 可获得可追溯标识）');
  say(`  架构特征    : ${buildGen.generation}（2.0 标记 ${buildGen.v2.length} 个 / 1.x 标记 ${buildGen.v1.length} 个）`);
  say(`未打包源码    : main.js（${fs.statSync(sourcePath).size} 字节）`);
  say(`  main.js SHA : ${sha256(sourcePath)}`);
  say(`styles.css    : ${sha256(cssPath)}`);

  const repoManifest = JSON.parse(readText(manifestPath) || '{}');
  say(`manifest 版本 : ${repoManifest.version}  id=${repoManifest.id}`);

  if (!vault) {
    say('');
    say('未找到正式库。请用 --vault 指定，例如：');
    say('  node tools/verify-deploy.cjs --vault "D:\\10_Study\\0-Obsidian"');
    return;
  }

  const installedDir = path.join(vault, '.obsidian', 'plugins', pluginId);
  say('');
  say('=== 安装侧 ===');
  if (!fs.existsSync(installedDir)) {
    say(`❌ 未安装：${installedDir}`);
    say(`   若插件 id 不是 ${pluginId}，用 --plugin-id 指定。`);
    return;
  }
  const installedMain = path.join(installedDir, 'main.js');
  const installedCss = path.join(installedDir, 'styles.css');
  const installedManifest = path.join(installedDir, 'manifest.json');

  const installedSource = readText(installedMain);
  const installedGen = detectGeneration(installedSource);
  const installedTag = readBuildTag(installedMain);
  say(`安装目录      : ${installedDir}`);
  say(`  main.js 大小: ${fs.existsSync(installedMain) ? fs.statSync(installedMain).size : '缺失'} 字节`);
  say(`  main.js SHA : ${fs.existsSync(installedMain) ? sha256(installedMain) : '-'}`);
  if (installedTag) say(`  构建标识    : ${installedTag.version} @ ${installedTag.commit}（${installedTag.builtAt}）`);
  else say('  构建标识    : 无（说明这份安装早于可追溯构建，或来自手工打包）');
  say(`  styles SHA  : ${fs.existsSync(installedCss) ? sha256(installedCss) : '-'}`);
  say(`  架构特征    : ${installedGen.generation}（2.0 标记 ${installedGen.v2.length} 个 / 1.x 标记 ${installedGen.v1.length} 个）`);
  if (installedGen.v1.length) say(`  1.x 标记    : ${installedGen.v1.join(', ')}`);
  if (installedGen.v2.length) say(`  2.0 标记    : ${installedGen.v2.join(', ')}`);

  if (fs.existsSync(installedManifest)) {
    const im = JSON.parse(readText(installedManifest) || '{}');
    say(`  manifest    : 版本 ${im.version}  id=${im.id}`);
    if (im.id !== repoManifest.id) {
      say(`  ⚠ id 不一致：仓库 ${repoManifest.id} vs 安装 ${im.id}（Obsidian 会当成两个插件）`);
    }
  }

  say('');
  say('=== 结论 ===');
  const sameMain = fs.existsSync(installedMain) && sha256(installedMain) === sha256(buildPath);
  if (sameMain) {
    say('✅ 安装的 main.js 与仓库构建产物完全一致（哈希相同）。');
    return;
  }

  // 有构建标识时优先按标识说事：它比"哈希不同"更具体，能直接给出落后多少。
  if (installedTag && buildTag) {
    if (installedTag.commit !== buildTag.commit) {
      say(`❌ 安装的构建来自 commit ${installedTag.commit}，仓库当前是 ${buildTag.commit}。`);
      say('   两边哈希不同是预期结果；关键是安装版落后，仓库改动尚未生效。');
    } else {
      say(`⚠ commit 相同（${installedTag.commit}）但哈希不同：`);
      say('   可能是手工改过安装文件，或构建时有未提交改动（-dirty）。');
    }
  } else {
    say('❌ 安装的 main.js 与仓库构建产物**不一致**。');
  }
  if (installedGen.generation !== buildGen.generation) {
    say(`   架构代差：安装的是 ${installedGen.generation}，仓库构建是 ${buildGen.generation}。`);
    say('   这意味着仓库里的改动对实际使用**没有任何影响**。');
  } else if (!(installedTag && buildTag)) {
    say('   同为 2.x，但内容不同：可能落后若干提交，或安装的是另一份构建。');
  }
  say('');
  say('   两边 manifest 版本号相同并不代表代码相同——这次就是靠哈希与特征才发现的。');
  say('   建议：备份安装目录与课程笔记 → 隔离库先验 → 再替换正式库（替换属高风险操作）。');
}

if (require.main === module) main();

module.exports = { detectGeneration, sha256, V2_MARKERS, V1_MARKERS };
