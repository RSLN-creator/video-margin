'use strict';

/**
 * Settings-view sandbox: load ui/settings-tab.js and main.js through the real module system and expose the settings view and plugin classes.
 *
 * Why this helper exists (not merely to share code):
 * A source grep cannot prove that a settings toggle is present in the rendered UI. A label can exist in source while the control is never attached,
 * as happened when allMediaViews() was attached to the wrong object while regex-based tests stayed green. The reliable criterion is to
 * execute display() and inspect the controls that were actually rendered.
 *
 * Loading strategy after issue #19: after the responsibility-based module split, running the entire main.js in a VM is no longer valid;
 * the settings view lives in ui/settings-tab.js and the plugin shell in main.js, and each requires its own dependencies.
 * Use real require and install the Obsidian stub from test/helpers/obsidian-stub.cjs,
 * so the test follows the same module-loading path as production.
 *
 * The fake DOM implements only the APIs used by the Obsidian settings view; missing methods throw immediately instead of being silently ignored.
 */

const fs = require('node:fs');
const path = require('node:path');
const { installObsidianStub, purgeRepoModules } = require('./obsidian-stub.cjs');

const ROOT = path.join(__dirname, '..', '..');
const MAIN_SOURCE = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

/** Minimal element implementation that records children, classes, and text while supporting Obsidian's creation and query patterns. */
class FakeEl {
  constructor(tag = 'div') {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.classes = new Set();
    this.text = '';
    this.attrs = Object.create(null);
    this.disabled = false;
    this.onclick = null;
    this.onkeydown = null;
    this.focused = false;
    this.tabIndex = 0;
    this.hidden = false;
    this.id = '';
    this.title = '';
    this.placeholder = '';
    this.style = Object.create(null);
  }

  get cls() { return [...this.classes].join(' '); }
  set cls(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }

  /**
   * Match real DOM behavior: combine the element's own text with text from all descendants.
   *
   * This is required because tab buttons have no direct text after icons are added; the label is rendered inside a child span.
   * A stub that implements only text would make button.textContent remain undefined,
   * causing assertions about topic names to receive empty strings. That would be a stub defect, not a product defect.
   */
  get textContent() {
    const self = this.text || '';
    const kids = this.children.map((child) => child.textContent || '').join('');
    return self + kids;
  }

  set textContent(value) {
    this.text = String(value ?? '');
    this.children = [];
  }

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
  setAttribute(name, value) { this.attrs[name] = String(value); return this; }
  getAttribute(name) { return this.attrs[name] ?? null; }
  focus() { this.focused = true; }
  click() { this.onclick?.({ preventDefault() {} }); }
  appendChild(child) { this.children.push(child); return child; }

  /** Collect all matching descendants using depth-first traversal. */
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

/**
 * Fake Setting implementation that records each setting's name, description, and attached control.
 *
 * The source of control.field: the settings view calls toggle.setValue(this.plugin.settings.visualAssets),
 * which does not identify the setting field to this recorder. Wrap settings in a Proxy to record property reads
 * and use the property read during the callback as the field bound to that control.
 * This is more reliable than inferring fields from localized setting titles: titles may change, but bindings must not.
 */
function makeSettingRecorder(records, state) {
  /** Run a setting callback and return the field name it reads from settings. */
  const track = (cb) => {
    state.lastRead = null;
    if (typeof cb === 'function') cb(state.pendingControl);
    return state.lastRead;
  };
  return class FakeSetting {
    constructor(containerEl) {
      this.settingEl = new FakeEl('div');
      this.settingEl.addClass('setting-item');
      containerEl.children.push(this.settingEl);
      // In Obsidian, descEl and controlEl are containers provided by Setting itself.
      // The settings view inserts dynamic content (cost estimates and visual status) into descEl; display() fails if it is missing.
      this.descEl = this.settingEl.createDiv({ cls: 'setting-item-description' });
      this.controlEl = this.settingEl.createDiv({ cls: 'setting-item-control' });
      this.record = { name: '', desc: '', controls: [], containerEl };
      records.push(this.record);
      this.current = this.record;
    }

    setName(name) { this.current.name = String(name); return this; }
    setClass(cls) { this.settingEl.addClass(String(cls)); return this; }
    setDesc(desc) {
      this.current.desc = String(desc);
      this.descEl.setText(String(desc));
      return this;
    }

    /** Shared control setup: create the control, register it, run its callback, and record the field binding. */
    bind(kind, control, cb) {
      this.current.controls.push(control);
      state.pendingControl = control;
      const field = track(cb);
      if (field) control.field = field;
      return this;
    }

    addToggle(cb) {
      const control = {
        kind: 'toggle',
        value: false,
        setValue(value) { this.value = value; return this; },
        onChange(fn) { this.onChange = fn; return this; },
      };
      return this.bind('toggle', control, cb);
    }

    addText(cb) {
      const control = {
        kind: 'text',
        value: '',
        inputEl: new FakeEl('input'),
        getValue() { return this.value; },
        setPlaceholder(v) { this.placeholder = v; return this; },
        setValue(v) { this.value = v; return this; },
        onChange(fn) { this.onChange = fn; return this; },
      };
      return this.bind('text', control, cb);
    }

    addTextArea(cb) {
      const control = {
        kind: 'textarea',
        value: '',
        inputEl: new FakeEl('textarea'),
        getValue() { return this.value; },
        setValue(v) { this.value = v; return this; },
        onChange(fn) { this.onChange = fn; return this; },
      };
      return this.bind('textarea', control, cb);
    }

    addDropdown(cb) {
      const control = {
        kind: 'dropdown',
        value: '',
        options: [],
        addOption(value, label) { this.options.push([value, label]); return this; },
        setValue(v) { this.value = v; return this; },
        onChange(fn) { this.onChange = fn; return this; },
      };
      return this.bind('dropdown', control, cb);
    }

    addButton(cb) {
      const control = {
        kind: 'button',
        text: '',
        disabled: false,
        title: '',
        setButtonText(v) { this.text = String(v); return this; },
        setDisabled(v) { this.disabled = Boolean(v); return this; },
        setTooltip(v) { this.title = String(v); return this; },
        onClick(fn) { this.onClick = fn; this.onclick = fn; return this; },
      };
      return this.bind('button', control, cb);
    }

    addSlider(cb) {
      const control = {
        kind: 'slider',
        value: 0,
        setLimits() { return this; },
        setValue(v) { this.value = v; return this; },
        setDynamicTooltip() { return this; },
        onChange(fn) { this.onChange = fn; return this; },
      };
      return this.bind('slider', control, cb);
    }
  };
}

/**
 * Load the settings-view class and plugin class.
 *
 * Return both classes together because settings-view display() reads plugin.settings
 * and calls plugin.saveData, both of which are defined by the plugin shell. Loading the classes separately would force the test
 * to create another look-alike stub, which is a common source of false-green tests.
 */
function loadSettingTab() {
  const records = [];
  const notices = [];
  /**
   * Recorder state: pendingControl is the control currently being assembled, and lastRead is
   * the settings field read while its callback runs. Together they identify the field bound to the setting.
   */
  const state = { lastRead: null, pendingControl: null };

  const Setting = makeSettingRecorder(records, state);
  const uninstall = installObsidianStub({
    Setting,
    Notice: class Notice { constructor(message) { notices.push(String(message)); } },
    __notices: () => notices,
  });
  purgeRepoModules(ROOT);

  const PluginClass = require(path.join(ROOT, 'main.js'));
  const { VMSettingTab: SettingTab } = require(path.join(ROOT, 'ui', 'settings-tab.js'));

  if (typeof SettingTab !== 'function') throw new Error('ui/settings-tab.js 里没有 VMSettingTab');
  return { SettingTab, PluginClass, records, notices, state, uninstall, obsidian: null, sandbox: null };
}

/** Create a plugin stub with the members required for display() to complete. */
function makePlugin(overrides = {}, state = null) {
  const saved = [];
  const baseSettings = {
    pipeline2: true,
    pipeline2RealVault: '',
    pipeline2AllowRealVault: false,
    autoCreateNotes: false,
    linkDailyNotes: false,
    noteFolder: 'Video Notes',
    noteNameTemplate: '',
    noteGrouping: 'per-part',
    timestampTemplate: '**{{time}}** {{url}}',
    asrFallback: false,
    withImages: true,
    model: 'deepseek-flash',
    detail: 'high',
    effort: 'none',
    outputLanguage: 'zh-CN',
    contextEntries: 3,
    useSubtitles: true,
    ttsEnabled: false,
    ttsVoice: 'stella',
    prompt: '',
    style: 'liquid',
    visualAssets: false,
    visualMaxAttempts: 3,
    visualGridWidth: 640,
    imageSearchText: false,
    imageSearchByImage: false,
    imageSearchPersonalStudy: false,
    ...(overrides.settings || {}),
  };
  // Wrap settings in a Proxy only to record which field is read while a control is assembled;
  // preserve ordinary object semantics: get returns the original value and set writes through to the original object.
  const settings = state
    ? new Proxy(baseSettings, {
      get(target, key) {
        if (typeof key === 'string' && state.lastRead === null && state.pendingControl) state.lastRead = key;
        return target[key];
      },
    })
    : baseSettings;
  const plugin = {
    app: { vault: { getName: () => 'test-vault', configDir: '.obsidian', adapter: {} } },
    settings,
    pipelineLink: { kind: 'ready', scope: 'unmarked' },
    pipeline2: { dispose() {} },
    usage: Object.create(null),
    sessions: new Map(),
    model: { key: () => 'sk-test' },
    secrets: { available: () => false, encrypted: () => false, storageKind: () => 'settings' },
    saveData: async (data) => { saved.push(data); },
    activeFollowCount: () => 0,
    stopAllFollows: () => 0,
    drainPipeline2: async () => {},
    setupPipeline2: async () => {},
    ...(overrides.plugin || {}),
  };
  return { plugin, saved };
}

/** Execute display() and return the rendered setting rows and containers. */
function render(overrides) {
  const { SettingTab, records, notices, obsidian, state, uninstall } = loadSettingTab();
  const { plugin, saved } = makePlugin(overrides, state);
  // VMSettingTab takes constructor(plugin) and reads app from the plugin instance itself;
  // passing app as a second argument would make this.plugin refer to app, reproducing the real constructor crash found earlier.
  const tab = new SettingTab(plugin);
  tab.display();
  return { tab, plugin, records, notices, saved, obsidian, container: tab.containerEl, uninstall };
}

module.exports = { FakeEl, makeSettingRecorder, loadSettingTab, makePlugin, render, ROOT };
