'use strict';

const FIT_STEPS = Object.freeze(['full', 'compact', 'tight', 'mini', 'micro']);

function chooseFitStep(availableWidth, measuredWidths, gutter = 12) {
  const available = Number(availableWidth);
  if (!Number.isFinite(available) || available <= 0) return 'micro';
  const budget = Math.max(0, available - Math.max(0, Number(gutter) || 0));
  for (const step of FIT_STEPS) {
    const width = Number(measuredWidths?.[step]);
    if (Number.isFinite(width) && width <= budget) return step;
  }
  return 'micro';
}

module.exports = { FIT_STEPS, chooseFitStep };
