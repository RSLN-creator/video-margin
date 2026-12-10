# Issue #125 — 视觉语义选框原型

## 当前基线

- Base branch: `main`
- Base SHA: `aa1142d1c32f0b6da6e6c536d8073110cfdc3a28`
- Scope: isolated prototype; no changes to production pipeline, Prompt references, or model-budget work.

## 本 PR delivers

`ai/visual-semantic-selector.js` is a provider-independent prototype for semantic region selection:
1. Injects a vision-call adapter; no hidden network dependency.
2. Uses target topic + nearby subtitles + existing geometry candidates as context.
3. Supports multiple complementary normalized bounding boxes.
4. Rejects invalid/out-of-frame/oversized/tiny boxes and low-confidence or ambiguous results.
5. Adds a safety margin.
6. Checks each proposed region against the original frame for completeness.
7. Enforces a strict request budget and preserves the geometry fallback on errors, aborts, malformed responses, or uncertainty.

## Important limitation (not an acceptance claim)

This PR does **not** wire the selector into Obsidian's production pipeline and does not claim that semantic selection improves real crop quality. The current test suite uses injected deterministic responses. No real lecture-frame dataset, provider request, latency/token measurement, or human blind scoring was available in this isolated change.

## Required next evaluation

Build a consented, versioned image set (at least 20 frames; at least 5 question+figure pairs) and compare:
- current geometry planner;
- one-shot visual bbox;
- grid/contact-sheet selection;
- geometry + semantic adjudication.

Record required-content coverage, clipped critical symbols, adjacent-content inclusion, semantic ownership, number of boxes, fallback rate, calls, image/token cost, and latency. Human blind review is required for completeness and topic ownership. Only then decide whether to integrate the adapter into `VisualPipelineBridge`.

## Verification

- Tests added: `test/visual-semantic-selector.test.cjs`.
- CI is the execution authority for this PR; report its result before merge.
- No real Vault validation is claimed.
