# Transcript retrieval Golden Set

This evaluator measures the historical subtitle/ASR retrieval path implemented by domain/transcript-retrieval.js. It is independent from the prompt/output A/B evaluator and the visual-region evaluator.

It makes no network requests and never calls a model. Candidate-pool reports contain real transcript text and must remain local/private (owner-only file mode); never commit or upload them. Keep real course transcripts, annotations and source exports outside Git; only commit schemas, evaluator code and synthetic unit fixtures.

## Run

First build each implementation's candidate pool against the same frozen, unlabelled full-corpus dataset:

    npm run eval:transcript -- --dataset "<private-path>/transcript-retrieval-pool-input.json" --pool-only --out "<private-path>/baseline-pool.json"
    # Check out the candidate implementation and repeat with the exact same input file.
    npm run eval:transcript -- --dataset "<private-path>/transcript-retrieval-pool-input.json" --pool-only --out "<private-path>/candidate-pool.json"
    npm run eval:transcript -- --merge-pools "<private-path>/baseline-pool.json" "<private-path>/candidate-pool.json" --out "<private-path>/relevance-pool.json"

The relevance-pool output is the union of evidence groups selected by both rankers, with each rank/score and source implementation retained. Add human grades and per-annotator ratings to the original dataset's `judgements`, set `judgementCoverage=pooled`, and then run the formal evaluator:

    npm run eval:transcript -- --dataset "<private-path>/transcript-retrieval-golden.json" --out "<private-path>/report.json"

The output file is created with owner-only permissions and is not overwritten unless --force is supplied.

## Dataset contract (schema version 1)

The dataset separates two independent dimensions. For candidate discovery, `--pool-only` accepts a valid corpus/query input before any relevance labels exist and emits no quality metrics. `--merge-pools` unions baseline and candidate ranker outputs only when both reports share the exact same dataset hash, K/character budget, evaluator source and query IDs while using distinct retrieval source hashes.

- `corpusCoverage`: `complete` means `entries` contains the full course-and-target-note archive that production retrieval would search; `sampled` means the retrieval corpus itself is only a subset. Use `complete` for a production-comparable BM25 run because document frequency and average document length depend on the whole corpus.
- `judgementCoverage`: `exhaustive` means every historical in-scope candidate is labelled; `pooled` means only a relevance pool is labelled while every archive row remains in `entries` and therefore still participates in retrieval ranking.

A pooled dataset is the practical default for a large course archive. Build the pool from the union of top-K results from the baseline and candidate rankers plus curated hard negatives. The evaluator still runs the current ranker over the full `entries` corpus, preserving production BM25 statistics. It refuses to report exact top-K metrics when any selected historical top-K evidence is unjudged; add labels for those rows and rerun. Duplicate subtitle/ASR rows must be judged together as one evidence group.

Relevance grades are ordinal: 0 irrelevant, 1 weak, 2 relevant, 3 highly relevant. Duplicate rows with the same source key, media interval and normalized text are treated as one retrievable evidence item; their relevance is the maximum grade.

A real-course Gold Set requires at least two independent human annotators for every judged candidate. Store each annotator's grade under `ratings`, the final adjudicated grade under `relevance`, and an `adjudicationNote` whenever annotators disagree or the final grade overrides their unanimous grade; the dataset-level `adjudicated` flag must be true in either case. Every judged candidate must have one rating from every declared annotator. Relevant final grades (1–3) must include an information-need rationale.

The CLI output includes full-corpus Recall@K and nDCG@K only when both `corpusCoverage=complete` and `judgementCoverage=exhaustive`. Otherwise it exposes `recallAtKJudgedPool` and `ndcgAtKJudgedPool`, explicitly scoped to the judged pool. Precision@K and MRR@K remain exact because the evaluator requires the retrieved historical top-K items to be judged. `noRelevantJudgedInPool` describes only the judged pool, not necessarily the whole course, unless the coverage is exhaustive.

The adjacent JSON file is a synthetic dataset example, not a JSON Schema or a real-course quality claim.
## Metrics and audit

- Precision@K: relevant retrieved groups divided by configured K (fixed denominator).
- Recall@K: relevant retrieved groups divided by all relevant historical groups; emitted as an exact full-corpus metric only for complete + exhaustive coverage. Otherwise use `Recall@KJudgedPool`.
- MRR@K: reciprocal rank of the first relevant result.
- nDCG@K: graded ranking quality using gain 2^relevance - 1; exact full-corpus nDCG requires complete + exhaustive coverage, otherwise `nDCG@KJudgedPool` is reported.
- Future leakage: selected future groups; must remain zero.
- Current overlap: evidence overlapping current incremental ranges; must remain zero.
- Out of scope: foreign course or target-note rows; these are excluded before retrieval and must never be selected.
- Character usage and selected archive IDs support prompt-budget and evidence-level audits.

Cases with no relevant judged items use null for Recall and nDCG; MRR@K is zero when no relevant item appears in the judged top K. Recall/nDCG pool averages exclude no-relevant-pool cases, while MRR@K and Precision@K include all cases. Reported averages are macro averages across cases, not pooled per-row scores. Full-corpus Recall/nDCG averages are available only when the full archive corpus is exhaustively judged; otherwise the report exposes judged-pool averages and leaves full-corpus fields null.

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
