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
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

/** 笔记正文：包含概念、公式、例题，让重建索引有东西可取。 */
const NOTE_BODY = [
  '---',
  'video: "https://www.bilibili.com/video/BV1xx411c7mD?p=3"',
  '---',
  '',
  '## 随堂笔记',
  '',
  '### 电通量',
  '',
  '**电通量**是电场强度在某个面上的面积分。适用条件：需明确面法向方向。',
  '',
  '### 高斯定理',
  '',
  '**高斯定理**：闭合面电通量等于面内净电荷除以真空介电常数。',
  '',
  '### 例题1',
  '',
  '求点电荷的电场强度分布。',
  '',
  '',
].join('\n');

function makeVault(files) {
  const store = new Map(Object.entries(files || {}));
  const created = [];
  const processed = [];
  const vault = {
    getName: () => 'test-vault',
    getAbstractFileByPath: (p) => {
      if (!store.has(p)) return null;
      return { path: p, extension: 'md', basename: path.basename(p, '.md'), parent: { path: path.dirname(p) === '.' ? '/' : path.dirname(p) } };
    },
    getMarkdownFiles: () => [...store.keys()].map((p) => vault.getAbstractFileByPath(p)),
    read: async (file) => store.get(file.path),
    create: async (p, content) => {
      store.set(p, content);
      created.push(p);
      return vault.getAbstractFileByPath(p);
    },
    process: async (file, fn) => {
      const next = fn(store.get(file.path));
      store.set(file.path, next);
      processed.push(file.path);
      return next;
    },
  };
  return { vault, store, created, processed };
}

/** 在 vm 里加载 main.js 的插件类，并注入假 Obsidian。 */
function loadPlugin({ notes = {} } = {}) {
  const notices = [];
  const { vault, store, created, processed } = makeVault(notes);

  const obsidian = {
    Plugin: class Plugin {
      constructor() { this.app = {}; }
      registerView() {}
      registerEvent() {}
      registerInterval() {}
      register() {}
      addSettingTab() {}
      addCommand() {}
      registerObsidianProtocolHandler() {}
    },
    PluginSettingTab: class PluginSettingTab { constructor(app, plugin) { this.app = app; this.plugin = plugin; } },
    Setting: class Setting {},
    Notice: class Notice { constructor(message) { notices.push(String(message)); } },
    MarkdownView: class MarkdownView {},
    MarkdownRenderer: { render: async () => {} },
    Modal: class Modal {},
    Component: class Component { registerDomEvent() {} register() {} load() {} unload() {} },
    FuzzySuggestModal: class FuzzySuggestModal {},
  };

  const sandbox = {
    console, Buffer, URL, URLSearchParams, AbortController, AbortSignal,
    setTimeout, clearTimeout, setInterval, clearInterval, TextEncoder, TextDecoder, process,
    document: {
      querySelectorAll: () => [], querySelector: () => null,
      createElement: () => ({ style: {}, setAttribute() {}, appendChild() {}, addEventListener() {} }),
      body: { classList: { add() {}, remove() {} } }, activeElement: null,
      addEventListener() {}, removeEventListener() {},
    },
    window: {
      setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
      addEventListener() {}, removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      navigator: { clipboard: { writeText: async () => {} } },
    },
    navigator: { clipboard: { writeText: async () => {} } },
    module: { exports: {} },
    require(id) {
      if (id === 'obsidian') return obsidian;
      if (id === 'electron' || id === '@electron/remote') return {};
      if (id === './player') return { VIEW_TYPE: 'video-margin-player' };
      if (id.startsWith('./')) {
        const target = path.join(ROOT, id.slice(2));
        return require(target.endsWith('.js') ? target : `${target}.js`);
      }
      return require(id);
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    `${MAIN_SOURCE}\n;globalThis.__VMPlugin = VideoMarginPlugin;`,
    sandbox,
    { filename: 'main.js' },
  );

  const PluginClass = sandbox.__VMPlugin;
  const plugin = new PluginClass();
  plugin.app = {
    vault,
    workspace: {
      getLeavesOfType: () => [],
      getLeaf: () => ({ openFile: async (file) => { plugin.__opened = file.path; } }),
      on: () => ({}),
      containerEl: { ownerDocument: sandbox.document },
      activeLeaf: null,
    },
    metadataCache: { getFileCache: () => ({ frontmatter: {} }) },
  };
  plugin.settings = { noteFolder: 'Video Notes', noteGrouping: 'per-part', noteNameTemplate: '', autoCreateNotes: true };
  plugin.editorFor = () => null;
  plugin.short = (e) => (e instanceof Error ? e.message : String(e));
  plugin.media = {
    noteFileFor: async () => vault.getAbstractFileByPath('课程/电磁场.md'),
  };
  return { plugin, notices, store, created, processed, vault };
}

test('能生成复习卡命令，且卡片落在笔记同目录', async () => {
  const { plugin, created } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  await plugin.makeReviewCards({ view: {} });
  assert.deepEqual(created, ['课程/电磁场 · 复习卡.md'],
    `卡片文件应落在笔记同目录，实得 ${JSON.stringify(created)}`);
});

test('生成的卡片文件能被复习插件识别：牌组标签与分隔符一致', async () => {
  const { plugin, store } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  await plugin.makeReviewCards({ view: {} });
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
  await plugin.makeReviewCards({ view: {} });
  assert.equal(store.get('课程/电磁场.md'), NOTE_BODY, '课程笔记必须一字不动');
});

test('没有可考内容时如实提示，不产出空卡片文件', async () => {
  const { plugin, notices, created } = loadPlugin({ notes: { '课程/空.md': '# 只有标题\n\n手写感想。\n' } });
  plugin.media.noteFileFor = async () => plugin.app.vault.getAbstractFileByPath('课程/空.md');
  await plugin.makeReviewCards({ view: {} });

  assert.deepEqual(created, [], '没有可考内容时不得创建空文件');
  assert.ok(notices.some((n) => /没有找到可复习|知识单元/.test(n)), `必须说清原因，实得：${JSON.stringify(notices)}`);
});

test('重复生成会覆盖而不是追加（同一门课只有一份卡组）', async () => {
  const { plugin, store, processed, created } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  await plugin.makeReviewCards({ view: {} });
  const first = store.get('课程/电磁场 · 复习卡.md');

  await plugin.makeReviewCards({ view: {} });
  const second = store.get('课程/电磁场 · 复习卡.md');

  assert.equal(created.length, 1, '第二次不应创建第二个文件');
  assert.deepEqual(processed, ['课程/电磁场 · 复习卡.md'], '第二次应走覆盖写入');
  assert.equal(second, first, '同一笔记重建出的卡片内容必须稳定（同样的单元 → 同样的卡）');
});

test('打开复习卡：文件不存在时提示先生成，而不是静默失败', async () => {
  const { plugin, notices } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  await plugin.openReviewCards({ view: {} });
  assert.ok(notices.some((n) => /还没有.*复习卡|先.*生成/.test(n)),
    `必须告诉用户下一步做什么，实得：${JSON.stringify(notices)}`);
});

test('打开复习卡：存在时打开文件，并说明调度交给外部插件', async () => {
  const { plugin, notices } = loadPlugin({ notes: { '课程/电磁场.md': NOTE_BODY } });
  await plugin.makeReviewCards({ view: {} });
  await plugin.openReviewCards({ view: {} });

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
