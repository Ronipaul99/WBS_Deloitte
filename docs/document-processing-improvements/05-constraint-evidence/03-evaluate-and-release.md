# 5.3 Evaluate answer quality and release

[Implementation index](../README.md)

**Outcome.** A reviewer can decide whether the updated Constraints section is more complete, grounded, and affordable to serve.

## Verification

1. Run baseline and candidate on identical stored vectors and active runs. Keep the model, decoding settings and output budget fixed where supported. Record service versions and repeat variable model responses. Compare the final text as well as retrieval candidates.
2. Score expected constraints found divided by labelled constraints, supported factual claims divided by all factual claims, correct units and values, valid citation pages, unsupported-category behavior and total Q005 latency. Track candidate count, reranker calls and input tokens for cost attribution.
3. On the reference RFP require both the page 11 PPA term and applicable page 26 deposit conditions with valid quotes. Review page and clause relevance manually. Earnest-money alternatives cannot be merged into one amount. Include a source with contradictory numbers for different cases, a cross-page exception, a scanned table and a document without relevant constraints.
4. From `backend` run `.\.venv\Scripts\python.exe -m pytest tests/test_hybrid_retrieval.py tests/test_external_summary_import.py`. In the external service run its query-plan and prompt-budget tests. In staging, submit through the normal application flow, import the seven sections, open review, and inspect Q005 citations and the limited-evidence indicator. Local test success alone cannot verify the external service's selected passages.
5. Promote after the candidate improves held-out coverage, preserves critical facts, introduces no unsupported claims in the reviewed set, and stays within the agreed summary latency and token budgets. Include baseline and candidate values in the release decision.

## Rollout and recovery

Version the Q005 retrieval/prompt change in the external service. Canary new requests and compare results by version. Continue to open previously imported summaries at their saved revisions. Revert the external query plan if grounding or latency regresses. Existing document vectors and human-reviewed summaries require no rewrite.
