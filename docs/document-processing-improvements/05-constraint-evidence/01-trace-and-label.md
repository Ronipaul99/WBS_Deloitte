# 5.1 Trace the evidence and label the evaluation set

[Implementation index](../README.md) · [Next step](02-retrieve-and-compose.md)

**Outcome.** The summary-service owner can trace an ambiguous constraint answer from the source clause through retrieval, prompt assembly and final citation.

## Implementation

1. Keep Q005 as one user-facing Constraints question in the existing seven-section summary. Read its nine categories from the [question bank](../../../question_doc/question_bank.py). The application submits a document ID to an external service and imports the result. Locate the deployed retrieval, prompt-construction and generation entry points in that service before implementing the change. Its source is a dependency for this step. [Submission boundary](../../../backend/app/services/external_summary_transport.py)
2. For an authorized sample, pin the document, tenant/project scope, active processing run, question-set ID and external service version. Capture the selected chunk IDs, ranks, source pages, token budget before/after selection, truncation flag, answer status and cited chunk IDs. Keep document text in the authorized evaluation environment.
3. For each missed constraint, classify the first failing point: original clause absent from extraction, present in a chunk but absent from candidates, found but removed by token budgeting, included in the model input but omitted from the answer, or cited with the wrong scope/units. Apply retrieval changes to the relevant failure class.
4. Label expected evidence before tuning. In the 110-page reference RFP, cover PPA term on page 11 and the applicable earnest-money amounts and options on page 26. Record the original clause, units, obligation, party and exceptions. Add a similar clause with a different applicability condition and one category with no supporting evidence.
5. Reserve another document or a held-out set of clauses. Save the baseline answer, citation precision, supported-constraint coverage, truncation rate and elapsed time. The repository's hybrid benchmark is a comparison point; confirm what the external service actually uses.

## Run the private evidence audit

From `backend`, run the evaluation script against the labelled source and the existing extraction and canonical chunk artifact. Keep these files and the report under `.data` in the authorized evaluation workspace. Choose a fresh output path for each replay.

```powershell
.\.venv\Scripts\python.exe -m scripts.trace_constraint_evidence `
  --labels .data/q005-trace-and-label/rfp-labels.json `
  --canonical .data/pdf-quality-candidates/candidate-full-v3.json `
  --output .data/q005-trace-and-label/rfp-source-audit-replay.json
```

The source audit checks each labelled span against its source page and the canonical chunks. The reference set contains the PPA term and the two EMD amounts with their different applicability conditions. The second EMD option and the instrument-validity clause are held out. The separate synthetic short-document case has no supporting safety evidence. The archived PostgreSQL audit provides the reference run pin and 17/20 hybrid Recall@5 for its own retrieval benchmark.

For an external-service baseline, add `--run <snapshot.json>` and `--trace <trace.json>` and choose a new output path. The input models live in [the evaluation script](../../../backend/scripts/trace_constraint_evidence.py).

- Export the active completed run snapshot independently under the authorized tenant. Its `scope` has the tenant, project, document, processing run and source digest. Its `chunks` contain the stored chunk `id`, `ordinal` and `chunk_sha256`.
- Export the trace from the deployed service with the same scope, Q005 and its question-set ID, deployed service build and retriever identity. Capture ranked candidates with real chunk IDs and pages. Record the evidence ranges before budgeting and the actual ranges sent to the model. Use zero-based Unicode character offsets into the canonical text with an exclusive end. Record the remaining token budgets, the truncation flag and the Q005 elapsed time.
- Attach the original seven-section `result`. In `review`, grade each labelled fact and cite the supporting citation numbers. Check values, units, party, applicability and exceptions against the original clauses. Record which citations support the baseline claims and whether the answer respected the labelled unsupported categories.

The report shows the first observed loss per fact and keeps the baseline answer and citation IDs in the private output. A missing span in the post-budget ranges identifies a cut only when the pre-budget evidence included it. Precision and coverage are undefined when their denominators are empty. Each case contributes one truncation observation to the baseline rate.

## Checkpoint

The baseline identifies the exact stage where each labelled fact is lost and whether evidence was actually cut. A run with no evidence remains a valid evaluation case.

The archived RFP source audit found all four labels in the extraction and canonical chunks. Diagnosing the production Q005 miss requires the external service's matching trace and the active run's chunk-ID snapshot. The service's deployed source is needed to add the trace at the retrieval, prompt and generation entry points.
