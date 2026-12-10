# AI Code Communication and UI Copy

## Purpose

Comments are maintenance contracts for future AI edits. UI copy is a bounded interface, not a place for implementation detail.

## Source comments

Use one block for one target. Keep only information that changes a maintenance decision.

| Field | Include when | Meaning |
| --- | --- | --- |
| Role | Module/function purpose is not obvious | Exact responsibility |
| Input / Output | Shape, units or result is non-obvious | Accepted data and returned state |
| Invariant | A change could silently break behavior | Must remain true |
| Failure | Fallback or recovery is non-obvious | Failure result and allowed recovery |

Template:

```js
/**
 * @role Aggregate jobs for one target note.
 * @input Serializable job records and a normalized note path.
 * @output Counts; does not mutate records.
 * @invariant Cancelled jobs are terminal but are not committed.
 */
```

Rules:
- Put function comments directly above the function they describe.
- Prefer 1–4 lines and one contract per block.
- Do not narrate syntax, repeat the function name, retell a conversation, or paste incident history.
- Keep measured thresholds with the measurement and rationale; keep full investigations in docs/.
- Remove comments whose code target or described behavior no longer exists.
- Keep code identifiers, API names, fields, units and protocol terms exact.

## UI copy budget

Count Unicode code points after whitespace normalization. Do not count bytes or UTF-16 code units.

| UI surface | Maximum | Rule |
| --- | ---: | --- |
| Action button | 8 | Verb-led, one line |
| Section heading | 12 | One line |
| Helper text | 32 | At most two lines |
| Tooltip / accessible label | 80 | Context, not a second paragraph |
| Notice | 56 | One concise state or error |
| Error detail inside Notice | 32 | Cause only; omit stack and raw payload |

Use one vocabulary per component tier. Buttons state the action; helper text explains a constraint; tooltip adds context.

## Error message contract

Format: 动作失败：原因；下一步

Example:
- Good: 保存进度失败：磁盘空间不足；清理空间后重试
- Good: 生成复习卡失败：模型连接超时；检查网络后重试
- Bad: 失败 — no object or action.
- Bad: Error: ECONNRESET at ... — implementation detail, no next step.
- Bad: 保存失败，请检查设置、网络、密钥、额度、权限和插件状态 — unrelated actions in one message.

Requirements:
- Name the object/action; state the actionable cause; give one next step.
- Keep the complete Notice within 56 code points. Compress only the reason field before dropping the action or next step.
- Do not expose API keys, request bodies, stack traces or private absolute paths.
- If the cause is unknown, use 未知错误; if recovery is unknown, use 查看诊断. Do not guess.
- Preserve the full redacted diagnostic in the diagnostic channel, not the Notice.
- Do not blindly clip curated UI copy. Edit the source string; bounded error-detail clipping is the only automatic shortening.

## Review gate

Before merging a copy/comment change, verify:
1. The comment targets the function that follows and adds a contract not obvious from the code.
2. The visible text fits its surface budget without losing meaning.
3. Errors follow action → cause → next step and retain useful diagnostics.
4. The change preserves behavior; tests cover edge cases and state ownership.
