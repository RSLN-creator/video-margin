'use strict';

/** Recording cadence clamped to the active course-flow engine's accepted 5–300s range. */
const DEFAULT_INTERVAL_SECONDS = 45;

function recordInterval(value) {
  return Number.isFinite(value) && value > 0 ? Math.max(5, Math.min(300, Math.round(value))) : DEFAULT_INTERVAL_SECONDS;
}

module.exports = { recordInterval, DEFAULT_INTERVAL_SECONDS };
