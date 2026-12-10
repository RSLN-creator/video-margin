# Issue #125 — Semantic selector prototype contract and evaluation boundary

## Baseline

- Main baseline: `aa1142d1c32f0b6da6e6c536d8073110cfdc3a28`.
- This branch is a clean port from the isolated prototype PR onto current main.
- Scope remains isolated: no production pipeline wiring, Prompt edits, model-budget edits, or provider/network implementation.

## Contract corrections in this port

1. **Completeness must be internally consistent.** The original-frame verifier must return `complete: true`, a finite confidence in `[minConfidence, 1]`, and an explicit `missing: []`. Missing, malformed, or non-empty `missing` is a rejection.
2. **Fallback must be explicit.** A non-empty trusted geometry fallback is returned as `fallbackKind: "geometry"`. When none is available, the result explicitly requests `fallbackKind: "full-frame"` and sets `fullFrameFallback: true`; an empty region list is never represented as a successful geometry fallback.
3. **Options cannot disable hard safety limits.** `maxCalls`, `maxRegions`, confidence thresholds, area limits, and safety margins are validated. Non-finite, non-integer, out-of-range, or negative values fail closed before a provider call. Hard maxima are 8 calls, 6 regions, and a 0.1 normalized margin.
4. **Prompt context is bounded by shape and size.** Only allowlisted subtitle and geometry fields are projected; item counts, individual text lengths, aggregate subtitle text, and serialized context are bounded. Arbitrary nested candidate properties are not forwarded.
5. **Every provider attempt is traceable.** An attempt is recorded before awaiting the adapter; success, failure, and abort outcomes are represented. An abort observed after an adapter resolves still prevents accepting the late response.

## Test coverage

The core suite includes regression cases for:
- contradictory completeness responses and missing critical content;
- no-geometry full-frame fallback;
- Infinity, NaN, negative margin, and excessive region/call overrides;
- huge transcript/candidate fields and non-allowlisted nested data;
- provider rejection and abort while the adapter is in flight.

## Explicit limitations

- This remains an isolated provider-independent prototype. It is not wired into `VisualPipelineBridge`.
- Fake deterministic responses validate contracts, not crop quality.
- No real lecture Golden Set, live provider cost/latency measurement, human blind review, or real Obsidian Vault acceptance is claimed.
- The next #125 phase must compare the current geometry baseline, one-shot semantic bbox, contact-sheet/grid selection, and geometry+semantic hybrid on at least 20 real frames, including at least 5 question+figure pairs. Measure completeness, clipped critical details, adjacent-content inclusion, semantic ownership, fallback rate, calls, token/image cost, and latency.

## Merge gate

The PR may merge only after the exact candidate head passes the blocking CI and the final diff is reviewed against current main. Production integration and quality claims remain gated on the real-frame evaluation above.
