'use strict';

/**
 * Node 测试用的 `obsidian` 替身。
 *
 * 为什么需要（Issue #19）：插件代码按职责拆成模块后，测试要能 `require('../ui/settings-tab')`
 * 这样**真实模块**。而 Obsidian 只在 Electron 里存在，Node 里没有这个包——
 * 于是任何间接 `require('obsidian')` 都会把测试炸掉，逼着大家回头去"读源码文本"。
 * 这里用 `Module._load` 钩子把 `obsidian` 解析成替身，真实模块就能原样加载。
 *
 * 设计原则：替身只提供**方法签名**，不模拟行为。
 * 需要断言行为的地方（例如设置页真的挂上了控件）由调用方注入自己的录制器，
 * 见 `installObsidianStub({ Setting })`。缺方法会立刻抛错，而不是静默放过。
 */

const Module = require('node:module');

/** 一个足够宽的空实现：不吞调用，也不假装有效果。 */
function noop() {}

/** 基类：只记录构造参数，其余交给调用方按需覆写。 */
class StubBase {
  constructor() {
    this.app = {};
  }
}

function makeStub(overrides = {}) {
  class Modal extends StubBase {
    constructor(app) { super(); this.app = app; this.contentEl = overrides.__el?.() ?? makeEl(); }
    open() { this.onOpen?.(); }
    close() { this.onClose?.(); }
    setTitle() { return this; }
  }
  class Component {
    registerDomEvent() { return this; }
    register() { return this; }
    load() { return this; }
    unload() { return this; }
    addChild(c) { return c; }
  }
  class ItemView extends Component {
    constructor(leaf) { super(); this.leaf = leaf; this.app = {}; this.containerEl = makeEl(); this.contentEl = makeEl(); }
    getViewType() { return 'stub-view'; }
    getDisplayText() { return 'stub'; }
    getIcon() { return 'file'; }
    async onOpen() {}
    async onClose() {}
  }
  class Plugin extends Component {
    constructor() { super(); this.app = {}; }
    registerView() { return this; }
    registerEvent() { return this; }
    registerInterval() { return this; }
    register() { return this; }
    addSettingTab() { return this; }
    addCommand() { return this; }
    addRibbonIcon() { return this; }
    registerObsidianProtocolHandler() { return this; }
    async loadData() { return null; }
    async saveData() {}
  }
  class PluginSettingTab extends StubBase {
    constructor(app, plugin) {
      super();
      this.app = app;
      this.plugin = plugin;
      this.containerEl = makeEl();
    }
    display() {}
  }
  class Setting {
    constructor(containerEl) { this.settingEl = makeEl(); this.containerEl = containerEl; }
    setName() { return this; }
    setDesc() { return this; }
    addToggle() { return this; }
    addText() { return this; }
    addTextArea() { return this; }
    addDropdown() { return this; }
    addButton() { return this; }
    addSlider() { return this; }
    addExtraButton() { return this; }
  }
  class Notice {
    constructor(message) { (overrides.__notices?.() || []).push(String(message)); }
  }
  class MarkdownView { constructor() { this.file = null; } getMode() { return 'source'; } }

  return {
    Plugin,
    PluginSettingTab,
    Setting,
    Notice,
    MarkdownView,
    MarkdownRenderer: { render: async () => {} },
    Modal,
    Component,
    ItemView,
    FuzzySuggestModal: class FuzzySuggestModal extends StubBase {},
    SuggestModal: class SuggestModal extends StubBase {
      setPlaceholder() { return this; }
    },
    TFile: class TFile {},
    TFolder: class TFolder {},
    setIcon: noop,
    Platform: { isDesktopApp: true, isMobileApp: false },
    normalizePath: (p) => String(p),
    requestUrl: async () => { throw new Error('测试环境不发起真实网络请求'); },
    ...overrides,
  };
}

/** 一个够用的假元素：记录子节点、class、文本。 */
function makeEl(tag = 'div') {
  const el = {
    tagName: String(tag).toUpperCase(),
    children: [],
    classes: new Set(),
    text: '',
    attrs: Object.create(null),
    style: Object.create(null),
    dataset: Object.create(null),
    disabled: false,
    onclick: null,
    onkeydown: null,
    focused: false,
    focus() { this.focused = true; },
    click() { this.onclick?.({ preventDefault() {} }); },
    title: '',
    placeholder: '',
    tabIndex: 0,
    createEl(t, opts = {}) {
      const child = makeEl(t);
      if (opts.cls) child.cls = opts.cls;
      if (opts.text !== undefined) child.text = String(opts.text);
      this.children.push(child);
      return child;
    },
    createDiv(opts = {}) { return this.createEl('div', opts); },
    createSpan(opts = {}) { return this.createEl('span', opts); },
    setText(v) { this.text = String(v); return this; },
    getText() { return this.text; },
    addClass(...names) { for (const n of names) this.classes.add(n); return this; },
    removeClass(...names) { for (const n of names) this.classes.delete(n); return this; },
    hasClass(name) { return this.classes.has(name); },
    empty() { this.children = []; this.text = ''; return this; },
    appendChild(c) { this.children.push(c); return c; },
    prepend(c) { this.children.unshift(c); return c; },
    append(...kids) { this.children.push(...kids); return this; },
    remove() {},
    setAttribute(k, v) { this.attrs[k] = v; },
    getAttribute(k) { return this.attrs[k]; },
    removeAttribute(k) { delete this.attrs[k]; },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
    get isConnected() { return true; },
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
    },
  };
  Object.defineProperty(el, 'cls', {
    get() { return [...el.classes].join(' '); },
    set(v) { el.classes = new Set(String(v).split(/\s+/).filter(Boolean)); },
  });
  return el;
}

let installed = false;
let originalLoad = null;

/**
 * 安装替身。
 * @param {object} overrides 覆盖替身里的某个类（例如注入设置页录制器）
 * @returns {() => void} 卸载函数
 */
function installObsidianStub(overrides = {}) {
  const stub = makeStub(overrides);
  const load = Module._load;
  originalLoad = load;
  Module._load = function patched(request, parent, isMain) {
    if (request === 'obsidian') return stub;
    if (request === 'electron' || request === '@electron/remote') return {};
    return load.call(this, request, parent, isMain);
  };
  installed = true;
  return function uninstall() {
    Module._load = originalLoad;
    installed = false;
  };
}

/** 从 require 缓存里清掉本仓库模块，让下一次 require 拿到干净实例。 */
function purgeRepoModules(root) {
  const prefix = String(root).toLowerCase();
  for (const key of Object.keys(require.cache)) {
    if (key.toLowerCase().startsWith(prefix)) delete require.cache[key];
  }
}

/**
 * 临时提供全局 `document` / `window`。
 *
 * 为什么需要：插件的 `onunload()` 会清掉自己挂到 DOM 上的面板
 * （`document.querySelectorAll('.vm-panel')`）。在 Obsidian 里那是真实存在的，
 * 在 Node 里没有——于是一个"卸载时不该拆别人的叶子"的行为测试，
 * 会因为缺 DOM 而测不成。这里只补最小形状，并在回调结束后原样还原，
 * 不把假的 DOM 泄漏给其他测试文件。
 */
function withGlobalDom(fn) {
  const hadDocument = Object.prototype.hasOwnProperty.call(globalThis, 'document');
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
  const prevDocument = globalThis.document;
  const prevWindow = globalThis.window;
  const doc = {
    querySelectorAll: () => [],
    querySelector: () => null,
    createElement: () => makeEl(),
    body: { classList: { add() {}, remove() {}, contains: () => false } },
    activeElement: null,
    addEventListener() {},
    removeEventListener() {},
    ownerDocument: null,
  };
  doc.ownerDocument = doc;
  globalThis.document = doc;
  globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), addEventListener() {}, removeEventListener() {} };
  try {
    return fn();
  } finally {
    if (hadDocument) globalThis.document = prevDocument; else delete globalThis.document;
    if (hadWindow) globalThis.window = prevWindow; else delete globalThis.window;
  }
}

module.exports = {
  makeStub,
  makeEl,
  installObsidianStub,
  purgeRepoModules,
  withGlobalDom,
  isInstalled: () => installed,
};
