# Semantic timeline

## When it helps

Use when the user's goal benefits from navigating meaningful events, learning units, experimental stages, claims or musical sections by source time. Node boundaries come from semantic changes in the material, not fixed intervals.

## Example shape

- **Problem introduced** — use the verified source-time link supplied with the evidence.
- **Governing relation derived** — link to the first evidence that establishes the derivation.
- **Result interpreted** — link to the evidence where the meaning or condition is explained.

A product implementation should render these as a navigable horizontal timeline. The model should identify the meaningful learning units and their evidence ranges; the application supplies verified clickable source-time links. Do not invent timestamps, BVID/P/CID values, URLs or player routes.

## Quality checks

- Every time range must come from captured evidence or verified media metadata.
- Nodes correspond to meaningful semantic units, not fixed periodic samples.
- Preserve overlapping/continuing topics where the evidence calls for them.
- The note should remain useful even when a player embed is unavailable.
- Prefer fewer meaningful nodes over a dense row of mechanically sampled timestamps.