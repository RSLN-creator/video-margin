# Current production baseline (Prompt 3.8.0)

## What the production request actually contains

Each follow-note request keeps one structured JSON response envelope:

- `section.action`: continue the current learning unit or start a genuinely new one.
- `section.sectionId/title`: stable section identity; a title is required only when a new section starts.
- `markdown`: the actual human-readable content, using Markdown as needed.
- Evidence references, conclusion-critical uncertainty and other structured fields remain validated by the application.

The system prompt now classifies the source material before choosing how to organize it. It distinguishes academic lessons, music/performance, interviews/podcasts, product reviews/comparisons and general video. The classification is a decision aid, not a mandatory template: user intent and the evidence still govern the result.

The user-selected output-language contract is injected separately into the user message (Simplified Chinese by default; English; or infer the spoken source language when reliable evidence exists). Language is recorded on the Job and held constant across retries.

The complete current target note is supplied as historical context, separately from the current segment's direct evidence. The model must use it for continuity and deduplication without pretending historical text is newly observed evidence.

The compact output-pattern catalogue from this directory is included in each production request. The model may choose prose, formula/derivation, a worked example, comparison, causal/process diagram, semantic timeline, original visual explanation, or a media-specific pattern. It may combine patterns or use none.

## Representative academic baseline shape

For a course segment where a continuous explanation is clearest, a suitable shape may still be:

> A capacitor stores energy in its electric field. When a voltage is applied across its terminals, charge accumulates on the two plates with opposite signs. The relation between charge and voltage is expressed as Q = C·U, where C describes capacitance. A larger capacitance stores more charge at the same voltage.

This is a formatting illustration only, not evidence from a particular course. Other source types should not be forced into this academic paragraph style.

## What is deliberately not fixed

- No mandatory heading count, paragraph length, table column count, card count, colour palette, screenshot count or time interval.
- No requirement to add a table, diagram, image or timeline to every response.
- Timeline points/ranges must come from evidence-provided media times; a clickable link is only valid when the application supplied a real source URL.
- Mermaid is allowed inside the JSON `markdown` field when relationships are clear and a diagram is more useful than prose.
- The output-language choice is explicit and independent of the source subtitle language.

Keep the evidence boundaries, formula fidelity, incremental writing, section continuity, CAS and traceability safeguards. Adapt presentation to the actual information and user goal rather than preserving a single visual style.
