# 4.3 Verify retrieval parity and roll out

[Implementation index](../README.md)

**Outcome.** The worker processes representative documents faster while preserving citations, rankings and retry behavior.

## Verification

1. From `backend` run `.\.venv\Scripts\python.exe -m pytest tests/test_embedding_types.py tests/test_fastembed_provider.py tests/test_ingestion_orchestrator.py`. Also exercise the repository's staging, reconciliation and activation tests on the same worker build.
2. Replay the step 1 documents on the target worker image and CPU class. Compare every vector by original ordinal, its canonical hash, finite values, dimensions, norm, cosine similarity and maximum component difference. Audit exact differences before rounding. Use the persistence comparator when evaluating an old partially staged run.
3. Compare held-out per-question rankings and expected citation pages. The 110-page RFP should retain the PPA and earnest-money hits and its established hybrid Recall@5 of at least 17/20. Track other documents independently. Investigate any loss of a critical clause even if aggregate recall improves. [Reference benchmark](../../document-ingestion-vector-storage-steps/native-pdf-quality-fix-plan.md)
4. Run a complete ingestion on disposable storage. Check actual chunk/vector pairings, count, active-run pointer, read scope, and idempotent retry. During a simulated interruption the prior active run should remain readable until the new one activates.
5. Record median warm embedding duration across repeated alternating runs, total worker time and peak memory. Release when performance improves repeatably, quality checks pass and the worker stays within its memory budget.

## Rollout and recovery

Canary with newly submitted jobs on the candidate worker image. Track errors, timing and retrieval checks by release. For a regression, route new work to the previous worker, drain or recover in-flight jobs according to their verified retry compatibility and keep the existing active indexes available. This change can benefit future ingestions without a bulk re-index.
