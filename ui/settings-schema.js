'use strict';

/**
 * Settings defaults consumed by the active course-flow plugin.
 *
 * Only keys copied by main.js on load belong here. Retired pipeline, visual,
 * ASR-fallback, TTS and custom-prompt fields were intentionally removed during
 * the single-pipeline migration; keeping them here made dead controls look valid.
 */

const { recordInterval } = require('../domain/record-interval');

const STYLES = [
  { id: 'liquid', label: '液态玻璃' },
  { id: 'solid', label: '纯色' },
];

const DEFAULTS = {
  pipeline2RealVault: '',
  pipeline2AllowRealVault: false,
  recordIntervalSec: recordInterval(),
  courseFlowSmartPacing: true,
  courseFlowShowDraft: true,
  courseFlowAutoFinalize: true,
  courseFlowSoftCap: 0,
  model: 'deepseek-flash',
  noteFolder: 'Video Notes',
  noteBindings: {},
  style: 'liquid',
  noteHeading: '## 随堂笔记',
  useSubtitles: true,
  asrFallback: true,
  autoCreateNotes: true,
  noteNameTemplate: '',
  noteGrouping: 'per-part',
  collapseAfterSec: 5,
  collapseMode: 'status',
  showTimeline: true,
  apiKey: '',
};

module.exports = { DEFAULTS, STYLES };
