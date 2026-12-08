'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { chooseFitStep } = require('../ui/toolbar-layout');

test('toolbar chooses the least compact state that fits the available width', () => {
  const widths = { full: 360, compact: 320, tight: 280, mini: 220, micro: 64 };
  assert.equal(chooseFitStep(372, widths), 'full');
  assert.equal(chooseFitStep(332, widths), 'compact');
  assert.equal(chooseFitStep(292, widths), 'tight');
  assert.equal(chooseFitStep(232, widths), 'mini');
  assert.equal(chooseFitStep(76, widths), 'micro');
});

test('toolbar fit handles narrow and invalid measurements safely', () => {
  assert.equal(chooseFitStep(20, { full: 400 }), 'micro');
  assert.equal(chooseFitStep(340, { full: NaN, compact: 320 }), 'compact');
  assert.equal(chooseFitStep(0, { full: 0 }), 'micro');
});
