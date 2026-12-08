'use strict';

/**
 * 复习卡的**用户入口**（Issue #16）。
 *
 * 真实缺陷：`note/cards.js` 能生成卡片文件，但全仓没有一处生产代码调它，
 * 也没有命令、没有入口。用户无论如何都用不到。这一组断言的是**用户能不能
 * 从这里走到那里**，不是"某个函数返回值对不对"。
 *
 * 做法：在 vm 里真跑 `main.js` 的插件类，给它一个假 vault，
 * 然后像用户那样调用「生成本课程的复习卡」命令回调，检查：
 *   - 卡片文件真的被创建在笔记同目录；
 *   - 内容能被复习插件识别（#flashcards 标签 + 分隔符数一致）；
 *   - 没有可考内容时如实提示，不产出空文件；
 *   - 「打开复习卡」在文件不存在时说清要先生成，而不是静默失败。
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { installObsidianStub, purgeRepoModules } = require('./helpers/obsidian-stub.cjs');

/** 笔记正文：包含概念、公式、例题，让重建索引有东西可取。 */
const NOTE_BODY = [
  '---',
  'video: "https://www.bilibili.com/video/BV1xx411c7mD?p=3"',
  'courseId: "electromagnetics-101"',
  '---',
  '',
  '## 随堂笔记',
  '',
  '- **11:11** [跳转](https://www.bilibili.com/video/BV1xx411c7mD?p=3&t=671) · <!-- vm -->',
  '  ### 静电场',
  '',
  '  #### 电通量',
  '  **电通量**是电场强度在某个面上的面积分。适用条件：需明确面法向方向。',
  '  ![[Video Notes/_assets/BV1xx/electric-flux.png]]',
  '',
  '  #### 高斯定理',
  '  **高斯定理**：闭合面电通量等于面内净电荷除以真空介电常数。',
  '',
  '  #### 例题1',
  '  题目：求点电荷在距离 r 处的电场强度。',
  '',
  '  解题步骤：',
  '  1. 利用球对称性选择以点电荷为球心的球面。',
  '  2. 使用高斯定理计算电通量并求得场强。',
  '  ![[Video Notes/_assets/BV1xx/point-charge.png]]',
  '',
].join('\n');

function makeVault(files) {
  const store = new Map(Object.entries(files || {}));
  // Wiki embeds in a fixture represent assets that exist in this isolated Vault.
  for (const value of [...store.values()]) {
    for (const match of String(value || '').matchAll(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
      const assetPath = match[1].trim();
      if (assetPath && !store.has(assetPath)) store.set(assetPath, 'binary-stub');
    }
  }
  const created = [];
  const processed = [];
  /**
   * 真实 Obsidian 的 `getAbstractFileByPath` 对同一路径返回**同一个 TFile 实例**，
   * 而插件用引用相等（`getFileByPath(file.path) !== file`）判断"笔记是否已被移走"。
   * 假 vault 每次 new 一个对象会让那条守卫误判为"已删除"，测出来全是假的失败。
   */
  const nodes = new Map();
  const nodeFor = (p) => {
    if (!store.has(p)) return null;
    if (!nodes.has(p)) {
      nodes.set(p, {
        path: p,
        extension: path.extname(p).replace(/^\./, '').toLowerCase() || 'md',
        basename: path.basename(p, '.md'),
        parent: { path: path.dirname(p) === '.' ? '/' : path.dirname(p) },
      });
    }
    return nodes.get(p);
  };
  const vault = {
    getName: () => 'test-vault',
    getAbstractFileByPath: nodeFor,
    getFileByPath: nodeFor,
    getMarkdownFiles: () => [...store.keys()].filter((p) => /\.md$/i.test(p)).map(nodeFor),
    read: async (file) => store.get(file.path),
    create: async (p, content) => {
      store.set(p, content);
      created.push(p);
      return nodeFor(p);
    },
    process: async (file, fn) => {
      const next = fn(store.get(file.path));
      store.set(file.path, next);
      processed.push(file.path);
      return next;
    },
    delete: async (file) => {
      store.delete(file.path);
      nodes.delete(file.path);
      created.splice(created.indexOf(file.path) >>> 0, 1);
    },
  };
  return { vault, store, created, processed };
}

/**
 * 加载真实的插件类与媒体适配器，并注入假 Obsidian。
 *
 * 旧写法是把整份 main.js 丢进 vm 当脚本跑。按职责拆分后那样做就不再成立：
 * 拆分后的模块各自 require 自己的依赖，vm 里的假 require 只能覆盖一层，
 * 而且会绕过模块缓存，测出来的东西和真实加载路径不一致。
 * 这里改为真实 require + obsidian 替身（test/helpers/obsidian-stub.cjs）。
 */
function loadPlugin({ notes = {} } = {}) {
  const notices = [];
  const { vault, store, created, processed } = makeVault(notes);

  const uninstall = installObsidianStub({
    Notice: class Notice { constructor(message) { notices.push(String(message)); } },
    __notices: () => notices,
  });
  purgeRepoModules(ROOT);

  const PluginClass = require(path.join(ROOT, 'main.js'));
  const { MediaAdapter } = require(path.join(ROOT, 'adapters', 'obsidian-media.js'));

  const plugin = new PluginClass();
  plugin.app = {
    vault,
    workspace: {
      getLeavesOfType: () => [],
      getLeaf: () => ({ openFile: async (file) => { plugin.__opened = file.path; } }),
      on: () => ({}),
      containerEl: { ownerDocument: { querySelectorAll: () => [] } },
      activeLeaf: null,
    },
    metadataCache: {
      // 真机里 frontmatter 是解析出来的；这里按正文首部简单提取 video 字段，
      // 让 notePathCollision 的"占用者是谁"判断能被真实测到。
      getFileCache: (file) => {
        const text = store.get(file?.path) || '';
        const m = /^---\n([\s\S]*?)\n---/.exec(text);
        if (!m) return { frontmatter: {} };
        const video = /^video:\s*["']?([^"'\n]+)["']?\s*$/m.exec(m[1])?.[1] ?? null;
        const courseId = /^courseId:\s*["']?([^"'\n]+)["']?\s*$/m.exec(m[1])?.[1] ?? null;
        return { frontmatter: { ...(video ? { video } : {}), ...(courseId ? { courseId } : {}) } };
      },
    },
  };
  plugin.settings = { noteFolder: 'Video Notes', noteGrouping: 'per-part', noteNameTemplate: '', autoCreateNotes: true };
  plugin.editorFor = () => null;
  plugin.short = (e) => (e instanceof Error ? e.message : String(e));
  plugin.media = {
    noteFileFor: async () => vault.getAbstractFileByPath('课程/电磁场.md'),
  };
  return { plugin, notices, store, created, processed, vault, uninstall, MediaAdapter };

}

test('能生成复习卡命令，且卡片落在笔记同目录', async () => {
  const { plugin, created } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  await plugin.makeReviewCards(plugin.app.vault.getAbstractFileByPath('课程/电磁场.md'));
  assert.deepEqual(created, ['课程/电磁场 · 复习卡.md'],
    `卡片文件应落在笔记同目录，实得 ${JSON.stringify(created)}`);
});

test('生成的卡片文件能被复习插件识别：牌组标签与分隔符一致', async () => {
  const { plugin, store } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  await plugin.makeReviewCards(plugin.app.vault.getAbstractFileByPath('课程/电磁场.md'));
  const content = store.get('课程/电磁场 · 复习卡.md');

  assert.ok(content, '必须真的写出文件');
  assert.match(content, /^#flashcards\//m, '首行必须是 #flashcards 命名空间的牌组标签');
  const separators = content.split('\n').filter((line) => line.trim() === '?').length;
  const cardsMarked = (content.match(/<!-- vm-card:/g) || []).length;
  assert.ok(separators > 0, '必须至少有一张卡');
  assert.equal(separators, cardsMarked, '分隔符数必须与卡数一致，否则 SR 会解析出错位的卡');
});

test('卡片不进笔记正文（否则笔记里每个问句都会变成分隔符）', async () => {
  const { plugin, store } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  await plugin.makeReviewCards(plugin.app.vault.getAbstractFileByPath('课程/电磁场.md'));
  assert.equal(store.get('课程/电磁场.md'), NOTE_BODY, '课程笔记必须一字不动');
});

test('没有可考内容时如实提示，不产出空卡片文件', async () => {
  const { plugin, notices, created } = loadPlugin({ notes: { '课程/空.md': '# 只有标题\n\n手写感想。\n' } });
  await plugin.makeReviewCards(plugin.app.vault.getAbstractFileByPath('课程/空.md'));

  assert.deepEqual(created, [], '没有可考内容时不得创建空文件');
  assert.ok(notices.some((n) => /没有找到可复习|知识单元/.test(n)), `必须说清原因，实得：${JSON.stringify(notices)}`);
});

test('笔记已无可考内容时，删除过期的复习卡（不能让人背错内容）', async () => {
  // 真机发现的真实缺陷：笔记被整理到不再有可考单元后，旧卡片文件仍留在库里。
  // 用户看到的是一份"生成成功过"的卡，内容却已经与笔记不一致。
  // 我在真机上正是靠"删掉旧卡重新生成 → 什么都没产出"才发现它是过期文件。
  const { plugin, notices, store } = loadPlugin({
    notes: {
      '课程/空.md': '# 只有标题\n\n手写感想。\n',
      '课程/空 · 复习卡.md': '#flashcards/x\n\n旧的\n?\n过期答案\n',
    },
  });
  await plugin.makeReviewCards(plugin.app.vault.getAbstractFileByPath('课程/空.md'));

  assert.equal(store.has('课程/空 · 复习卡.md'), false, '过期卡片必须被删除');
  assert.ok(notices.some((n) => /已删除过期的复习卡/.test(n)),
    `必须告知用户删了什么，实得：${JSON.stringify(notices)}`);
});

test('重新生成课程卡片时，保留 Spaced Repetition 已写入的到期排期注释', async () => {
  const { plugin, store, notices } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  const sourceFile = plugin.app.vault.getAbstractFileByPath('课程/电磁场.md');
  const cardsPath = '课程/电磁场 · 复习卡.md';

  await plugin.makeReviewCards(sourceFile);
  const original = store.get(cardsPath);
  assert.ok(original, '首次生成必须真正写入复习卡文件');

  // 模拟用户在 Spaced Repetition 中评分后写入的原生到期状态。
  const reviewed = original.split(/(?=<!-- vm-card:)/).map((chunk) => {
    if (!chunk.includes('<!-- vm-card:')) return chunk;
    return chunk.trimEnd() + '\n<!--SR:!2026-12-18,7,245-->\n';
  }).join('');
  store.set(cardsPath, reviewed);

  await plugin.makeReviewCards(sourceFile);
  const rebuilt = store.get(cardsPath);
  const cardBlocks = rebuilt.split(/(?=<!-- vm-card:)/).filter((block) => block.startsWith('<!-- vm-card:'));
  assert.ok(cardBlocks.length > 0, '重新生成后必须仍然存在卡片');
  assert.ok(cardBlocks.every((block) => block.includes('<!--SR:!2026-12-18,7,245-->')),
    '每张匹配到的卡片必须原样保留其 SR 排期注释');
  assert.equal((rebuilt.match(/<!--SR:!2026-12-18,7,245-->/g) || []).length, cardBlocks.length,
    '一张卡只应保留一份排期，不重复累加');
  assert.ok(notices.some((message) => /保留 .* 张卡的原复习排期/.test(message)),
    '界面应明确报告本次保留了排期');
});

test('重新生成课程卡片时，保留 Spaced Repetition 已写入的到期排期注释', async () => {
  const { plugin, store, notices } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  const sourceFile = plugin.app.vault.getAbstractFileByPath('课程/电磁场.md');
  const cardsPath = '课程/电磁场 · 复习卡.md';

  await plugin.makeReviewCards(sourceFile);
  const original = store.get(cardsPath);
  assert.ok(original, '首次生成必须真正写入复习卡文件');

  // 模拟用户在 Spaced Repetition 中评分后写入的原生到期状态。
  const reviewed = original.split(/(?=<!-- vm-card:)/).map((chunk) => {
    if (!chunk.includes('<!-- vm-card:')) return chunk;
    return chunk.trimEnd() + '\\n<!--SR:!2026-12-18,7,245-->\\n';
  }).join('');
  store.set(cardsPath, reviewed);

  await plugin.makeReviewCards(sourceFile);
  const rebuilt = store.get(cardsPath);
  const cardBlocks = rebuilt.split(/(?=<!-- vm-card:)/).filter((block) => block.startsWith('<!-- vm-card:'));
  assert.ok(cardBlocks.length > 0, '重新生成后必须仍然存在卡片');
  assert.ok(cardBlocks.every((block) => block.includes('<!--SR:!2026-12-18,7,245-->')),
    '每张匹配到的卡片必须原样保留其 SR 排期注释');
  assert.equal((rebuilt.match(/<!--SR:!2026-12-18,7,245-->/g) || []).length, cardBlocks.length,
    '一张卡只应保留一份排期，不重复累加');
  assert.ok(notices.some((message) => /保留 .* 张卡的原复习排期/.test(message)),
    '界面应明确报告本次保留了排期');
});

test('重复生成会覆盖而不是追加（同一门课只有一份卡组）', async () => {
  const { plugin, store, processed, created } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  await plugin.makeReviewCards(plugin.app.vault.getAbstractFileByPath('课程/电磁场.md'));
  const first = store.get('课程/电磁场 · 复习卡.md');

  await plugin.makeReviewCards(plugin.app.vault.getAbstractFileByPath('课程/电磁场.md'));
  const second = store.get('课程/电磁场 · 复习卡.md');

  assert.equal(created.length, 1, '第二次不应创建第二个文件');
  assert.deepEqual(processed, ['课程/电磁场 · 复习卡.md'], '第二次应走覆盖写入');
  assert.equal(second, first, '同一笔记重建出的卡片内容必须稳定（同样的单元 → 同样的卡）');
});

test('打开复习卡：文件不存在时提示先生成，而不是静默失败', async () => {
  const { plugin, notices } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  await plugin.openReviewCards(plugin.app.vault.getAbstractFileByPath('课程/电磁场.md'));
  assert.ok(notices.some((n) => /还没有.*复习卡|先.*生成/.test(n)),
    `必须告诉用户下一步做什么，实得：${JSON.stringify(notices)}`);
});

test('打开复习卡：存在时打开文件，并说明调度交给外部插件', async () => {
  const { plugin, notices } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  await plugin.makeReviewCards(plugin.app.vault.getAbstractFileByPath('课程/电磁场.md'));
  await plugin.openReviewCards(plugin.app.vault.getAbstractFileByPath('课程/电磁场.md'));

  assert.equal(plugin.__opened, '课程/电磁场 · 复习卡.md', '必须真的打开卡片文件');
  // 不谎称"FSRS 已启用"：Video Margin 只生成卡，不实现调度。
  const text = notices[notices.length - 1];
  assert.match(text, /复习插件|Spaced Repetition|FSRS/, '必须说明评分与排期由外部插件负责');
  assert.equal(/FSRS 已启用|已启用 FSRS/.test(text), false, '不得声称 FSRS 已启用：本插件没有实现调度器');
});

test('两个命令都真的注册到命令面板', () => {
  // 上一条验证了方法能跑；这一条验证用户能在面板里找到它们。
  const { PluginClass } = (() => {
    const loaded = loadPlugin({ notes: {} });
    return { PluginClass: loaded.plugin.constructor };
  })();
  const commands = [];
  const instance = Object.create(PluginClass.prototype);
  instance.addCommand = (cmd) => commands.push(cmd);
  instance.registerCommands();

  const ids = commands.map((c) => c.id);
  assert.ok(ids.includes('make-review-cards'), `缺少「生成复习卡」命令，实得 ${JSON.stringify(ids)}`);
  assert.ok(ids.includes('review-cards'), `缺少「打开复习卡」命令，实得 ${JSON.stringify(ids)}`);
});

test('命令在「看笔记」时可用，不要求活动视图是播放器', () => {
  // 真机失败案例：命令用 when() 包装，而 when() 要求当前 leaf 是媒体视图。
  // 复习卡的真实场景恰好相反——用户打开课程笔记正文来复习，
  // 此时活动叶子是 markdown，命令于是直接消失（checkCallback 返回 false），
  // 用户只看到面板里没这一项，无从查起。
  const { plugin } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  plugin.app.workspace.getActiveFile = () => plugin.app.vault.getAbstractFileByPath('课程/电磁场.md');
  plugin.activeView = () => null;   // 没有播放器
  plugin.media = { ...plugin.media, identity: () => '' };

  const file = plugin.reviewTargetFile();
  assert.ok(file, '打开课程笔记时，复习卡命令必须能找到目标文件');
  assert.equal(file.path, '课程/电磁场.md');
});

test('没有笔记也没有播放器时返回 null，命令不出现在面板（而不是点了没反应）', () => {
  const { plugin } = loadPlugin({ notes: {} });
  plugin.app.workspace.getActiveFile = () => null;
  plugin.activeView = () => null;
  plugin.media = { ...plugin.media, identity: () => '' };
  assert.equal(plugin.reviewTargetFile(), null);
});

test('看非 md 文件时不会把它当成课程笔记', () => {
  const { plugin } = loadPlugin({ notes: {} });
  plugin.app.workspace.getActiveFile = () => ({ path: 'a.png', extension: 'png' });
  plugin.activeView = () => null;
  plugin.media = { ...plugin.media, identity: () => '' };
  assert.equal(plugin.reviewTargetFile(), null, '图片等非笔记文件不能作为复习卡来源');
});

test('活动文件是复习卡时，反查到源笔记而不是对卡片再生成', () => {
  // 真实场景：用户看完卡片、再点一次「生成复习卡」。
  // 不拦的话会对卡片文件再生成一张卡，得到「… · 复习卡 · 复习卡.md」，
  // 而卡里的 `?` 分隔符会被当正文继续放大。
  const { plugin } = loadPlugin({
    notes: {
      '课程/电磁场.md': NOTE_BODY,
      '课程/电磁场 · 复习卡.md': '#flashcards/x\n\n问题\n?\n答案\n',
    },
  });
  const cardsFile = plugin.app.vault.getAbstractFileByPath('课程/电磁场 · 复习卡.md');
  plugin.app.workspace.getActiveFile = () => cardsFile;
  plugin.activeView = () => null;

  const target = plugin.reviewTargetFile();
  assert.ok(target, '应能反查到源笔记');
  assert.equal(target.path, '课程/电磁场.md', `不该把卡片文件当成来源，实得 ${target?.path}`);
});

test('复习卡文件名判据只认本插件命名，不误判普通笔记', () => {
  const { plugin } = loadPlugin({ notes: {} });
  assert.equal(plugin.isReviewCardsFile({ basename: '电磁场 · 复习卡' }), true);
  assert.equal(plugin.isReviewCardsFile({ basename: '电磁场' }), false);
  // 用户手写一篇带 #flashcards 标签的笔记，不能因为标签就判成卡片文件
  assert.equal(plugin.isReviewCardsFile({ basename: '我的闪卡笔记' }), false);
});

/**
 * 造一个**真实的** MediaAdapter（不是替身），用于测试只依赖 vault 的判断。
 *
 * 用替身测 `notePathCollision` 没有意义：判据本身就在 adapter 里，
 * 换掉它等于把被测对象也换掉了。
 */
function loadMediaAdapter({ notes = {} } = {}) {
  const loaded = loadPlugin({ notes });
  // 沙箱里 main.js 的模块作用域无法直接访问 MediaAdapter，
  // 但插件实例上挂了一个真实 adapter（plugin.media），它在 loadPlugin 里被换成了替身。
  // 因此这里从沙箱重新取一次：让插件自己 new 一个。
  return loaded;
}

test('没有视图也没有 meta 时 noteFileFor 安全返回 null（真机崩溃过）', async () => {
  // 真机实测：命令面板/脚本调用 noteFileFor(null, { meta }) 时，
  // 默认参数 `meta = this.meta(view)` 会去读 null.getViewType 并抛
  // `Cannot read property 'getViewType' of null`，整条链路中断。
  const { plugin } = loadPlugin({ notes: {} });
  await assert.doesNotReject(
    () => plugin.media.noteFileFor(null, {}),
    '没有视图时不能抛错',
  );
  assert.equal(await plugin.media.noteFileFor(null, {}), null);
});

/**
 * 用**真实的** MediaAdapter 测只依赖 vault 的判断。
 *
 * 用替身测 `notePathCollision` 没有意义：判据本身就在 adapter 里，
 * 换掉被测对象等于什么都没测。
 */
function realMediaAdapter({ notes = {} } = {}) {
  const loaded = loadPlugin({ notes });
  const Adapter = loaded.MediaAdapter;
  if (typeof Adapter !== 'function') throw new Error('未能加载 MediaAdapter');
  const plugin = { app: loaded.plugin.app, settings: loaded.plugin.settings };
  return new Adapter(plugin);
}

test('分集标题相同不算"撞名"（否则每切一集都弹窗）', () => {
  // 真机实测：B 站同一门课 P3、P4 标题都是"第三章 恒定电流"，
  // 于是 P4 的目标路径必然被 P3 占着。若把它当撞名，用户切一集被问一次。
  // 真正该问的是"这个名字属于另一门课"——那才会写坏别人的笔记。
  const media = realMediaAdapter({
    notes: {
      'Video Notes/第三章 恒定电流.md': '---\nvideo: "https://www.bilibili.com/video/BV1xx411c7mD/?p=3"\n---\n',
    },
  });
  const sameCourse = { video: 'https://www.bilibili.com/video/BV1xx411c7mD/?p=4', title: '第三章 恒定电流', duration: 0 };
  assert.equal(media.notePathCollision(sameCourse), false,
    '同一课程的另一分P 占着这个名字，不算撞名');

  const otherCourse = { video: 'https://www.bilibili.com/video/BV9zz999z9z9/?p=1', title: '第三章 恒定电流', duration: 0 };
  assert.equal(media.notePathCollision(otherCourse), true,
    '别的课程占着这个名字才是真撞名，必须问用户');
});

test('占用文件身份未知时保守地算撞名', () => {
  const media = realMediaAdapter({
    notes: { 'Video Notes/某课.md': '# 手写的，没有 frontmatter\n' },
  });
  const meta = { video: 'https://www.bilibili.com/video/BV1xx411c7mD/?p=1', title: '某课', duration: 0 };
  assert.equal(media.notePathCollision(meta), true,
    '不知道占用者是谁时不能猜，交给用户决定');
});

test('卡片自动带入 Vault 中存在的原题图片和精确课堂回看时间', async () => {
  const { plugin, store } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  await plugin.makeReviewCards(plugin.app.vault.getAbstractFileByPath('课程/电磁场.md'));
  const content = store.get('课程/电磁场 · 复习卡.md');
  assert.match(content, /!\[\[Video Notes\/_assets\/BV1xx\/electric-flux\.png\]\]/);
  assert.match(content, /!\[\[Video Notes\/_assets\/BV1xx\/point-charge\.png\]\]/);
  assert.match(content, /回看课堂 11:11/);
  assert.match(content, /[?&]t=671/);
  assert.match(content, /electromagnetics-101/);
});

