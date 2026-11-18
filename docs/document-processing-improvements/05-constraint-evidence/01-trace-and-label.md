# 5.1 Trace the evidence and label the evaluation set

[Implementation index](../README.md) · [Next step](02-retrieve-and-compose.md)

**Outcome.** The summary-service owner can trace an ambiguous constraint answer from the source clause through retrieval, prompt assembly and final citation.

## Implementation

1. Keep Q005 as one user-facing Constraints question in the existing seven-section summary. Read its nine categories from the [question bank](../../../question_doc/question_bank.py). The application submits a document ID to an external service and imports the result. Locate the deployed retrieval, prompt-construction and generation entry points in that service before implementing the change. Its source is a dependency for this step. [Submission boundary](../../../backend/app/services/external_summary_transport.py)
2. For an authorized sample, pin the document, tenant/project scope, active processing run, question-set ID and external service version. Capture the selected chunk IDs, ranks, source pages, token budget before/after selection, truncation flag, answer status and cited chunk IDs. Keep document text in the authorized evaluation environment.
3. For each missed constraint, classify the first failing point: original clause absent from extraction, present in a chunk but absent from candidates, found but removed by token budgeting, included in the model input but omitted from the answer, or cited with the wrong scope/units. Apply retrieval changes to the relevant failure class.
4. Label expected evidence before tuning. In the 110-page reference RFP, cover PPA term on page 11 and the applicable earnest-money amounts and options on page 26. Record the original clause, units, obligation, party and exceptions. Add a similar clause with a different applicability condition and one category with no supporting evidence.
5. Reserve another document or a held-out set of clauses. Save the baseline answer, citation precision, supported-constraint coverage, truncation rate and elapsed time. The repository's hybrid benchmark is a comparison point; confirm what the external service actually uses.

## Checkpoint

The baseline identifies the exact stage where each labelled fact is lost and whether evidence was actually cut. A run with no evidence remains a valid evaluation case.
