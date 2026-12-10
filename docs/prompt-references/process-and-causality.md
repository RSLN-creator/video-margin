# Process and causality

## When it helps

Use when the source establishes a sequence, dependency, state transition or cause-effect relation. A Mermaid diagram may be useful if it makes the order easier to understand than prose.

## Example

~~~mermaid
flowchart TD
  A[Input condition] --> B[System response]
  B --> C[Measured output]
  C --> D[Interpretation]
~~~

Accompany the diagram with only the explanation needed to clarify why one stage leads to the next. If the material is merely a list without causal links, use a numbered list instead.

## Quality checks

- Every arrow must represent an evidenced relationship.
- Preserve branch conditions and feedback loops when they matter.
- Do not invent steps to make a diagram look complete.
- Keep the prose and diagram consistent; avoid duplicate restatement.