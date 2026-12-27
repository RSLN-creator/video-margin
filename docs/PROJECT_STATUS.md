# Video Margin — Project Status and Acceptance Gate

## Current preview · 2026-12-27

- **Version:** [0.5.0 public preview](../manifest.json) for Obsidian Desktop. The [README](../README.md) is the installation and feature entry point. Knowledge-point drafting remains experimental and off by default.
- **Acceptance:** [#233](https://github.com/RSLN-creator/video-margin/issues/233) is still open. A successful [verification run](https://github.com/RSLN-creator/video-margin/actions/runs/49341010602) for `d0dbdfd3` is not a new real-vault acceptance test. Use a disposable or backed-up vault for that gate.
- **Reading the evidence:** the detailed results below are the 0.4.12 snapshot, not tests rerun on the 0.5.0 build.

## Historical acceptance snapshot · 0.4.12

**Snapshot date:** 2026-12-12 (America/Los_Angeles)  
**Repository:** [RSLN-creator/video-margin](https://github.com/RSLN-creator/video-margin)  
**Reviewed main commit:** `70ad34f0c739e182e41e2b81abc19d4ee38af41f`  
**Plugin version:** `0.4.12`  
**Product gate:** [Issue #233](https://github.com/RSLN-creator/video-margin/issues/233)

> This section records the December 12 baseline. Its version, issue references and test observations describe that snapshot.
>
> **Decision: NOT READY for final human acceptance.** The core follow-to-note path has substantial real-vault evidence, but the final gate remains open. Continue with controlled human acceptance in a disposable or backed-up vault; do not describe this as a fully released product.

## Executive status

| Area | Status | Evidence / remaining work |
| --- | --- | --- |
| Product scope | Frozen to one MVP path | Start follow → capture correct evidence → generate a readable note → append safely. See [MVP scope](mvp-single-track-2026-12-12.md). |
| Settings and UI prerequisite | Complete for the current baseline | Issue #88 closed. Formal-vault screenshot audit recorded 30 panels across light/dark themes and 960/720/520 px widths, with 0 failing panels. |
| Real follow loop | Demonstrated on real Obsidian Desktop | Knowledge and record samples committed successfully; diagnostic and settle-aware driver exist. Long-duration stability still needs human observation. |
| Note quality | Active; not accepted | Issue #117 remains open. Recent prompt changes 3.20.0/3.21.0 need same-input validation beyond the prior 3.19.0 evidence. |
| Cross-domain transfer | Initial matrix demonstrated | STEM, language, humanities, software tutorial, product review, and music/review samples are recorded. Sample count and depth are not equivalent to a full course-level acceptance. |
| Visual evidence | Internal classroom screenshots demonstrated | External licensed-image search/download is not a reliable end-to-end capability yet. |
| User-data preservation | Core append/ownership safeguards exist | Final human checks must include manual edits, handwritten blocks, section boundaries, images, and concurrent edits. |
| Final MVP gate | Open | Issue #233 remains open. Do not infer completion from a green CI run. |
| Whole-note model editing | Post-MVP research | Issue #262 is intentionally separate from the MVP gate; preview/diff and mixed-ownership behavior are not yet accepted. |

## Verified evidence

The following results are recorded in the repository’s real-run manifests, screenshots, and learning log. They are evidence for the stated samples only, not a guarantee for all videos.

- The formal Obsidian vault produced a knowledge-note run with **2/2 committed jobs** and a record-style Switch review with **3/3 committed jobs**.
- The six-domain sample matrix includes STEM, language, humanities, software tutorials, product reviews, and music/reviews. A first music sample exposed cross-video subtitle contamination; the later corrected run recorded 5/5 committed segments.
- A **10.86-minute** STEM run using prompt **3.19.0** recorded 6/6 committed jobs, settled state, 0 failed jobs, 11 level-2/3 headings, and 5 real classroom screenshots.
- A separate **21.87-minute** STEM run recorded 11 committed jobs and settled state. Its earlier prompt version still showed repeated content and weak section hierarchy; it is not proof that the current prompt is already satisfactory.
- The settings baseline audit recorded 30 screenshots and 0 failing panels across its tested viewport/theme matrix.
- The baseline push workflow for the pre-audit main commit completed successfully (GitHub Actions run **49018152332**, workflow `verify`).
- Final review PR [#265](https://github.com/RSLN-creator/video-margin/pull/265) was merged as `70ad34f`; its GitHub Actions run **49085570635** passed all checks: Core 1681/1681, Future 51/51, documentation gate, architecture boundaries, replay-stat consistency, and build.
- Documentation PR [#264](https://github.com/RSLN-creator/video-margin/pull/264) passed a follow-up verification run **49085663640** after the README gained the dynamic test-count command. The initial run failed only because that required command was missing; the corrected run passed.
- Future feature tests are configured as non-blocking diagnostics in the CI workflow.

## Known limitations and unresolved evidence

1. **Latest prompt changes are not yet validated as a stable quality improvement.** Prompt 3.20.0 relaxed image-request constraints; 3.21.0 reduced repetitive “memory point” endings. Compare the same real source and settings against the previous version, then inspect structure, factual accuracy, useful visuals, repetition, and note length.
2. **A prior middle segment failed due to malformed model JSON.** The failure did not corrupt the existing note and was not reproduced in a later 3.19.0 long sample. That is a non-reproduction, not proof of a permanent fix. Re-run a controlled middle-segment failure/recovery case.
3. **External image retrieval is not accepted.** Wikimedia Commons metadata search returned source/author/license information, but actual image download timed out or returned HTTP 403. No asset was written. Keep the integration out of the critical path until search → download → file validation → license verification → note embedding succeeds.
4. **Long-run evidence needs a current-prompt rerun.** The earlier 21.87-minute run used an older prompt and exposed repetition. Run a 20–30-minute knowledge lesson using the current build and verify segment count, settle state, heading hierarchy, repeated explanations, evidence attribution, and note readability.
5. **Preservation needs human review.** Test pre-existing handwritten text, unrelated sections, images, timestamps, concurrent edits, and recovery after an interrupted run. The model-editing experiment in #262 must remain preview-only until its ownership checks are proven.

## Design assessment

The current design direction is sound:

- The model should decide the natural organization of the content from the course plan, complete target-note context, metadata, and current evidence.
- Deterministic code should enforce boundaries that are not negotiable: media identity, evidence provenance, valid time ranges, serialization, safe persistence, append ownership, and protection of user-authored material.
- Heuristics such as repetition detection and quality rubrics should remain diagnostic. They must not silently rewrite, delete, or impose a fixed note template.
- Extra agents, multi-pass critics, fixed note schemas, and additional persistent ledgers should not enter the MVP unless real samples demonstrate a measurable user benefit that outweighs complexity, cost, and latency.

Two concrete correctness issues were corrected in the final review. First, `note/markdown-assembler.js` now shifts the generated heading tree uniformly so the model's parent/child hierarchy is preserved inside the managed note section; headings are clamped at Markdown H6. Second, the real-playback acceptance tools no longer contain machine-specific Obsidian/Vault paths, and the driver now requires an exact absolute Vault path that matches the active Obsidian `FileSystemAdapter.basePath`. These changes are merged in PR #265 (`70ad34f`) and pass CI. The real Obsidian Desktop automation path still requires a human-run check in the intended isolated environment.

## Human acceptance checklist

Use a disposable or backed-up Vault and record the current plugin build hash before the run.

- [ ] Open a Bilibili video inside Obsidian Web Viewer and verify the media identity and subtitle ownership.
- [ ] Run a segment with subtitles, then a segment without subtitles with ASR enabled; verify the generated text matches the correct media interval.
- [ ] Confirm classroom screenshots are genuine captured frames, correctly attributed, useful, and not duplicated.
- [ ] Follow a knowledge lesson for 20–30 minutes using the current prompt; verify exact requested/actual segment count and settled jobs.
- [ ] Follow a record-style video and at least two additional domains; inspect whether the model selects an appropriate form without a forced template.
- [ ] Interrupt/restart a run and verify pending evidence can recover without duplicate writing or silent loss.
- [ ] Edit the destination note during or between segments; verify new output does not overwrite the manual edit.
- [ ] Verify handwritten text, unrelated sections, timestamps, formulas, and image embeds remain intact.
- [ ] Compare the final rendered note with the source video; manually inspect facts, numbers, conditions, formulas, section hierarchy, and repetition.
- [ ] Confirm the generated note is readable after closing the video and can be used for later review.

## Canonical work items

- [#233 — MVP single-track gate](https://github.com/RSLN-creator/video-margin/issues/233): product-wide final acceptance.
- [#117 — MVP note quality](https://github.com/RSLN-creator/video-margin/issues/117): accuracy, structure, evidence, and useful visuals.
- [#262 — Model-led full-note editing and ownership safety](https://github.com/RSLN-creator/video-margin/issues/262): post-MVP research, not a reason to expand the MVP.
- [#88 — Settings and UI baseline](https://github.com/RSLN-creator/video-margin/issues/88): closed prerequisite.

## Source-of-truth policy

Use this file for current status, `docs/mvp-single-track-2026-12-12.md` for product scope, the GitHub Issues above for active work, and dated files under `docs/` for historical evidence. A historical document is not automatically current because it is present in the repository.
