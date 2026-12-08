'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { loadSettingTab } = require('./helpers/settings-sandbox.cjs');

test('zero-width host selects micro without caching hidden measurements', () => {
  const { PluginClass } = loadSettingTab();
  const widths = { full: 360, compact: 320, tight: 280, mini: 220, micro: 64 };
  let hostWidth = 0;
  let measurements = 0;
  const bar = {
    dataset: { fit: 'full' },
    parentElement: {
      get clientWidth() { return hostWidth; },
      getBoundingClientRect: () => ({ width: hostWidth }),
    },
    get offsetWidth() {
      measurements += 1;
      return widths[this.dataset.fit];
    },
    get scrollWidth() {
      measurements += 1;
      return widths[this.dataset.fit];
    },
  };
  const session = { bar, fitWidths: null, fit: 'full' };

  PluginClass.prototype.fitBar.call({}, session);

  assert.equal(bar.dataset.fit, 'micro');
  assert.equal(session.fit, 'micro');
  assert.equal(session.fitWidths, null);
  assert.equal(measurements, 0, 'a hidden host must not seed the cache with zero-width measurements');

  hostWidth = 300;
  PluginClass.prototype.fitBar.call({}, session);

  assert.equal(session.fit, 'tight');
  assert.deepEqual({ ...session.fitWidths }, widths);
  assert.equal(measurements, 10, 'measure each of the five fit states once, then cache');
});
