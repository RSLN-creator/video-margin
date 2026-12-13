'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

const CJK = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/u;
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'delete', 'void', 'typeof', 'instanceof',
  'in', 'of', 'yield', 'await', 'else', 'do',
]);

function collectComments(source) {
  const comments = [];
  const templateStack = [];
  let mode = 'code';
  let index = 0;
  let line = 1;
  let canStartRegex = true;

  const addLineComment = (startLine, text) => comments.push({ line: startLine, text });

  const scanRegex = () => {
    index += 1;
    let inClass = false;
    while (index < source.length) {
      const current = source[index];
      if (current === '\\') {
        if (source[index + 1] === '\n') line += 1;
        index += 2;
        continue;
      }
      if (current === '\n') {
        line += 1;
        index += 1;
        break;
      }
      if (current === '[') inClass = true;
      else if (current === ']') inClass = false;
      else if (current === '/' && !inClass) {
        index += 1;
        while (/[A-Za-z]/.test(source[index] || '')) index += 1;
        break;
      }
      index += 1;
    }
    canStartRegex = false;
  };

  while (index < source.length) {
    const current = source[index];
    const next = source[index + 1];

    if (mode === 'single' || mode === 'double') {
      const quote = mode === 'single' ? "'" : '"';
      if (current === '\\') {
        if (next === '\n') line += 1;
        index += 2;
        continue;
      }
      if (current === quote) mode = 'code';
      if (current === '\n') line += 1;
      index += 1;
      continue;
    }

    if (mode === 'template') {
      if (current === '\\') {
        if (next === '\n') line += 1;
        index += 2;
        continue;
      }
      if (current.charCodeAt(0) === 96) {
        templateStack.pop();
        mode = 'code';
        canStartRegex = false;
        index += 1;
        continue;
      }
      if (current === '$' && next === '{') {
        templateStack[templateStack.length - 1].inExpression = true;
        templateStack[templateStack.length - 1].braceDepth = 0;
        mode = 'code';
        canStartRegex = true;
        index += 2;
        continue;
      }
      if (current === '\n') line += 1;
      index += 1;
      continue;
    }

    if (/\s/.test(current)) {
      if (current === '\n') line += 1;
      index += 1;
      continue;
    }

    const frame = templateStack[templateStack.length - 1];
    if (frame && frame.inExpression) {
      if (current === '{') frame.braceDepth += 1;
      else if (current === '}') {
        if (frame.braceDepth === 0) {
          frame.inExpression = false;
          mode = 'template';
          index += 1;
          continue;
        }
        frame.braceDepth -= 1;
      }
    }

    if (current === "'" || current === '"') {
      mode = current === "'" ? 'single' : 'double';
      canStartRegex = false;
      index += 1;
      continue;
    }

    if (current.charCodeAt(0) === 96) {
      templateStack.push({ inExpression: false, braceDepth: 0 });
      mode = 'template';
      index += 1;
      continue;
    }

    if (current === '/' && next === '/') {
      const startLine = line;
      index += 2;
      let text = '';
      while (index < source.length && source[index] !== '\n') text += source[index++];
      addLineComment(startLine, text);
      canStartRegex = true;
      continue;
    }

    if (current === '/' && next === '*') {
      index += 2;
      let commentLine = line;
      let text = '';
      while (index < source.length) {
        if (source[index] === '*' && source[index + 1] === '/') {
          addLineComment(commentLine, text);
          index += 2;
          break;
        }
        if (source[index] === '\n') {
          addLineComment(commentLine, text);
          text = '';
          line += 1;
          commentLine = line;
          index += 1;
          continue;
        }
        text += source[index++];
      }
      canStartRegex = true;
      continue;
    }

    if (current === '/' && canStartRegex) {
      scanRegex();
      continue;
    }

    if (/[A-Za-z_$]/.test(current)) {
      const start = index++;
      while (/[\w$]/.test(source[index] || '')) index += 1;
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(source.slice(start, index));
      continue;
    }

    if (/[0-9]/.test(current)) {
      index += 1;
      while (/[\w.]/.test(source[index] || '')) index += 1;
      canStartRegex = false;
      continue;
    }

    if (current === ')' || current === ']' || current === '}' || current === '.') {
      canStartRegex = false;
      index += 1;
      continue;
    }

    if ('([{,:;=!?&|+-*%^~<>'.includes(current)) {
      canStartRegex = true;
      index += 1;
      continue;
    }

    if (current === '/') {
      canStartRegex = true;
      index += 1;
      continue;
    }

    canStartRegex = false;
    index += 1;
  }

  return comments;
}

function findNonEnglishComments(source, path) {
  const comments = path.endsWith('.css') ? collectCssComments(source) : collectComments(source);
  return comments
    .filter((comment) => CJK.test(comment.text))
    .map((comment) => ({ path, line: comment.line, text: comment.text.trim() }));
}

/**
 * CSS only has block comments. Keep the scanner deliberately small: it does not
 * parse every CSS construct, but it must not mistake `url(...)` content for a
 * comment, so comments are matched as complete `/* ... *\/` spans.
 */
function collectCssComments(source) {
  const comments = [];
  const pattern = /\/\*[\s\S]*?\*\//g;
  let match;
  while ((match = pattern.exec(source)) !== null) {
    const line = source.slice(0, match.index).split('\n').length;
    comments.push({ line, text: match[0] });
  }
  return comments;
}

function collectAddedLines(diff) {
  const byPath = new Map();
  let currentPath = null;
  let currentLine = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) {
      currentPath = line.slice(6);
      if (!byPath.has(currentPath)) byPath.set(currentPath, new Set());
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      currentLine = Number(hunk[1]);
      continue;
    }
    if (!currentPath) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      byPath.get(currentPath).add(currentLine);
      currentLine += 1;
    } else if (line.startsWith(' ')) {
      currentLine += 1;
    }
  }
  return byPath;
}

function findAddedNonEnglishComments(baseRef) {
  const diff = execFileSync('git', [
    'diff', '--no-ext-diff', '--unified=0', baseRef + '...HEAD', '--', '*.js', '*.cjs', '*.css',
  ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const addedLines = collectAddedLines(diff);
  const findings = [];
  for (const [path, lineSet] of addedLines) {
    if (!lineSet.size || !fs.existsSync(path)) continue;
    findings.push(...findNonEnglishComments(fs.readFileSync(path, 'utf8'), path)
      .filter((finding) => lineSet.has(finding.line)));
  }
  return findings;
}

function diffSelfTest() {
  const sample = [
    'diff --git a/sample.js b/sample.js',
    'index 1111111..2222222 100644',
    '--- a/sample.js',
    '+++ b/sample.js',
    '@@ -1,2 +1,3 @@',
    ' const value = 1;',
    '+// added comment',
    ' const next = 2;',
    '@@ -8,1 +9,2 @@',
    '+/* another addition */',
  ].join('\n');
  const added = collectAddedLines(sample).get('sample.js');
  if (!added || !added.has(2) || !added.has(9) || added.size !== 2) {
    throw new Error('English-comment diff self-test failed: ' + JSON.stringify([...added || []]));
  }
}
function selfTest() {
  const tick = String.fromCharCode(96);
  const sample = [
    "const ui = '中文界面';",
    '// English-only comment',
    '// 中文技术注释',
    'const template = ' + tick + '中文正文 1' + tick + ';',
    'const regex = /[/*]/u; // 另一个中文注释',
    '/*',
    ' * 日本語のコメント',
    ' */',
  ].join('\n');
  const found = findNonEnglishComments(sample, 'self-test.js');
  if (found.length !== 3 || found[0].line !== 3 || found[1].line !== 5 || found[2].line !== 7) {
    throw new Error('English-comment scanner self-test failed: ' + JSON.stringify(found));
  }
}

function main() {
  selfTest();
  diffSelfTest();
  const args = process.argv.slice(2);
  const diffIndex = args.indexOf('--diff-base');
  if (diffIndex >= 0) {
    const baseRef = args[diffIndex + 1];
    if (!baseRef || baseRef.startsWith('--')) {
      throw new Error('Usage: node tools/check-english-comments.cjs --diff-base <git-ref>');
    }
    const findings = findAddedNonEnglishComments(baseRef);
    if (findings.length) {
      for (const finding of findings) {
        process.stdout.write(finding.path + ':' + finding.line + ': ' + finding.text + '\n');
      }
      process.stderr.write('Found ' + findings.length + ' non-English comment line(s) added relative to ' + baseRef + '.\n');
      process.exitCode = 1;
      return;
    }
    process.stdout.write('All newly added source comments are English.\n');
    return;
  }
  const files = execFileSync('git', ['ls-files', '-z', '--', '*.js', '*.cjs', '*.css'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const findings = [];
  for (const path of files) findings.push(...findNonEnglishComments(fs.readFileSync(path, 'utf8'), path));
  if (findings.length) {
    for (const finding of findings) {
      process.stdout.write(finding.path + ':' + finding.line + ': ' + finding.text + '\n');
    }
    process.stderr.write(
      'Found ' + findings.length + ' non-English source-comment line(s) across ' +
      new Set(findings.map((item) => item.path)).size + ' file(s).\n',
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write('All tracked source comments are English.\n');
}

if (require.main === module) main();
