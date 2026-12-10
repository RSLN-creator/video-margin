# Current production baseline

## What the current prompt asks for

The current follow-note prompt is optimized for a coherent, self-contained academic explanation. Its stable constraints include:
- write the knowledge itself rather than narrating what the teacher does;
- preserve the boundary between classroom evidence, editorial organization and explicitly supported inference;
- do not invent missing formula symbols, values, assumptions or derivation steps;
- keep one topic in one section and continue it when the topic has not changed;
- avoid repeated explanations and retain genuinely new derivation steps.

The normal output envelope is still a JSON result containing a section action and Markdown body. The Markdown body is primarily natural paragraphs, with selective headings, bold terms and formulas.

## Representative baseline shape

> A capacitor stores energy in its electric field. When a voltage is applied across its terminals, charge accumulates on the two plates with opposite signs. The relation between charge and voltage is expressed as Q = C·U, where C describes capacitance. A larger capacitance stores more charge at the same voltage.

This paragraph is a formatting illustration only, not a statement about a particular video.

## What the baseline does not yet provide

- a reusable catalogue of alternative structures;
- a model-directed choice among prose, comparison, process, timeline and visual explanation;
- a semantic horizontal timeline tied to learning units;
- adaptive visual selection based on the current knowledge object.

Do not preserve the paragraph-only style merely for backward compatibility. Keep the evidence and incremental-writing safeguards; allow the best presentation to vary with the material.