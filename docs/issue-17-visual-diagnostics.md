# Issue #17 — Visual asset diagnostics

## Current-main port

- Base SHA: `305faf50be9e23677c3da67b05e457e95a3765ac`.
- Ported from the isolated diagnostics delta in stacked PR #111; original branch remains untouched.
- Persists bounded visual diagnostics in JobStore and exposes a summary in the user-triggered `_vm-debug.json` export.

## Stage model

1. Visual bridge output before embed sanitization: request kinds, evidence frames, layout/planner counts, candidate counts, per-frame materialization failures, asset IDs/paths, and inserted/skipped outcomes.
2. Post-sanitization draft: unique image paths that survive the embed allowlist.
3. Post-commit note: unique image paths after notes.commit() has returned successfully.

The three snapshots are deliberately separate. A bridge-produced embed is not proof it survived sanitization; a sanitized draft is not proof the note commit succeeded.

## Privacy and failure semantics

- Diagnostic writes are best-effort and must never fail or block the note commit.
- Note bodies, subtitle bodies, image binary payloads, and private target note paths are excluded.
- Diagnostic strings are bounded and redact common bearer/API-key/token patterns.
- Only a bounded number of frames, assets, notes, and recent jobs are exported.
- Existing committed notes and jobs are not retroactively populated; diagnostics apply to jobs processed after this change.

## Verification boundary

Core regression tests cover no-request, failure, stage separation, sanitizer removal, redaction, and body/path omission. These tests do not prove a real Vault image was successfully materialized and embedded. Keep #17 open until the user's isolated/real Obsidian Vault acceptance compares `_vm-debug.json`, actual asset files, and saved-note embeds for a known relevant frame.
