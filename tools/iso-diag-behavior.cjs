'use strict';

/**
 * 把真机里插件实际使用的 `conceptUnit` / `formulaUnit` 源码取回来，与 dist 逐字对照。
 *
 * 这是定位"文件是新的、行为是旧的"的最后一步。若函数体不同，
 * 说明进程加载的 bundle 与磁盘上的不是同一份（缓存或另一路径）；
 * 若函数体相同，则问题在别处（例如调用方没有走这条路）。
 *
 * 取法：插件的模块作用域不可直接访问，但 esbuild 打的是一个文件，
 * 函数在闭包里。这里改用**行为探测**：给 conceptUnit 喂几组已知输入，
 * 看它拒绝/接受，与 dist 的预期比较——比取源码更可靠（不怕压缩改名）。
 */

const { listTargets, connect } = require('./cdp-real-course.cjs');

(async () => {
  const page = (await listTargets()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!page) { console.error('没有可连接实例'); process.exitCode = 2; return; }
  const cdp = await connect(page.webSocketDebuggerUrl);

  // 行为探测：用 makeReviewCards 的可观察结果反推 study-units 的判据是否生效。
  // 造三个"边界笔记"，逐个写入、生成、读回卡片数。
  const probe = await cdp.evaluate(`(async () => {
    const p = app.plugins.plugins['video-margin'];
    const out = [];

    const cases = [
      { name: 'A_容器名', body: '## 随堂笔记\\n\\n**例题1**：求点电荷的电场强度分布（这一句很长足够作为定义句）\\n' },
      { name: 'B_正常定义', body: '## 随堂笔记\\n\\n**电通量**：电场强度在某个面上的面积分，用于计算通过某面的电场总量。\\n' },
      { name: 'C_公式无符号', body: '## 随堂笔记\\n\\n$$\\nF = ma\\n$$\\n' },
    ];

    for (const c of cases) {
      const path = '课程/__probe_' + c.name + '.md';
      let f = app.vault.getAbstractFileByPath(path);
      if (f) await app.vault.modify(f, c.body);
      else f = await app.vault.create(path, c.body);
      await p.makeReviewCards(f);
      await new Promise((r) => setTimeout(r, 300));
      const cp = p.reviewCardsPath(f);
      const cf = app.vault.getAbstractFileByPath(cp);
      let marks = null;
      if (cf) marks = ((await app.vault.read(cf)).match(/<!-- vm-card:/g) || []).length;
      out.push({ case: c.name, cards: marks });
    }
    return out;
  })()`);
  console.log('=== 真机行为探测 ===');
  console.log(JSON.stringify(probe, null, 2));
  console.log('');
  console.log('期望（dist 当前逻辑）：A_容器名=0（例题不出概念卡） / B_正常定义>=1 / C_公式无符号=0');

  cdp.close();
})().catch((e) => { console.error(String(e)); process.exitCode = 1; });
