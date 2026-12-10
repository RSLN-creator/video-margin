# Transcript retrieval Golden Set

This evaluator measures the historical subtitle/ASR retrieval path implemented by domain/transcript-retrieval.js. It is independent from the prompt/output A/B evaluator and the visual-region evaluator.

It makes no network requests and never calls a model. Keep real course transcripts, annotations and source exports outside Git; only commit schemas, evaluator code and synthetic unit fixtures.

## Run

    npm run eval:transcript -- --dataset "<private-path>/transcript-retrieval-golden.json"
    npm run eval:transcript -- --dataset "<private-path>/transcript-retrieval-golden.json" --out "<private-path>/report.json"

The output file is created with owner-only permissions and is not overwritten unless --force is supplied.

## Dataset contract (schema version 1)

The dataset contains a complete or sampled candidate pool per query. Each case includes the current media identity and time range, the current subtitle/ASR query bundle, all archive candidates (including deliberate out-of-scope contamination sentinels; every row must carry the persisted archive fields id, courseId, targetPath, sourceKey, provider, evidenceType, source, startMs, endMs and text), and one relevance judgement for every historical in-scope candidate.

Relevance grades are ordinal: 0 irrelevant, 1 weak, 2 relevant, 3 highly relevant. Duplicate rows with the same source key, media interval and normalized text are treated as one retrievable evidence item; their relevance is the maximum grade. Annotate all rows in such a duplicate group consistently where practical.

A real-course Gold Set requires at least two independent human annotators. Store each annotator's grade per candidate under `ratings`, the final adjudicated grade under `relevance`, and an `adjudicationNote` whenever the annotators disagree. Every candidate must have one rating from every declared annotator; metadata alone is not accepted as evidence of dual annotation. Relevant final grades (1–3) must include a rationale tied to the current information need. Sampled corpora can support ranking experiments, but their Recall is pool recall only and must not be presented as complete-course recall. Use complete only when the candidate pool contains all historical archive rows for the target course and note.

The adjacent JSON file is a synthetic dataset example, not a JSON Schema or a real-course quality claim.

## Metrics and audit

- Precision@K: relevant retrieved groups divided by configured K (fixed denominator).
- Recall@K: relevant retrieved groups divided by all judged relevant historical groups.
- MRR@K: reciprocal rank of the first relevant result.
- nDCG@K: graded ranking quality using gain 2^relevance - 1.
- Future leakage: selected future groups; must remain zero.
- Current overlap: evidence overlapping current incremental ranges; must remain zero.
- Out of scope: foreign course or target-note rows; these are excluded before retrieval and must never be selected.
- Character usage and selected archive IDs support prompt-budget and evidence-level audits.

No-relevant cases use null for Recall/MRR@K/nDCG and are excluded from those macro averages; Precision@K remains measurable. Reported averages are macro averages across cases, not pooled per-row scores.

## Annotation protocol

For each query, annotate whether a historical row helps answer the current knowledge intent, not merely whether it shares words. Grade 3 for directly reusable explanation/conditions/derivation; grade 2 for strongly related supporting evidence; grade 1 for useful but indirect context; grade 0 for lexical overlap without meaningful knowledge relation. Record concise rationales for non-zero labels. Keep query intent and rubric version fixed across algorithm comparisons.

High-value cases should include same concept across chapters, paraphrase/synonym, pronoun-only continuation, ambiguous terms in different contexts, formula-to-example dependency, cross-part continuity, partial replay gaps, same-word unrelated distractors, no-relevant-history queries, and future/current-overlap sentinels.

## Interpretation limits

A retrieval report measures ranked historical evidence selection. It does not prove the downstream model uses evidence correctly or that generated notes are good. Pair it with blinded end-to-end note evaluation and real Obsidian/Vault playback tests. Do not change tokenizer, BM25 weights, candidate budgets or query expansion until a representative, adjudicated real-course set establishes a repeatable failure mode.

## Experiment provenance

Each report includes the dataset SHA-256, Git commit when available, whether the checkout is dirty, and SHA-256 hashes of the retrieval and evaluator source files. Compare algorithm variants only when the dataset hash, query set, annotation rubric, corpus coverage and K are identical. A dirty working tree must be treated as a distinct implementation, even when its HEAD commit is unchanged.

## References and evaluation discipline

- Manning, Raghavan and Schütze, *Introduction to Information Retrieval*, Chapter 8: the definitions of Precision/Recall and ranked evaluation, including Precision@K and graded NDCG. https://nlp.stanford.edu/IR-book/pdf/08eval.pdf
- Stanford CS276 lecture 8: relevance is judged against the underlying user information need, not merely exact word overlap with the query. This is why annotations must assess whether an archive segment helps understand the current course concept. https://web.stanford.edu/class/cs276/19handouts/lecture8-evaluation-6per.pdf
- Pyserini experiment replication notes: use the same evaluation scripts across variants and report rounded scores consistently for reproducibility. https://github.com/castorini/pyserini/blob/master/docs/experiments-dpr.md

The evaluator intentionally records raw ratings separately from adjudicated labels so future experiments can inspect assessor disagreement instead of treating the consensus score as an unexplained fact.


## Report privacy

The report omits per-case `courseId` and `targetPath`, and strips individual annotator IDs. It retains the dataset content hash, opaque case IDs, aggregate annotation metadata and archive entry IDs so results can be reviewed without exposing Vault note paths or reviewer identities. Use non-identifying dataset and case IDs; keep the source dataset local.
