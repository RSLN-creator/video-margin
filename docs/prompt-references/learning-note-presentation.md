# Learning note presentation library v1

2026-12-11. This library records the presentation system requested from the real-time Video Margin workflow. It is a selectable reference, not a single mandatory page template.

## Product goal

A follow note should read like a compact, well-edited learning resource rather than a stream of separately generated chunks. It should have the clarity of a structured assistant response while remaining native Obsidian Markdown:

- A visible hierarchy that tells the reader where this idea belongs.
- A short knowledge-positioning line only when it adds context.
- Clear explanation and reasoning, with equations and examples close to the concept they support.
- Original screenshots only when spatial information matters; each image sits next to the related explanation.
- Related images may be composed as a comparison pair, a compact group of three or four, or a time-ordered sequence.
- Small semantic labels help scan important or unresolved items. Labels are sparse and their colour indicates meaning, not decoration.
- The note remains readable without the video, while timestamps and original assets make review easy.

## Editorial sequence

The model should make these decisions before producing the Markdown. The response must contain only the requested JSON envelope; the decision process is not written out.

1. **Locate the new knowledge.** Identify course, section, concept, formula, example or event using the existing title tree and current note.
2. **Keep only meaningful increments.** Preserve new facts, conditions, derivation steps and visual changes. Merge repeated explanations; do not remove genuinely new reasoning.
3. **Classify the information shape.** Choose prose, concept explanation, formula/derivation, worked example, comparison, process, timeline or visual explanation from the library.
4. **Decide whether a screenshot is necessary.** Text and a single formula are normally written directly. Circuit topology, axes, geometry, question-plus-figure relationships and spatial board work may require an original image.
5. **Choose the visual composition.** Place one image beside its knowledge unit; compare two images side by side; group three or four complementary images; or stack a true progression in time order.
6. **Review the whole increment.** Check whether the note is independently understandable, whether an image is necessary and correctly placed, and whether any caption simply repeats visible image content.

## Information and layout patterns

| Pattern | Choose it when | Render it as |
|---|---|---|
| Knowledge positioning | A new concept needs its place in the course or a prerequisite relationship | A short line under the relevant heading, not a repeated metadata form |
| Continuous explanation | Meaning, principle or causal reasoning is clearest in prose | A few connected paragraphs |
| Formula and derivation | Symbols, conditions or transformations carry the new information | Obsidian math plus numbered/ordered reasoning only when sequence matters |
| Worked example | Enough source evidence exists to reproduce the question and method | Question, necessary figure, solution steps and result kept together |
| Comparison | Several items share comparable dimensions | A compact table or a two-column visual comparison |
| Process / causality | A sequence or dependency is explicit | A short ordered list or Mermaid diagram when that is clearer than prose |
| Single visual | One original figure is essential | Figure immediately after the paragraph that explains it |
| Side-by-side visuals | Two states, circuits or figures are genuinely comparable | Two images in one visual group, with distinct short identifiers |
| Three/four-image group | Each image contributes different information to one learning unit | A compact group; no duplicate page, crop or near-identical frame |
| Time-ordered visual sequence | The order of board work or state changes matters | Vertical order by verified media time |
| Timeline | Events or learning stages have meaningful timestamps | Only source-supported times and links supplied by the application |

## Image rules

- One visual asset should appear once in the note. Existing-note assets are already used; a later segment must not append the same image again.
- A later candidate may replace an older plugin-managed image only when it is demonstrably more complete for the same visual slot. Preserve source history; never replace a user's manually edited material.
- A full-page image and a crop of its upper half are not automatically complementary. Keep both only when each contributes distinct necessary information.
- Do not screenshot clear text, a title, or a formula that can be written directly.
- Do not use a long image caption as a second transcript. Alt text is concise alternative description; visible text should only identify the figure when that identification is not already obvious.
- An image is placed beside the relevant knowledge paragraph, not appended to the end of an unrelated chunk.
- Keep source frame, timestamp, asset identity and fallback state in provenance/diagnostics. Internal pipeline states such as “full-frame fallback” do not belong in the learner-facing caption.
- Never substitute an AI-generated illustration for an original classroom screenshot while implying it is the source.

## Semantic labels and colour

Use labels only where they improve scanning. A label should answer a useful question, not decorate every paragraph.

| Meaning | Suggested label | Visual emphasis |
|---|---|---|
| Explicitly important / exam-critical | `#重点` or `#必考` | Strong accent (red) only when source or course outline supports it |
| Explicitly easy to confuse / common pitfall | `#易错` | Warning accent (amber) |
| A verified formula or example group | `#公式` / `#例题` | Neutral, low emphasis |
| Unresolved evidence that affects a conclusion | Native collapsed `[!question]` callout | Neutral warning state; keep separate from the learning prose |
| Completed / verified review status | `已核对` when useful | Subtle success accent |

Do not assign priority from model confidence alone. Do not add tags to every heading, paragraph or image. Do not use a red label merely because a sentence sounds important. Avoid numeric quality scores unless an actual scoring rubric and evidence are available.

Obsidian themes own final colours. Prefer native tags and callouts so the note remains portable; a future CSS snippet may refine their appearance without changing content semantics.

## Reference compositions

### Concept with one figure

```markdown
### KCL：节点电流关系

**知识定位：** 用于分析同一节点上各支路电流的代数关系。

在图中先确定节点，再按箭头区分流入与流出。由电荷守恒，流入电流之和等于流出电流之和。

![[original-circuit-asset.png]]

因此，按图中方向列式……（只保留证据支持的公式与推导）
```

The image belongs next to the node explanation. Its caption should not repeat every component label already visible in the circuit.

### Two comparable figures

Use a two-image group when the figures are genuinely comparable (for example, the same circuit before/after a change). Give each a short identity label only when the distinction is not visually obvious. Explain the difference once in prose or a comparison table.

### Three/four complementary figures

Use a compact visual group only when every figure contributes a distinct role (for example, circuit topology, waveform, and a derived operating point). Do not fill a fixed number of slots. Remove duplicate crops and full-page-plus-partial-page repeats.

### Ordered board-work sequence

Stack images vertically in verified time order when each frame contains a new derivation step. Keep each step's explanation adjacent; do not describe the same unchanged board in several captions.

## Template selection and implementation status

The compact production catalogue in `ai/prompts/output-pattern-catalog.js` performs a low-cost first-pass shortlist from the current title, subtitle/transcript sequence and frame markers. Prompt 3.9.0 then makes the final selection using the full evidence and current note context.

This is a **reference-driven selection stage**, not yet a user-facing template picker and not a hard-coded Markdown renderer. The future picker can expose the same pattern IDs and allow a user to choose a default or per-course preference. The model must still be free to omit a template when it would make the note worse.

The visual pipeline places verified assets beside the best lexical knowledge anchor when one can be found; otherwise it appends the asset to the current increment. Cross-segment image deduplication receives the full existing note during commit. More advanced visual-slot identity, crop comparison, replacement of older plugin-managed images, and real-course layout blind review remain follow-up work under #117 and #125.

## Acceptance checklist

- [ ] A learner can identify the course/section/topic without reading a repeated introduction.
- [ ] New evidence and derivation steps are preserved; repeated wording is consolidated.
- [ ] Every image is necessary, unique, correctly positioned and traceable.
- [ ] Two-image comparisons, three/four-image groups and ordered sequences are used only when their information structure warrants them.
- [ ] Image captions do not repeat visible labels or internal pipeline diagnostics.
- [ ] Labels are sparse, evidence-supported and semantically coloured.
- [ ] Tables, diagrams and Mermaid improve understanding rather than satisfy a quota.
- [ ] A real Obsidian install renders the output consistently in reading and editing views.
