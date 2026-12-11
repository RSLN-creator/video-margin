# Freeze Cleanup Audit · 2026-12-11

## Baseline

- Repository: `RSLN-creator/video-margin`
- Candidate branch: `work/freeze-cleanup`
- Source: `origin/main`
- Main SHA: `1e345120c390501c0403e145a7c614eb3ba1779e`
- Current open PR at audit time: #90 only; it is Draft, based on an obsolete main, and conflicts with current main.
- No source changes from the dirty `work/ui-global-pass2` checkout were copied into this branch.

## Decisions

| Item | Decision | Evidence / reason |
| --- | --- | --- |
| `main` | Keep as the only product baseline | Current remote default branch and latest merged CI baseline |
| `BUILD.json` | Keep | `build.cjs` writes it and `tools/verify-deploy.cjs` consumes it |
| Root legacy modules | Keep during freeze | Runtime, tests, build, or architecture documents still reference them; migration would enlarge regression scope |
| `_cut-preview.txt` | Remove | Temporary code excerpt; no runtime, test, build, or documentation reference found |
| `_diag/` and `_work/` | Preserve and classify | They contain tracked evidence and diagnostics; bulk deletion is not justified by names alone |
| PR #90 | Freeze as historical and close | Mixed 72-commit / 81-file stale stack; current main already contains selected replacements |
| Remote branches | Delete only strict zero-ahead merged refs; preserve all ambiguous refs | Verified merged PR, zero commits ahead of current main, no open PR head, and no checked-out worktree |

## Branch inventory

- `_work/branch-inventory.csv`: all fetched remote refs, latest commit and direct ancestry result.
- `_work/branch-inventory-with-pr.csv`: remote refs joined with PR state and worktree occupancy.
- `_work/merged-branch-cleanup-candidates.csv`: merged PR branch candidates after excluding `main`, open PR heads, and checked-out branches.

The candidate CSV is a review queue, not deletion authorization. `MergedIntoMain=False` does not mean the work is valuable; it reflects squash-merge topology and requires patch/content comparison.

## Freeze boundary

During the stability period, new changes are limited to defects that block the minimum Follow loop, threaten note/evidence integrity, prevent recovery, or prevent reproducible acceptance. New review-card, visual, architecture migration, prompt-framework, and performance features remain backlog work until separately reactivated.

## Verification status

This report records repository governance and cleanup decisions. It does not claim real-course or real-Obsidian acceptance. That remains a separate evidence gate under #37 and #40.
## Remote branch cleanup execution

- Deleted 25 remote branches only after confirming a merged PR, zero commits ahead of current `origin/main`, no open PR head, and no checked-out worktree. This includes only historical `work/r17`–`work/r36` branches and five merged support branches.
- Deleted 22 corresponding local `work/*` refs that were not checked out and had zero commits ahead of `origin/main`.
- Preserved the four local branches created for active worktrees, all feature/experiment branches with unique commits, all closed-unmerged branches, the old #90 head, `main`, and backup/unknown refs.
- GitHub branch deletion is recoverable from the preserved PR merge refs and the audit CSV. No source code branches were force-deleted.

## Root and temporary-file inventory

- `_work/root-file-reference-inventory.csv` records 45 root/diagnostic/work files with tracked state, byte size, and source/test/build/document textual reference search results. Filename hits are leads, not proof of execution; ambiguous items remain preserved.
- The 13 tracked `_diag` and 7 tracked `_work` evidence artifacts were kept because they are historical acceptance data or are consumed by existing diagnostic tools/docs.
- Root JS modules were kept; `main.js`, `follow.js`, `logic.js`, `capture.js`, and others are active runtime/build/test assets. No bulk move into a new `src/` tree was justified.
- `BUILD.json` was kept and regenerated only after the audit commit, so its current commit and SHA identify the actual reproducible build.

## Branch cleanup correction

The first merge-PR/ancestry join used PowerShell CSV row properties incorrectly and yielded an incomplete candidate list. Before deletion, the inventory was recomputed from fetched refs and GitHub PR metadata; the executed remote set was then re-filtered to **25 branches** whose branch tip is an ancestor of `origin/main`, with zero unique commits, a merged PR, no open PR association, and no worktree occupancy. The corresponding local cleanup count is 22 because three refs were not present locally as branches. Inventory CSVs were regenerated from that corrected query.

## Frozen MVP Follow stability gate (2026-12-11)

The repository cleanup PR is #157, based on current main `1e345120` and intentionally Draft pending review. The stability candidate must be one exact merged commit/build; do not use the dirty `work/ui-global-pass2` checkout.

### Freeze policy
Only changes that fix reproducible blockers in the minimum Follow path or protect user notes/evidence/recovery may enter the candidate. New feature work, architecture moves, review-card expansion, semantic visual experiments, prompt framework expansion, and broad performance optimization remain frozen.

### Exit evidence
- Frozen candidate: `npm run test:core`, `npm run build`, and `git diff --check` pass; build commit and SHA256 are recorded.
- Real-use sample: at least 6 real course sessions and 120 minutes across at least 2 course/media scenarios in an isolated vault.
- Reliability: no silent lost segments; every segment is committed, recoverable, or has an explicit failure reason; session success at least 5/6. Any unrecoverable loss, user-note overwrite, or data corruption is an immediate failure regardless of aggregate rate.
- Quality: 3/3 sampled real notes pass review for standalone readability, critical formula/condition/unit correctness, and knowledge-centered prose.
- Interaction: start, pause/resume, stop-tail settlement, target-note selection, failure notice/recovery all pass on current candidate.
- These are a minimum observation sample, not a statistical claim of universal stability. No real-course acceptance is claimed yet.

### Observation log
Record candidate commit/build SHA, media scenario, duration, expected/persisted/committed/recoverable/failed segments, recovery actions, and note review result for each session. Stop immediately on silent loss, content overwrite, ledger/note divergence, privacy exposure, or corruption.
