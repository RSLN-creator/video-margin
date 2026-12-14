'use strict';

/**
 * Compute toolbar coordinates inside `.vm-toolbar-slot` from the visible video picture.
 *
 * Inputs use viewport pixels; output uses slot-relative pixels. The overlay stays fully
 * inside the slot (6 px margin) and clamps to the picture edges when a pane is very narrow.
 */
function computeOverlayAnchor({ pictureRect, slotRect, barWidth, barHeight, inset = 10, margin = 6 } = {}) {
  const widths = [pictureRect?.width, slotRect?.width, Number(barWidth), Number(barHeight)];
  if (widths.some((value) => !Number.isFinite(Number(value)) || Number(value) <= 0)) return null;
  const pictureLeft = Number(pictureRect.left) - Number(slotRect.left);
  const pictureTop = Number(pictureRect.top) - Number(slotRect.top);
  const pictureWidth = Number(pictureRect.width);
  const pictureHeight = Number(pictureRect.height);
  const slotWidth = Number(slotRect.width);
  const slotHeight = Number(slotRect.height);
  const width = Number(barWidth);
  const height = Number(barHeight);
  if (!Number.isFinite(pictureLeft) || !Number.isFinite(pictureTop)) return null;

  const maxLeft = Math.max(margin, slotWidth - width - margin);
  const maxTop = Math.max(margin, slotHeight - height - margin);
  const desiredLeft = pictureLeft + pictureWidth / 2 - width / 2;
  const desiredTop = pictureTop + Math.min(Math.max(0, inset), Math.max(0, pictureHeight - height));
  return {
    left: Math.round(Math.min(maxLeft, Math.max(margin, desiredLeft))),
    top: Math.round(Math.min(maxTop, Math.max(margin, desiredTop))),
  };
}

module.exports = { computeOverlayAnchor };
