# ADR-0001: Adaptive AI Workflow Architecture

- Status: Proposed architecture; implementation status is tracked separately below
- Date: 2026-12-09
- Issue: #110
- Related: #106 (adaptive media), #107 (research and verification), #103 (whole-video context), #37 (product acceptance)

> **Current-main update (2026-12-10):** This ADR was originally audited against the stacked candidate branch `work/ui-design-system-pass1` at `bfd29e9`, not against main. That audit remains a historical snapshot and must not be treated as current production truth. Since then, main has incorporated PR #129 (adaptive output-format reference catalog), #131 (official model capability metadata and input/output budget controls), #132 (media-type-adaptive output and explicit output-language handling), and #133 (paired generation, randomized blind review, independent ratings, and unblinding reports). These are implementation slices, not proof of end-to-end quality improvement. Real-course paired evaluation, independent human scoring, and category-level results remain outstanding. The ADR's original implementation sequence is therefore a proposal history; use current #110/#127 and the latest main source as the execution authority.

## 1. Context

The current candidate pipeline has useful deterministic foundations: evidence construction, source references, a structured output parser, formula guarding, retry classification, user preference hashing, visual asset handling, and a commit boundary. These should be preserved.

The current AI writing path is still essentially one model draft per attempt. It builds a fixed system prompt and a user message, calls model.generate(), parses the JSON response, applies deterministic guards, and retries or blocks on failure. The Obsidian adapter currently connects this interface to DeepSeek. Retry, parsing, and formula guards are valuable controls, but they are not independent agents or peer review.

The prompt and output schema remain centered on Chinese academic note writing. The current message builder does not accept an explicit outputLanguage contract. PR #109 begins separating media types, but media type alone does not express the user's task or output language.

The existing Golden Set has 24 samples, all marked constructed. The sample builder explicitly warns that frame paths are placeholders and no image pixels are sent. The live runner can call the current model and the offline report can compare supplied baseline/candidate texts, but the current scripts do not provide an automated paired blind evaluation protocol. Machine checks cover only lexical/structural symptoms; semantic correctness still needs independent human review.

These are the findings from the candidate pipeline on work/ui-design-system-pass1 at bfd29e955ddc2b7d29609468b3215f729aab62d3. That branch is stacked on PR #90 and is not yet main. This ADR must not be read as a claim that these capabilities have shipped.

## 2. Decision principles

1. User intent is the primary task selector. Automatic media classification may inform a plan but must not silently override an explicit user goal, output language, format, or network restriction.
2. Media type and task goal are separate axes. A song can be translated, analyzed, fact-checked, or summarized; a product review can be summarized or its model specifications verified.
3. Evidence and provenance are data, not prompt prose. Each substantive claim must be traceable to video evidence, an external source, an explicit inference, or an unresolved gap.
4. Multi-agent execution is optional and evidence-driven. The default path remains a single generation for simple, low-risk tasks. Additional reviewers are selected only when the task's ambiguity, stakes, conflict, or explicit user request justifies their cost.
5. Independent perspectives must be genuinely independent. A reviewer should not merely paraphrase the draft or be anchored by another reviewer's conclusion. It should receive the task contract and relevant evidence, and return its own claims, objections, and citations before seeing peer output.
6. No majority-vote substitute for evidence. Synthesis must record which objections were accepted, rejected, or left unresolved, and why.
7. Prompt changes are hypotheses. A candidate is not better until paired evaluation demonstrates a repeatable improvement without unacceptable regressions or cost.
8. Preserve deterministic safeguards. Evidence ID validation, formula protection, sanitization, note assembly, and commit safety remain hard gates independent of model confidence.

## 3. Proposed architecture

The recommendation is a small orchestration layer around the existing pipeline, not a replacement of the whole pipeline and not a collection of permanently active persona prompts.

### 3.1 TaskContract

Create a versioned, validated task contract before prompt composition.

Required fields:

- goal: note, summarize, translate, answer, fact-check, extract specifications, compare, or a user-defined goal
- sourceMediaType: lecture, music/performance, podcast/interview, product review, general video, or unknown
- sourceLanguage: language used in the media, when known
- transcriptLanguage: language of subtitles/ASR, independently recorded from source language
- instructionLanguage: language of the user's request
- outputLanguage: explicit user choice first; otherwise a documented preference/default
- audience, format, desired depth, and success criteria
- evidencePolicy: video-only, external sources allowed, or external sources required
- toolPolicy: allowed/prohibited tools, network permission, and user-granted scope
- qualityBar and risk level
- budget: model calls, tokens, wall-clock, search calls, and image operations

Language is not inferred from media type. An English video with an explicit request for English output must produce English titles, body, summaries, uncertainty notes, and downstream cards. Original-language terminology may be retained and explained without changing the requested output language.

### 3.2 EvidencePack

Use a shared evidence structure containing time-ordered subtitles, ASR, frames, whole-video context, user-provided files, and permitted external material. Each item carries provenance, timestamps or source identifiers, and confidence/limitations.

Claims are classified as:

- direct: explicitly supported by supplied media or user evidence
- external: supported by a retrieved source, with URL, publisher, publication/update date, and access time
- inference: reasoned from identified evidence, explicitly marked as inference
- unknown: not established by current evidence

A model must not invent source references, timestamps, product variants, lyrics, parameters, or visual contents. Conflicting sources remain conflicts until resolved.

### 3.3 ExecutionPlan and adaptive router

A deterministic router should first evaluate explicit instructions, task type, evidence availability, ambiguity, consequence of error, and available budget. Model-assisted planning may be considered later, but it must be bounded by the TaskContract and validated against tool permissions.

Suggested routes:

- Single pass: clear, low-risk, well-supported tasks.
- Single pass + critic: tasks with moderate ambiguity or structure/coverage risk.
- Draft + independent evidence reviewer + critic: formula, specification, attribution, or high-impact factual claims.
- Research + source verification + synthesis: user requires external verification or important claims cannot be established from supplied media.
- Human clarification / blocked: insufficient evidence, conflicting instructions, forbidden tools, or exhausted budget.

Every selected route records the trigger reason and budget. The router must never call the network when the user's policy prohibits it. When a budget is exhausted, it should return a transparent partial result or ask for the required next input; it must not silently claim verification.

### 3.4 Optional roles and structured handoff

Roles are capabilities, not fixed characters. Initial candidates:

- domain reviewer: tests technical or subject-matter reasoning
- evidence reviewer: checks claim-to-source and timestamp alignment
- adversarial critic: searches for counterexamples, omissions, unsupported certainty, and contradictions
- researcher: retrieves authoritative external sources when allowed
- language/editor reviewer: checks requested output language, terminology, readability, and repetition
- synthesizer: resolves objections and prepares the final output

Each role returns a versioned AgentArtifact with claims, evidenceRefs, objections, uncertainties, confidence, and a recommendation. The synthesizer returns a DecisionRecord with accepted/rejected/deferred findings and rationale. The orchestrator records the role configuration and model/tool versions.

Do not create all roles as always-on calls. Begin with the smallest experiment: single-pass baseline versus single-pass plus one independent critic. Add evidence review or research only if ablation shows measurable value for a task category.

### 3.5 Prompt composition

Replace the monolithic prompt as the place where all state and routing rules live with a deterministic composer that assembles independent layers:

1. invariant safety, privacy, and evidence constraints
2. TaskContract
3. task-specific instructions
4. media-specific interpretation guidance
5. language and terminology policy
6. EvidencePack and whole-video context references
7. role-specific instructions, when the plan includes a role
8. strict output schema

The composer should produce stable hashes for each layer and the final request. User-controlled preferences can shape style and depth but cannot weaken evidence, privacy, safety, tool permissions, or output schema.

Avoid giant if/else trees in prompt strings. Prefer small composable templates and validated config objects. A new media type or language should not require rewriting the pipeline coordinator.

## 4. Evaluation and promotion protocol

### 4.1 Dataset governance

Every sample records provenance, task goal, media type, source/output language, evidence assets, expected boundaries, risk cases, and consent/usage scope. Keep constructed samples for deterministic edge-case coverage, but label them honestly and report real-media and constructed results separately.

The next benchmark must include real user-representative media across at least four task/media categories and three output languages. Include at minimum: a real lecture, Bilibili player/media case, English source with explicitly requested English output, music/performance, interview/podcast, and product model/specification research. Retain difficult and failed cases.

User's local Agent prompts and workflow materials are not yet supplied. Once supplied, register their source, version, scope, and sensitivity/permission boundaries; test them as a candidate configuration under the same benchmark rather than copying them directly into production.

### 4.2 Paired baseline/candidate experiment

For each candidate, hold constant the input evidence, model identifier/version where available, generation parameters, token budget, and execution constraints. Run baseline and candidate on the same sample IDs. Repeat runs where stochastic variance matters.

Randomize and blind output labels before review. Obtain at least two independent human ratings for the semantic dimensions, retain disagreements, and use a documented adjudication step. Automated rubric scores are a screening aid, not a replacement for human evaluation.

Report per-category results, not only one aggregate score. Track:
- factual accuracy and unsupported-claim rate
- evidence and timestamp traceability
- task completion and coverage
- output-language compliance and terminology fidelity
- logical completeness and teaching/decision value
- redundancy and information density
- hallucination, attribution, and uncertainty errors
- research necessity, source quality, and claim support
- model calls, input/output tokens, image input, search/download calls, retries, latency, and monetary cost

### 4.3 Ablation and release gates

Compare at least:
- current production baseline
- prompt composition only
- prompt + one independent critic
- prompt + evidence reviewer + critic
- research-enabled route when permitted
- user-local-Agent-derived candidate, after supplied

An added role is retained only if its incremental improvement is repeatable and proportionate to cost. Critical fabricated citations, unsupported product specs, wrong requested language, evidence misattribution, or user-content damage are hard failures even if average quality rises.

Every promoted configuration must be traceable and revertible. Keep failed experiments and regression samples; do not delete them from the benchmark.

## 5. Alternatives considered

### A. Keep adding rules to one large system prompt

Rejected as the long-term architecture. It is easy to ship but mixes invariant rules, user goal, language, media policy, state, and orchestration. It increases rigidity and makes it difficult to determine which layer caused an output regression. The current prompt can remain the baseline during migration.

### B. Run every task through multiple agents

Rejected. It increases latency and cost even for trivial tasks, and multiple similar prompts can create the appearance of deliberation without independent evidence. Use adaptive routing and ablation instead.

### C. Use a model judge as the only quality gate

Rejected. A judge can share the generator's blind spots, and machine scoring cannot reliably establish factual correctness or teaching value. Use deterministic checks plus independent human review for release decisions.

### D. Rewrite the entire pipeline before benchmarking

Rejected. It would confound prompt, routing, role, and model changes, making improvements or regressions impossible to attribute. Migrate in small, independently measurable slices.

## 6. Incremental implementation sequence

1. Phase A: land this ADR after independent review; retain existing pipeline and prompt as baseline.
2. Phase B: introduce a real-media dataset manifest, paired-run harness, blind output labeling, human scoring form, repeat-run support, and cost/latency capture.
3. Phase C1: implement TaskContract output-language support and explicit user-instruction precedence; test multilingual outputs end-to-end.
4. Phase C2: implement optional one-critic route with structured independent artifacts and decision records.
5. Phase C3: add evidence review and research routes only after the relevant datasets and tool policy are ready.
6. Phase D: run paired experiments and ablations, then promote only configurations that meet the release gates.

Do not migrate all prompts at once. Keep a feature flag or versioned strategy selector so the old path remains a rollback target.

## 7. Risks and open decisions

- The user's local Agent experience is pending. No design decision should claim to incorporate it until the actual materials are supplied and evaluated.
- The currently inspected adapter is DeepSeek-specific. Provider replacement and exact model-version pinning need a separate technical decision; where the provider uses a moving alias, record the returned model identifier and request metadata and explicitly state that reproducibility is limited.
- Real media samples may contain copyrighted or personal data. Dataset storage and reviewer access require an explicit scope and data-minimization policy.
- Multiple agents may share a model family and correlated errors. Independence should be tested, not assumed from different role names.
- Whole-video context (#103), research verification (#107), and media adaptation (#106) remain separate capability issues. This ADR defines their orchestration contracts; it does not implement those capabilities.

## 8. Acceptance criteria for this ADR

- The architecture separates task goal, media type, source language, transcript language, instruction language, and output language.
- The architecture contains structured contracts for evidence, plans, independent artifacts, synthesis decisions, and evaluation records.
- Single-pass remains the default for simple tasks; additional reviewers/tools require an explicit trigger and budget.
- Independent review is defined by separate evidence-based output before peer conclusions are revealed, not by prompt persona labels.
- The evaluation protocol includes paired baseline/candidate runs, blind human ratings, repeated runs, category-level reporting, cost/latency, and ablation.
- No claim of improved quality is made until real-media evaluation meets the release gates.


## 9. External research cross-check

This design was checked against current primary engineering guidance and a peer-reviewed multi-agent debate evaluation. These sources inform principles; they do not prove that any one architecture will improve this product's output.

### 9.1 Prefer the simplest composable system that meets the measured need

Anthropic's *Building effective agents* distinguishes predefined workflows from agents that dynamically direct their own tool use. It recommends starting with the simplest possible solution and increasing complexity only when needed, explicitly recognizing the latency/cost trade-off. It describes prompt chaining, routing, parallelization and evaluator-optimizer as patterns to choose according to task shape, rather than as a universal multi-agent template.

Implications here:
- Retain the current one-pass flow as a measurable baseline.
- Use bounded workflow stages for predictable operations; reserve model-directed autonomy for decisions where dynamic planning is useful.
- Do not install a heavyweight agent framework merely to obtain role names or prompt templates.
- Keep planner/role routing replaceable and observable.

Reference: https://www.anthropic.com/research/building-effective-agents (published 2024-12-19; the page itself warns that its tooling landscape has changed since publication, so use the conceptual patterns, not old library recommendations).

### 9.2 Evals must represent production tasks and run continuously

OpenAI's evaluation best-practices guide recommends defining the objective, collecting representative data, specifying metrics, comparing runs, and continuously evaluating changes. It explicitly cautions against vibe-based evaluation, unrepresentative datasets, generic metrics used alone, and uncalibrated automatic graders. For pairwise judging it calls out response-order and verbosity bias, so candidate labels/order and output length need controls; automated graders should be calibrated against human annotations.

Implications here:
- Keep real-media and constructed edge cases separately labelled and report both.
- Prefer paired comparisons with randomized A/B order and normalized scoring rubrics.
- Treat automated scoring as a screening signal until it demonstrates agreement with human ratings on this project's own examples.
- Add each verified production failure and user correction to a versioned regression set.

Reference: https://developers.openai.com/api/docs/guides/evaluation-best-practices

### 9.3 Multi-agent debate is an experiment, not a quality guarantee

Smit et al., *Should we be going MAD? A Look at Multi-Agent Debate Strategies for LLMs*, Proceedings of the 41st International Conference on Machine Learning (PMLR 235, 2024), benchmarks debate strategies against alternatives and reports that multi-agent debate does not reliably outperform methods such as self-consistency or ensembling without careful protocol/hyperparameter tuning. Some tuned variants improve, but performance is sensitive to configuration.

Implications here:
- Do not assume that three reviewers produce three times the reliability.
- Compare one critic, evidence reviewer + critic, and simpler alternatives on identical cases.
- Measure whether reviewers find new, correct errors rather than merely increase disagreement or length.
- Keep only roles with repeatable incremental value after cost and latency are counted.

Reference: https://proceedings.mlr.press/v235/smit24a.html

### 9.4 Do not hardwire a framework's orchestration primitives

The current Google ADK multi-agent patterns guide explicitly says to evaluate patterns against project requirements. Its live documentation also notes that the Python/TypeScript SequentialAgent, ParallelAgent, and LoopAgent template workflow APIs are deprecated in favor of graph-based workflows.

Implications here:
- Define our own small, framework-neutral contracts and lifecycle semantics first.
- Select an implementation library only after comparing maintenance status, provider flexibility, tracing, retry semantics, state handling, and testability.
- Avoid coupling product data to any framework's session object or internal agent class.

Reference: https://github.com/google/adk-docs/blob/main/docs/workflows/patterns.md

### 9.5 What this means for "multiple people thinking"

A multi-agent run is not equivalent to a multi-person review. Model roles can help surface different failure modes, but correlated model errors remain possible. For release decisions on real learning notes and product/spec claims, require independent human annotations (at least two reviewers for the initial benchmark), preserve disagreements, and calibrate any automated judge against those labels. Do not claim a team discussion occurred when only one model or one author produced the analysis.


## 10. Current-main implementation status (2026-12-10)

The following capabilities are already represented in the current main line and should not be reimplemented as parallel abstractions:

- **Adaptive output references (#129):** reference examples are available to production prompt composition. They are guidance, not fixed output templates.
- **Model capabilities and budgets (#131):** model capability metadata and separate input/output budget controls are present. Their runtime correctness still belongs to #128's independent audit, including provider-window coordination and actual request-field verification.
- **Media/output-language adaptation (#132):** media type and explicit output language are now part of the production generation path. This closes the earlier ADR gap at the prompt-contract level; it does not establish complete multilingual quality across all downstream artifacts.
- **Paired evaluation and blind review (#133):** paired generation, randomized A/B presentation, independent reviewer submissions, and unblinding/reporting are implemented. This provides the mechanism, not the real-course dataset, completed human ratings, or a positive result.

### Remaining decisions and evidence

1. Keep the production single-pass route as the default until a measured task category justifies an additional reviewer or research stage.
2. Use #117's whole-video context and #125's visual evidence as EvidencePack inputs; do not duplicate their storage/indexing responsibilities inside the agent framework.
3. Use #128 as the authority for model capability and token-budget truth; the ADR must not define a second budget system.
4. Populate the paired evaluator with real representative courses and other media only under an explicit data/consent scope. Keep constructed samples separate.
5. Require two independent human ratings for initial real-course comparisons; preserve disagreements and report category-level quality, cost, latency, and critical errors.
6. Do not claim that multi-agent orchestration is implemented or beneficial merely because the ADR describes roles. A real route, traceable independent artifacts, and ablation evidence are still required before promoting it.

This update reconciles the historical proposal with current main. It does not mark #110 complete and does not close the issue.
