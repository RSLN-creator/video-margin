'use strict';
/*
 * Re-check the same criteria on other real course notes so they are not tuned to a single note.
 */
const fs = require('node:fs');
const path = require('node:path');
const { rebuildFromMarkdown } = require('../domain/course-context');
const { toStudyUnits } = require('../note/study-units');

const VAULT = 'D:/9_Code_Workspace/_work/vm-isolated-vault';
const NOTE_DIR = path.join(VAULT, '课程');

const files = fs.readdirSync(NOTE_DIR).filter((f) => f.endsWith('.md') && !/复习卡/.test(f));
let totalCards = 0;
let totalConcepts = 0;
const bad = [];

for (const name of files) {
  const full = path.join(NOTE_DIR, name);
  const text = fs.readFileSync(full, 'utf8');
  if (text.length < 500) continue;
  let ctx;
  try { ctx = rebuildFromMarkdown(text, { courseId: name }); } catch (e) { continue; }
  const units = toStudyUnits(ctx, { courseTitle: name.replace(/\.md$/, '') });
  totalConcepts += ctx.concepts.length;
  totalCards += units.length;
  for (const u of units) {
    const ans = String(u.definition || u.conditions || u.answerNote || '').trim();
    const f = String(u.question || u.name || '');
    const problems = [];
    if (!ans) problems.push('答案为空');
    // the answer looks like a transcript note
    if (/^[（(]\s*(?:字幕|听写|转写)/.test(ans)) problems.push('答案是转写注记');
    // the answer looks like a question
    if (/(?:什么|多少|怎样|如何)[？?]?$/.test(ans)) problems.push('答案是疑问句');
    // the concept name is a full sentence
    if (/就是|意味着|成正比|与.+有关/.test(u.name)) problems.push('概念名是整句');
    if (/^\s*\d+(?:\.\d+)*\s/.test(u.name)) problems.push('概念名是章节标题');
    if (problems.length) bad.push({ file: name, name: u.name, problems, ans: ans.slice(0, 40) });
  }
}

console.log(`扫描 ${files.length} 个笔记文件`);
console.log(`概念总数 ${totalConcepts} → 出卡 ${totalCards} 张`);
console.log(`发现可疑卡 ${bad.length} 张`);
for (const b of bad.slice(0, 15)) {
  console.log(`  [${b.file}] ${b.name} | ${b.problems.join('/')} | ${b.ans}`);
}
