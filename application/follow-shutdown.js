'use strict';

/**
 * Coordinate bounded FollowSession flushes before disposing their shared pipeline.
 *
 * This module only sequences injected lifecycle operations. It returns every flush outcome so the host can report unsaved work.
 *
 * The pipeline must remain available until all sessions finish or reach their own deadline.
 */

async function flushFollowersBeforeDispose({ followers = [], pipeline = null, timeoutMs = 1500 } = {}) {
  const uniqueFollowers = [...new Set(followers)].filter((follow) => follow && typeof follow.flushAndDispose === 'function');
  const settled = await Promise.allSettled(
    uniqueFollowers.map((follow) => follow.flushAndDispose({ timeoutMs })),
  );

  const outcomes = settled.map((result, index) => {
    if (result.status === 'fulfilled') return result.value;
    uniqueFollowers[index].dispose?.();
    return { stalled: true, pending: 1, failed: 1, error: { message: result.reason?.message || String(result.reason) } };
  });

  if (pipeline && typeof pipeline.dispose === 'function') pipeline.dispose();
  return {
    outcomes,
    pending: outcomes.reduce((sum, outcome) => sum + (Number(outcome.pending) || 0), 0),
    failed: outcomes.filter((outcome) => outcome.stalled || outcome.timedOut).length,
  };
}

module.exports = { flushFollowersBeforeDispose };
