# Settings MVP baseline (2026-12-12)

## Reference

The formal vault currently runs Smart Second Brain 2.8.0. Its settings surface uses five icon-labelled top-level tabs, a large page title, grouped settings rows and controls aligned in a right-hand column. Video Margin uses that information architecture as a reference only; it does not copy Smart Second Brain components, styling code or business controls.

## Five MVP tabs

| Tab | Groups | Kept for MVP |
| --- | --- | --- |
| 通用 | 链路状态、库授权、采集行为、字幕来源 | follow state, real-vault safety, ASR fallback, image input, subtitle input |
| AI 与预算 | 访问密钥、诊断与费用、模型与预算、输入输出预算 | key, official model metadata, reasoning, input/output percentages, usage |
| 笔记 | 笔记与命名、上下文与篇幅、语言与写作偏好 | folder, naming, grouping, full context, safe rollup, language, prompt |
| 视觉 | 截图与配图 | local crops, text image search, license policy, host whitelist |
| 高级 | 整理与恢复 | checkpoint rollup and recovery controls |

## Removed from the default MVP surface

- review-card scheduler status and card actions;
- TTS controls;
- visual-model semantic selection;
- image-to-image search;
- duplicated diagnostics and obsolete capture tab.

Legacy values remain readable in `data.json`; hiding a control does not rewrite or delete an existing preference.

## Visual contract

- The settings container is an inline-size query container.
- Group surfaces use the valid `--background-modifier-border` token rather than the empty faint-border token.
- Setting rows share one alignment rule; controls use a bounded right column.
- Prompt and whitelist editors use a full-width row.
- Five topic labels must fit without a scrollbar at the normal desktop width and may wrap only in genuinely narrow containers.
- Focus, disabled and reduced-motion behavior remain inherited from the existing UI rules.

## Formal-vault audit

`tools/settings-baseline-audit.cjs` opens the enabled Video Margin settings tab through the Obsidian debugging target without disabling or reinstalling the plugin. It captures every tab in light/dark themes at 960, 720 and 520 logical-pixel viewports and checks navigation rows, page overflow, control bounds and group borders.

Final run:

- 30 screenshots captured under `_diag/video-margin-mvp/settings-baseline-final2/`.
- 0 failing panels.
- At the narrow 520px window, the settings content area uses icon-only topic tabs with accessible labels so all five remain on one row.
- Wide prompt and whitelist editors use the full setting-row width; model and dropdown controls stay inside their bounded control column.
