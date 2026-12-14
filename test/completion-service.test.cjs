'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { reviewDueFrom, localDateString } = require('../domain/completion-policy');

test('reviewDueFrom 按本地日历日递增，跨夏令时不错一天', { skip: process.platform === 'win32' ? false : false }, () => {
  // Use `Intl` to verify that the process timezone actually changes; otherwise fall back to calendar-consistency checks.
  const probe = new Date(2026, 0, 1).getTimezoneOffset();
  const probeSummer = new Date(2026, 6, 1).getTimezoneOffset();
  const hasDst = probe !== probeSummer;

  assert.equal(reviewDueFrom(new Date(2026, 5, 10, 9, 0).getTime(), 0), '2026-06-10', 'days=0 是当天');
  assert.equal(reviewDueFrom(new Date(2026, 5, 10, 9, 0).getTime(), 1), '2026-06-11', '次日按日历日');
  // Month-end and year-end rollover must use `Date#setDate()`, not manual month arithmetic.
  assert.equal(reviewDueFrom(new Date(2026, 11, 31, 23, 30).getTime(), 1), '2027-01-01', '跨年进位');
  assert.equal(reviewDueFrom(new Date(2026, 1, 28, 23, 30).getTime(), 1), '2026-03-01', '非闰年 2 月进位');

  if (!hasDst) return;
  // Spring transition day (starting at 23:30): the previous implementation returned 03-09.
  assert.equal(reviewDueFrom(new Date(2026, 2, 7, 23, 30).getTime(), 1), '2026-03-08', '春季 DST 边界只前进一个日历日');
  // Fall transition day (starting at 00:30): the previous implementation returned 11-01.
  assert.equal(reviewDueFrom(new Date(2026, 10, 1, 0, 30).getTime(), 1), '2026-11-02', '秋季 DST 边界只前进一个日历日');
  // The 1/3/7/14-day schedule must remain correct across the same calendar boundary.
  assert.deepEqual(
    [1, 3, 7, 14].map((d) => reviewDueFrom(new Date(2026, 2, 7, 23, 30).getTime(), d)),
    ['2026-03-08', '2026-03-10', '2026-03-14', '2026-03-21'],
    '复习计划阶梯跨 DST 不错位',
  );
});

test('localDateString 与 reviewDueFrom 对非法输入不产出 NaN 日期', () => {
  assert.match(localDateString(Number.NaN), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(reviewDueFrom(Number.NaN, 1), /^\d{4}-\d{2}-\d{2}$/);
  assert.match(reviewDueFrom(Date.now(), Number.NaN), /^\d{4}-\d{2}-\d{2}$/, 'days 非法时退回 1 天');
});


test('reviewDueFrom 在固定 America/New_York 时区真实跨越 DST 仍按日历日递增', () => {
  const { spawnSync } = require('node:child_process');
  const policyPath = require.resolve('../domain/completion-policy');
  const script = [
    `const { reviewDueFrom } = require(${JSON.stringify(policyPath)});`,
    'const start = (y, m, d, h, min) => new Date(y, m - 1, d, h, min).getTime();',
    'const results = [',
    '  reviewDueFrom(start(2026, 3, 7, 23, 30), 1),',
    '  reviewDueFrom(start(2026, 11, 1, 0, 30), 1),',
    '  ...[1, 3, 7, 14].map((days) => reviewDueFrom(start(2026, 3, 7, 23, 30), days)),',
    '];',
    'process.stdout.write(JSON.stringify(results));',
  ].join('\n');
  const child = spawnSync(process.execPath, ['-e', script], {
    encoding: 'utf8',
    env: { ...process.env, TZ: 'America/New_York' },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [
    '2026-03-08',
    '2026-11-02',
    '2026-03-08',
    '2026-03-10',
    '2026-03-14',
    '2026-03-21',
  ]);
});
