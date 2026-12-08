'use strict';

/**
 * F-06 装配测试：设置页不再提供"关掉链路、回到旧做法"的选择。
 *
 * 为什么这组测试必须跑真渲染而不是 grep 源码：
 *   在 issue #1 之前，`main.js` 里同时存在"启用 2.0 链路"这个开关、
 *   和"旧链路写入口已删除"这个事实。用正则断言"源码里没有那串中文"
 *   只能证明文本没了，证明不了设置页不再向用户提供关闭能力——
 *   换一种写法（比如改用按钮）照样能骗过 grep。
 *   所以这里用假 DOM 真跑 `VMSettingTab.display()`，然后检查
 *   **用户实际看到的控件列表**里没有可切换的链路开关。
 *
 * 假 DOM 只实现 Obsidian 设置页真正用到的那几个方法（createEl/createDiv/empty、
 * Setting 的链式 API、toggle/text/dropdown/button 控件）。它不追求完整，
 * 但足够让 `display()` 真跑一遍——漏渲染或抛错都会立刻暴露。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

/* ------------------------------------------------------------------ */
/* 假 DOM                                                              */
/* ------------------------------------------------------------------ */

/** 一个够用的元素：记录子节点、class、文本，支持 Obsidian 的创建/查询习惯。 */
class FakeEl {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.classes = new Set();
    this.text = '';
    this.attrs = Object.create(null);
    this.disabled = false;
    this.onclick = null;
    this.title = '';
    this.placeholder = '';
    this.style = Object.create(null);
  }

  get cls() { return [...this.classes].join(' '); }
  set cls(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }

  addClass(...names) { for (const name of names) this.classes.add(name); return this; }
  hasClass(name) { return this.classes.has(name); }

  empty() { this.children = []; this.text = ''; return this; }

  createEl(tag, opts = {}) {
    const child = new FakeEl(tag);
    if (opts.cls !== undefined) child.cls = opts.cls;
    if (opts.text !== undefined) child.text = String(opts.text);
    if (opts.type) child.attrs.type = opts.type;
    if (opts.href) child.attrs.href = opts.href;
    this.children.push(child);
    return child;
  }

  createDiv(opts = {}) { return this.createEl('div', opts); }
  createSpan(opts = {}) { return this.createEl('span', opts); }

  setText(value) { this.text = String(value); return this; }
  getText() { return this.text; }
  appendChild(child) { this.children.push(child); return child; }

  /** 深度优先收集所有后代里满足条件的元素。 */
  findAll(predicate) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (predicate(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
}

/* ------------------------------------------------------------------ */
/* 假 Setting：只要能被 display() 链式调用即可                          */
/* ------------------------------------------------------------------ */

/**
 * 记录每一条设置项的名字与它挂了什么控件。
 *
 * `kind` 是关键判据：设置页里凡是 `'toggle'` 且名字/描述涉及链路的，
 * 就是 issue 说的"可关闭开关"。这里不预判哪个名字算链路，
 * 而是把整张表交给测试去筛——名字改了也逃不掉。
 */
function makeSettingRecorder(records) {
  return class FakeSetting {
    constructor(containerEl) {
      this.settingEl = new FakeEl('div');
      this.settingEl.addClass('setting-item');
      containerEl.children.push(this.settingEl);
      // Obsidian 真实结构里 descEl / controlEl 是 Setting 自带的容器，
      // 设置页会往 descEl 里塞动态内容（费用估算）。缺了它 display() 就崩。
      this.descEl = this.settingEl.createDiv({ cls: 'setting-item-description' });
      this.controlEl = this.settingEl.createDiv({ cls: 'setting-item-control' });
      this.record = { name: '', desc: '', controls: [], containerEl };
      records.push(this.record);
    }

    setName(name) { this.record.name = String(name); return this; }
    setDesc(desc) {
      this.record.desc = String(desc);
      this.descEl.setText(String(desc));
      return this;
    }

    addToggle(cb) {
      const toggle = {
        value: false,
        setValue(value) { this.value = value; return this; },
        onChange(fn) { this.change = fn; return this; },
      };
      this.record.controls.push({ kind: 'toggle', handle: toggle });
      if (typeof cb === 'function') cb(toggle);
      return this;
    }

    addText(cb) {
      const text = {
        value: '',
        inputEl: new FakeEl('input'),
        setPlaceholder(v) { this.placeholder = v; return this; },
        setValue(v) { this.value = v; return this; },
        onChange(fn) { this.change = fn; return this; },
      };
      this.record.controls.push({ kind: 'text', handle: text });
      if (typeof cb === 'function') cb(text);
      return this;
    }

    addTextArea(cb) {
      const area = {
        value: '',
        inputEl: new FakeEl('textarea'),
        setValue(v) { this.value = v; return this; },
        onChange(fn) { this.change = fn; return this; },
      };
      this.record.controls.push({ kind: 'textarea', handle: area });
      if (typeof cb === 'function') cb(area);
      return this;
    }

    addDropdown(cb) {
      const dropdown = {
        value: '',
        addOption() { return this; },
        setValue(v) { this.value = v; return this; },
        onChange(fn) { this.change = fn; return this; },
      };
      this.record.controls.push({ kind: 'dropdown', handle: dropdown });
      if (typeof cb === 'function') cb(dropdown);
      return this;
    }

    addButton(cb) {
      const button = {
        text: '',
        setButtonText(v) { this.text = String(v); return this; },
        onClick(fn) { this.change = fn; return this; },
      };
      this.record.controls.push({ kind: 'button', handle: button });
      if (typeof cb === 'function') cb(button);
      return this;
    }

    addSlider(cb) {
      const slider = {
        value: 0,
        setLimits() { return this; },
        setValue(v) { this.value = v; return this; },
        setDynamicTooltip() { return this; },
        onChange(fn) { this.change = fn; return this; },
      };
      this.record.controls.push({ kind: 'slider', handle: slider });
      if (typeof cb === 'function') cb(slider);
      return this;
    }
  };
}

/* ------------------------------------------------------------------ */
/* 在沙箱里加载 main.js 并拿到 VMSettingTab                             */
/* ------------------------------------------------------------------ */

/**
 * 把 main.js 当脚本跑进 vm 上下文，再取出设置页类。
 *
 * 为什么整份加载而不是切片：`display()` 里用到 L / PRICING_URL / MODELS 等
 * 十余个模块级绑定，切片重建就得手工补齐这些依赖，补错会得到假绿。
 * 整份加载反而更简单——只要有 obsidian 的假实现和 Node 内置模块即可。
 */
function loadSettingTab() {
  const records = [];
  const notices = [];

  const obsidian = {
    Plugin: class Plugin {},
    PluginSettingTab: class PluginSettingTab {
      constructor(app, plugin) {
        this.app = app;
        this.plugin = plugin;
        this.containerEl = new FakeEl('div');
      }
    },
    Setting: null, // 在 contexts 之后注入：它闭包捕获 records
    Notice: class Notice { constructor(message) { notices.push(String(message)); } },
    MarkdownView: class MarkdownView {},
    MarkdownRenderer: { render: async () => {} },
    Modal: class Modal {},
    Component: class Component {
      registerDomEvent() {}
      register() {}
      load() {}
      unload() {}
    },
    FuzzySuggestModal: class FuzzySuggestModal {},
  };

  const sandbox = {
    // Obsidian 的 main.js 同时跑 Node 与浏览器全局，两套都要给
    console,
    Buffer,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextEncoder,
    TextDecoder,
    process,
    document: {
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: () => new FakeEl(),
      body: { classList: { add() {}, remove() {} } },
      activeElement: null,
      addEventListener() {},
      removeEventListener() {},
    },
    window: {
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
      addEventListener() {},
      removeEventListener() {},
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      navigator: { clipboard: { writeText: async () => {} } },
    },
    navigator: { clipboard: { writeText: async () => {} } },
    module: { exports: {} },
    require(id) {
      if (id === 'obsidian') return obsidian;
      if (id === 'electron' || id === '@electron/remote') return {};
      // player.js 是唯一在模块顶层 require('obsidian') 的本地模块（它要继承 ItemView），
      // 而设置页完全用不到播放器。按最小替身给它，避免把整条 Electron 视图链拖进测试。
      // 解构出来的成员为 undefined 不影响本测试：display() 不碰它们。
      if (id === './player') return { VIEW_TYPE: 'video-margin-player' };
      if (id.startsWith('./')) {
        const rel = id.slice(2);
        const target = path.join(ROOT, rel);
        return require(target.endsWith('.js') ? target : `${target}.js`);
      }
      return require(id);
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  obsidian.Setting = makeSettingRecorder(records);

  // 末尾导出两个类：main.js 默认导出插件类，设置页类不在 module.exports 上
  vm.runInContext(
    `${MAIN_SOURCE}\n;globalThis.__VMSettingTab = VMSettingTab;globalThis.__VMPlugin = VideoMarginPlugin;`,
    sandbox,
    { filename: 'main.js' },
  );

  const SettingTab = sandbox.__VMSettingTab;
  if (typeof SettingTab !== 'function') throw new Error('main.js 里没有 VMSettingTab');
  return { SettingTab, PluginClass: sandbox.__VMPlugin, records, notices, obsidian };
}

/** 造一个够 display() 跑完的插件替身。 */
function makePlugin(overrides = {}) {
  const saved = [];
  const plugin = {
    app: { vault: { getName: () => 'test-vault', configDir: '.obsidian', adapter: {} } },
    settings: {
      pipeline2: true,
      pipeline2RealVault: '',
      pipeline2AllowRealVault: false,
      autoCreateNotes: false,
      linkDailyNotes: false,
      noteFolder: 'Video Notes',
      timestampTemplate: '**{{time}}** {{url}}',
      asrFallback: false,
      withImages: true,
      model: 'deepseek-flash',
      detail: 'high',
      effort: 'none',
      contextEntries: 3,
      useSubtitles: true,
      ttsEnabled: false,
      ttsVoice: 'stella',
      prompt: '',
      style: 'liquid',
      ...(overrides.settings || {}),
    },
    pipelineLink: { kind: 'ready', scope: 'isolated' },
    pipeline2: { dispose() {} },
    usage: Object.create(null),
    sessions: new Map(),
    model: { key: () => 'sk-test' },
    secrets: { encrypted: () => false, available: () => false },
    saveData: async (data) => { saved.push(data); },
    activeFollowCount: () => 0,
    stopAllFollows: () => 0,
    drainPipeline2: async () => {},
    setupPipeline2: async () => {},
    ...(overrides.plugin || {}),
  };
  return { plugin, saved };
}

/** 真跑一遍 display()，返回设置项表与容器。 */
function render(overrides) {
  const { SettingTab, records, notices } = loadSettingTab();
  const { plugin, saved } = makePlugin(overrides);
  // VMSettingTab 的构造签名是 constructor(plugin)（它自己从 plugin 取 app），
  // 多传一个 app 会让 this.plugin 绑成 app —— 那正是第一次跑出来的真实崩溃。
  const tab = new SettingTab(plugin);
  tab.display();
  return { tab, plugin, records, notices, saved, container: tab.containerEl };
}

/* ------------------------------------------------------------------ */
/* 判据                                                                */
/* ------------------------------------------------------------------ */

/** 描述里提到"链路/旧链路/新架构"就属于链路区块的设置项。 */
function mentionsPipeline(record) {
  const text = `${record.name} ${record.desc}`;
  return /链路|旧链路|新架构|2\.0/.test(text);
}

/* ------------------------------------------------------------------ */
/* 用例                                                                */
/* ------------------------------------------------------------------ */

test('设置页不再渲染「可关闭链路」的开关', () => {
  const { records } = render();

  // 1) 整页不存在任何名字带"启用/关闭 + 链路"的开关
  const linkToggles = records.filter((record) => record.controls.some((c) => c.kind === 'toggle')
    && mentionsPipeline(record));
  assert.deepEqual(
    linkToggles.map((r) => r.name),
    [],
    '链路区块里不得再有可切换开关：产品只有一条写入链路，关掉它等于让跟随写不进任何笔记',
  );

  // 2) 旧开关的三段原文都不得出现在用户可见文本里
  const visibleText = collectText(records);
  assert.equal(visibleText.includes('启用 2.0 链路'), false, '不得再出现「启用 2.0 链路」');
  assert.equal(visibleText.includes('关闭时完全走旧链路'), false, '不得再承诺「关闭时完全走旧链路」');
  assert.equal(visibleText.includes('旧链路不受影响'), false, '不得再承诺「旧链路不受影响」');
});

test('链路状态以只读形式呈现，并带真实可用的操作按钮', () => {
  const { container } = render();

  // 只读状态块必须存在，且被明确标成"只读"
  const box = container.findAll((el) => el.hasClass('vm-linkbox'))[0];
  assert.ok(box, '必须有链路状态块');
  const labels = box.findAll((el) => el.hasClass('vm-link-label')).map((el) => el.text);
  assert.deepEqual(labels, ['当前状态（只读）'], '状态块必须自报为只读，而不是可切换');

  // 状态块里不能有 input/checkbox —— 只读就是只读
  const inputs = box.findAll((el) => el.tagName === 'INPUT' || el.hasClass('checkbox-container'));
  assert.deepEqual(inputs, [], '只读状态块里不得出现输入控件');

  // 两个操作按钮必须真挂着回调，而不是纯装饰
  const buttons = box.findAll((el) => el.tagName === 'BUTTON');
  const texts = buttons.map((b) => b.text);
  assert.deepEqual(texts, ['处理待记录片段', '停止跟随'], '操作必须是排空队列与停止跟随');
  for (const button of buttons) {
    assert.equal(typeof button.onclick, 'function', `按钮「${button.text}」必须绑定动作`);
  }
});

test('未授权与装配失败的状态文案不会诱导用户去关开关', () => {
  const unauthorized = render({ plugin: { pipelineLink: { kind: 'unauthorized', detail: '当前库「test-vault」被标记为正式库' } } });
  const unauthorizedText = linkBoxText(unauthorized.container);
  assert.match(unauthorizedText, /未授权/, '未授权必须如实说出来');
  assert.match(unauthorizedText, /不会写|不会自动写入/, '必须说清后果：跟随不会写笔记');
  assert.equal(/关闭|禁用|关掉/.test(unauthorizedText), false, '不得把"关掉链路"作为解决方式');

  const failed = render({ plugin: { pipelineLink: { kind: 'failed', detail: 'boom' } } });
  const failedText = linkBoxText(failed.container);
  assert.match(failedText, /装配失败/, '装配失败必须单独说明');
  assert.match(failedText, /不会写入笔记/, '必须说清后果');
  assert.match(failedText, /boom/, '装配失败必须带上真实原因，不能只说"出错了"');
});

test('排空队列按钮在链路不可用时禁用，而不是点了没反应', () => {
  const ready = render({ plugin: { pipelineLink: { kind: 'ready', scope: 'isolated' } } });
  const drainReady = findButton(ready.container, '处理待记录片段');
  assert.equal(drainReady.disabled, false, '链路就绪时排空必须可用');

  const failed = render({ plugin: { pipelineLink: { kind: 'failed', detail: 'boom' } } });
  const drainFailed = findButton(failed.container, '处理待记录片段');
  assert.equal(drainFailed.disabled, true, '链路不可写时排空按钮必须禁用');
  assert.match(drainFailed.title, /无法处理|链路/, '禁用时必须说明原因');
});

test('停止跟随按钮按真实路数显示，没有跟随时禁用', () => {
  const none = render({ plugin: { activeFollowCount: () => 0 } });
  const idle = findButton(none.container, '停止跟随');
  assert.equal(idle.disabled, true, '没有正在跟随的视频时按钮必须禁用');

  const two = render({ plugin: { activeFollowCount: () => 2 } });
  const busy = findButton(two.container, '停止跟随（2 路）');
  assert.equal(busy.disabled, false, '有跟随在跑时必须可用');
});

/* ------------------------------------------------------------------ */
/* 旧配置升级：pipeline2:false 不弹提示，且链路真的装配起来            */
/* ------------------------------------------------------------------ */

/**
 * 这一组直接跑 `setupPipeline2()`，用真实的 `createPipeline2` 装配层。
 *
 * 为什么不能只断言 `settings.pipeline2 = true` 那一行：
 * issue 要求的不是"把字段改掉"，而是"旧配置升级后跟随仍能写笔记"。
 * 字段改了但装配没跑起来，等于把旧配置用户直接推进无写入口状态。
 * 所以这里断言装配**结果**（pipelineLink 是 ready）与**用户可见后果**
 * （没有弹任何提示）。
 */
function loadPluginForSetup() {
  const { PluginClass, notices } = loadSettingTab();
  if (typeof PluginClass !== 'function') throw new Error('main.js 里没有 VideoMarginPlugin');

  const files = new Map();
  const app = {
    vault: {
      configDir: '.obsidian',
      getName: () => 'isolated-vault',
      adapter: {
        exists: async (p) => files.has(p),
        read: async (p) => files.get(p) ?? '',
        write: async (p, text) => { files.set(p, text); },
        writeBinary: async () => {},
        mkdir: async (p) => { files.set(`${p}/`, null); },
      },
      getAbstractFileByPath: (p) => (files.has(p) ? { path: p } : null),
      read: async (p) => files.get(p) ?? '',
      modify: async (p, text) => { files.set(p, text); },
      getFiles: () => [],
    },
  };

  // 只装 setupPipeline2 真正会碰到的成员：装配层要 getModel，设置页不参与。
  const plugin = new PluginClass();
  plugin.app = app;
  plugin.settings = { pipeline2: false, pipeline2RealVault: '', pipeline2AllowRealVault: false };
  plugin.model = { key: () => 'sk-test', post: async () => ({}) };
  plugin.pipeline2 = null;
  plugin.pipelineLink = { kind: 'pending' };
  plugin.saveData = async (data) => { files.set('data.json', JSON.stringify(data)); };
  return { plugin, notices, files };
}

test('旧配置 pipeline2:false 启动后静默升级并真的装配出链路', async () => {
  const { plugin, notices } = loadPluginForSetup();
  assert.equal(plugin.settings.pipeline2, false, '前置：旧配置确实是 false');

  await plugin.setupPipeline2();

  // 1) 装配层必须真的立起来——否则"升级"只是改了个字段
  assert.ok(plugin.pipeline2, '旧配置升级后链路必须装配成功，跟随才有写入口');
  assert.equal(plugin.pipelineLink.kind, 'ready', '链路状态必须是已就绪');
  assert.equal(plugin.settings.pipeline2, true, '内部装配标志同步为 true，配置与行为一致');

  // 2) 不弹任何提示：这不是用户需要处理的事件
  assert.deepEqual(notices, [], '旧配置升级不得弹任何提示');

  plugin.pipeline2.dispose();
});

test('已经是 true 的配置不会被重复写盘', async () => {
  const { plugin, files } = loadPluginForSetup();
  plugin.settings.pipeline2 = true;
  await plugin.setupPipeline2();
  assert.equal(files.has('data.json'), false, '配置没变时不得写盘');
  plugin.pipeline2.dispose();
});

test('迁移是独立的幂等步骤，不再混在装配流程里', async () => {
  // 为什么单独测：迁移曾经写成 setupPipeline2 里的一段内联 if，
  // 结果是"装配没问题、只是标志没迁移"这种状态无法单独表达或复用。
  // 抽成 migratePipelineFlag() 后它有自己的返回值，也能被单测盯住。
  const { plugin, files } = loadPluginForSetup();

  assert.equal(await plugin.migratePipelineFlag(), true, '读到旧值时必须报告"确实迁移了"');
  assert.equal(plugin.settings.pipeline2, true);
  assert.ok(files.has('data.json'), '迁移必须落盘，否则下次启动又要重来');

  // 第二次调用不能再写盘（幂等）
  files.delete('data.json');
  assert.equal(await plugin.migratePipelineFlag(), false, '已经是 true 时报告"无事可做"');
  assert.equal(files.has('data.json'), false, '不得重复写盘');
});

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

/** 收集设置项表里的全部用户可见文本（名字 + 描述）。 */
function collectText(records) {
  return records.map((record) => `${record.name}\n${record.desc}`).join('\n');
}

/**
 * 收集链路状态块里的全部可见文本。
 *
 * 为什么不复用 collectText：状态块不是 Setting，它直接挂在容器上。
 * 而"用户看到的状态"只可能出现在这一块里——去整页文本里找会让别的
 * 设置项的描述蒙混过关（比如"关闭后只用字幕…"里也有"关闭"）。
 */
function linkBoxText(container) {
  const box = container.findAll((el) => el.hasClass('vm-linkbox'))[0];
  assert.ok(box, '找不到链路状态块');
  const texts = [box.text];
  for (const el of box.findAll(() => true)) if (el.text) texts.push(el.text);
  return texts.join('\n');
}

function findButton(container, text) {
  const button = container.findAll((el) => el.tagName === 'BUTTON' && el.text === text)[0];
  assert.ok(button, `找不到按钮：${text}`);
  return button;
}
