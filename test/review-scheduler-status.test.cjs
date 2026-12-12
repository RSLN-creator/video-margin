'use strict';

/**
 * Review cards are outside the current MVP. Their settings must not remain in
 * the default surface merely because the underlying command code still exists.
 */

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { render } = require('./helpers/settings-sandbox.cjs');

test('MVP settings do not expose review-card or scheduler controls', () => {
  const { container, records } = render();
  const visible = records
    .filter((record) => record.controls.some((control) => control.field))
    .map((record) => `${record.name}\n${record.desc}`)
    .join('\n');
  const descriptions = container
    .findAll((el) => el.hasClass('setting-item-description'))
    .map((el) => el.text)
    .join('\n');
  const text = `${visible}\n${descriptions}`;

  assert.doesNotMatch(text, /复习卡|Spaced Repetition|FSRS|调度算法/);
});
