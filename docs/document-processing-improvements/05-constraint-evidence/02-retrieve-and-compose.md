# 5.2 Retrieve constraints and compose a cited answer

[Implementation index](../README.md) · [Next step](03-evaluate-and-release.md)

**Outcome.** Q005 produces one constraints section whose claims retain the source party, value, unit and applicability condition.

## Implementation in the external summary service

1. Route only Q005 to a query plan covering technical, regulatory, environmental, safety, financial, schedule, geographic, resource and contractual obligations. Start with compact, category-specific queries. For example, financial retrieval can include earnest money, deposit, validity and exemptions. Build queries from the question and document terminology; expected test answers and page numbers belong exclusively in evaluation.
2. Retrieve from the same authorized active run. The local [hybrid retriever](../../../backend/app/services/ingestion/retrieval.py) is a reference implementation. If the external service uses another retriever, adapt its scoped search interface there. Bound candidate count and concurrency, merge duplicate chunk IDs across categories, and rerank the reduced set. Measure the cost before allowing nine expensive independent reranking passes.
3. Use the heading path when interpreting the passage. Expand a hit with a same-clause continuation, table header, or exception only when source metadata establishes the connection. Ordinal adjacency alone cannot establish it. Keep each excerpt attached to its own original chunk ID and source pages.
4. Allocate the available model-input budget across supported categories. Remove repeated overlaps first, preserve complete clauses and unit labels, and keep alternate values when they apply to different cases. Mark actual context truncation accurately. Store the selected evidence IDs for evaluation within the authorized trace.
5. Generate a single Q005 section. Require each factual obligation to cite a verbatim source excerpt. For mixed coverage, describe supported categories and say where evidence was insufficient. If no evidence supports the section, use `insufficient_evidence` and an empty citation list. Keep citation numbers consecutive, page union correct, and content within the existing section limit. [Result contract](../../../backend/app/schemas/external_summary_result.py)
6. Validate the generated result with the current [import checks](../../../backend/app/services/external_summary_import.py). Every cross-chunk claim needs support from its actual source chunks. Preserve structured-summary approval and downstream workflow behavior.

## Checkpoint

The same existing vectors can support the trial. Inspect one positive, conditional, conflicting and unsupported example end to end before expanding the evaluation.
