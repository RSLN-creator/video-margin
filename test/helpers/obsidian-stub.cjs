'use strict';

/**
 * A test stub for `obsidian` in Node.
 *
 * Why this is needed (Issue #19): after splitting the plugin by responsibility, tests must load the v2 settings module through the real module system.
 * and load the **real module**. Obsidian exists only inside Electron; the package is unavailable in Node.
 * Any indirect `require('obsidian')` would therefore crash the test and force tests back to inspecting source text.
 * This stub intercepts `Module._load` and resolves `obsidian` to a test double, allowing the real modules to load unchanged.
 *
 * Design principle: the stub provides **method signatures only**; it does not simulate behavior.
 * Callers inject their own recorders when they need to assert behavior, such as whether the settings page actually attaches controls.
 * See `installObsidianStub({ Setting })`. Missing methods throw immediately instead of being silently ignored.
 */

const Module = require('node:module');

/** A permissive no-op that neither swallows calls nor pretends to produce effects. */
function noop() {}

/** Base class that records constructor arguments and leaves other behavior to caller overrides. */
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

/** A minimal mock element that records children, classes, and text. */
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
 * Install the stub.
 * @param {object} overrides Override a stub class, for example to inject a settings-page recorder.
 * @returns {() => void} A function that uninstalls the stub.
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

/** Remove repository modules from the `require` cache so the next load gets a clean instance. */
function purgeRepoModules(root) {
  const prefix = String(root).toLowerCase();
  for (const key of Object.keys(require.cache)) {
    if (key.toLowerCase().startsWith(prefix)) delete require.cache[key];
  }
}

/**
 * Temporarily provide global `document` and `window` objects.
 *
 * Why this is needed: the plugin's `onunload()` removes panels that it attached to the DOM
 * (using `document.querySelectorAll('.vm-panel')`). These elements exist in Obsidian,
 * but not in Node. A behavior test ensuring that unload does not remove another plugin's leaf
 * would otherwise fail because the DOM is missing. Provide only the minimal DOM shape and restore the globals after the callback,
 * preventing the fake DOM from leaking into other test files.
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
