'use strict';

// Normalized luma block thresholds. Keep these together for classroom calibration.
const CHANGED_BLOCK_DELTA = 16;
// The logic-algebra lesson at 01:03 changed 10.8% of blocks and stayed stable.
const CHANGED_AREA = 0.10;
const CANDIDATE_AREA = 0.07;
const LONG_PAGE_SECONDS = 180;

function changedArea(a, b) {
  if (!a?.length || a.length !== b?.length) return 0;
  let changed = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (Math.abs(a[i] - b[i]) >= CHANGED_BLOCK_DELTA) changed += 1;
  }
  return changed / a.length;
}

class SceneTracker {
  reset() {
    this.page = null;
    this.candidate = null;
  }

  begin(frame) {
    this.page = { first: frame, last: frame, reference: frame.feature, middle: null, middleScore: 0 };
  }

  observe(frame) {
    if (!this.page) {
      this.begin(frame);
      return null;
    }
    const score = changedArea(this.page.reference, frame.feature);
    if (score < CHANGED_AREA) {
      if (score > this.page.middleScore && this.page.last !== this.page.first) {
        this.page.middle = frame;
        this.page.middleScore = score;
      }
      this.page.last = frame;
      this.candidate = null;
      return null;
    }
    if (!this.candidate || changedArea(this.candidate.feature, frame.feature) >= CANDIDATE_AREA) {
      this.candidate = frame;
      return null;
    }
    const previous = this.page;
    this.begin(this.candidate);
    this.page.last = frame;
    this.candidate = null;
    return previous;
  }

  settle() {
    const previous = this.page;
    this.reset();
    return previous;
  }
}

module.exports = { SceneTracker, changedArea, LONG_PAGE_SECONDS };
