# Adaptive output pattern references

This directory is a library of **examples**, not a mandatory note template. The production model receives a compact catalogue from ai/prompts/output-pattern-catalog.js; the longer examples here are for review, evaluation and future iteration.

## Choose by information shape

| Pattern | Use when | Do not force it when |
|---|---|---|
| Current default | A continuous explanation is already the clearest form | A comparison, sequence or diagram is materially clearer |
| Concept explanation | One concept needs meaning, conditions and boundaries | The segment only adds a tiny fact to an existing section |
| Formula / derivation | Relations, symbols, conditions or steps matter | The formula is not supported by direct evidence |
| Worked example | A problem can be reproduced from known evidence | Essential problem text, diagram or steps are missing |
| Comparison | Objects share meaningful comparison dimensions | Differences are not supported or dimensions are incomparable |
| Process / causality | A clear order, dependency or cause-effect relation exists | The relation is ambiguous or the diagram duplicates prose |
| Timeline | Events or learning units have meaningful media-time boundaries | A fixed interval would create artificial nodes |
| Visual explanation | An original figure/board/screenshot is necessary for understanding | An image would be decorative or its source is unknown |
| Media-specific | Interview, music or product-review structure better matches the user's goal | The task is explicitly something else |

## Selection rules

1. User intent overrides automatic media classification.
2. Choose the smallest set of structures that makes the content accurate and independently understandable.
3. Combine patterns when the evidence requires it; do not select exactly one by rule.
4. Preserve direct evidence, timestamps, source identity and asset provenance.
5. Distinguish source statements, supported inference and unresolved uncertainty.
6. No fixed headings, paragraph lengths, number of table columns, cards, colours, screenshots or timeline nodes.
7. When no content was added, continue the existing section briefly rather than manufacturing a new chapter.

## Reference files

- [Current production baseline](current-default.md)
- [Concept explanation](concept-explanation.md)
- [Formula and derivation](formula-derivation.md)
- [Worked example](worked-example.md)
- [Comparison and decision table](comparison.md)
- [Process and causality](process-and-causality.md)
- [Timeline](timeline.md)
- [Visual explanation](visual-explanation.md)
- [Media patterns](media-patterns.md)

Every numeric value and source in these examples is illustrative. These files demonstrate presentation only; they are not course evidence.