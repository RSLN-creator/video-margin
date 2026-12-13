# Documentation Index

This directory contains current product guidance, technical contracts, validation evidence, and historical experiments. Use [Project Status](PROJECT_STATUS.md) first; do not infer current readiness from the newest experiment file alone.

## Current and canonical documents

| Document | Purpose | Status |
| --- | --- | --- |
| [Project Status](PROJECT_STATUS.md) | Current state, evidence, known limitations, and human acceptance checklist | Canonical status snapshot |
| [MVP Single Track](mvp-single-track-2026-12-12.md) | Product goal, in-scope path, backlog boundaries, and iteration policy | Current product scope |
| [MVP Learning Log](mvp-learning-log.md) | Cross-cycle decisions, real-run observations, prompt changes, and unresolved results | Living evidence log |
| [Settings MVP Baseline](settings-mvp-baseline-2026-12-12.md) | Five-tab settings layout and formal-vault responsive audit | Completed prerequisite evidence |
| [Learning Note Quality Spec](LEARNING_NOTE_QUALITY_SPEC.md) | Writing goals and human/automated quality boundaries | Quality reference |
| [Paired Evaluation Protocol](quality/PAIRED_EVALUATION.md) | Reproducible blinded comparison protocol | Evaluation method; not a quality result |
| [Test Inventory](test-inventory.md) | Test suite ownership and execution inventory | Maintenance reference |

## Real-use and product validation

- [Real Follow Acceptance](real-follow-acceptance/README.md): real Obsidian runs, notes, screenshots, and follow-loop observations.
- [Knowledge Lesson — Three Segments](real-follow-acceptance/knowledge-live-3segments.md): a bounded real-vault knowledge-video run.
- [Current follow blocker history](real-follow-acceptance/BLOCKED-follow-automation.md): original blocker and later resolution; read the dated status at the top before the historical details.
- [Segment Boundary Evidence](segment-boundary-evidence-2026-12-11.md): observed segment transitions and limits.
- [Coverage Audit](coverage-audit-2026-12-11.md): ledger-to-note reconciliation evidence.
- [Writing Density](writing-density-2026-12-11.md): descriptive measurements; not an automatic quality verdict.
- [Visual Contract Alignment](visual-contract-alignment-2026-12-11.md): request and embedding contract evidence.
- [Visual Selection](visual-selection-2026-12-11.md): frame selection observations.
- [Near-Duplicate Frames](near-duplicate-frames-2026-12-11.md): image similarity and merge experiments.

## Experiment records

### Prompt and note-quality comparisons

[GPT comparison rounds](gpt-compare/) contain dated inputs, outputs, screenshots, and judgments. Each round is a historical experiment, not a production guarantee. The paired-evaluation protocol explains what can and cannot be concluded from constructed samples and human reviews.

### Earlier staged validation

The following files preserve the earlier development sequence. They are useful for tracing decisions and regressions, but current status belongs in [Project Status](PROJECT_STATUS.md):

- [Q0 baseline audit](q0-baseline-audit-2026-12-08.md)
- [Q0–Q4 remediation](q0-q4-remediation-2026-12-08.md)
- [Q1 teaching rewrite](q1-teaching-rewrite.md)
- [Q2 visual extraction](q2-visual-extraction.md)
- [Q3 external images](q3-external-image.md)
- [Q4 independent review](q4-independent-review.md)
- [Q4 visual integration](q4-visual-integration.md)
- [S6 runtime closure](s6-runtime-closure-2026-12-08.md)
- [Branch consolidation — Dec 11](branch-consolidation-2026-12-11.md)
- [Branch consolidation — Dec 12](branch-consolidation-2026-12-12.md)

## Archive and maintenance rule

Keep historical evidence dated and preserve failed experiments and reversals. Do not rewrite a failed run as a success. When a new result supersedes an old one, add a dated follow-up and link both results. Keep current product claims in the README and Project Status page; keep implementation details in the technical contracts; keep raw evidence in the relevant dated experiment directory.
