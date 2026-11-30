# 4.3 Verify retrieval parity and roll out

[Implementation index](../README.md)

**Outcome.** The worker processes representative documents faster while preserving citations, rankings and retry behavior.

## Verification

1. From `backend` run `.\.venv\Scripts\python.exe -m pytest tests/test_embedding_types.py tests/test_fastembed_provider.py tests/test_ingestion_orchestrator.py`. Also exercise the repository's staging, reconciliation and activation tests on the same worker build.
2. Replay the step 1 documents on the target worker image and CPU class. Compare every vector by original ordinal, its canonical hash, finite values, dimensions, norm, cosine similarity and maximum component difference. Audit exact differences before rounding. Use the persistence comparator when evaluating an old partially staged run.
3. Compare held-out per-question rankings and expected citation pages. The 110-page RFP should retain the PPA and earnest-money hits and its established hybrid Recall@5 of at least 17/20. Track other documents independently. Investigate any loss of a critical clause even if aggregate recall improves. [Reference benchmark](../../document-ingestion-vector-storage-steps/native-pdf-quality-fix-plan.md)
4. Run a complete ingestion on disposable storage. Check actual chunk/vector pairings, count, active-run pointer, read scope, and idempotent retry. During a simulated interruption the prior active run should remain readable until the new one activates.
5. Record median warm embedding duration across repeated alternating runs, total worker time and peak memory. Release when performance improves repeatably, quality checks pass and the worker stays within its memory budget.

## Collect release evidence

Run the [step 1 replay](01-baseline.md#run-the-offline-replay) in the candidate image on an isolated runner of the target CPU class. Use at least two trials per order, the deployed thread and batch settings, and the same verified model files. The report records warm duration and peak RSS per trial and exact vector and persistence comparisons per ordinal. Check `matches_first_trial_exactly` on each trial and `persistence_exact_match` on each vector before handing a partial run to the candidate. Record the image digest and worker memory limit with the report.

Submit each labelled document to the previous and candidate images with disposable database and object storage. Record elapsed time from worker start through activation and peak worker memory for each image. Run [the storage audit](../../../backend/scripts/verify_pdf_quality_storage.py) against both active runs using the same labelled questions and canonical artifacts. Compare per-question top-five ordinals and pages, the four PPA and EMD checks, the RFP's 17/20 hybrid recall threshold, and the independent results for the remaining cases. The audit reads the active PostgreSQL chunks and calls the production hybrid retriever. The replay labels archived PostgreSQL evidence and offline retrieval previews separately.

Run the staging and activation tests on the candidate build. `test_length_order_resumes_ordinal_stage_without_exposing_partial_run` simulates interruption after one committed batch and checks previous-run visibility, candidate reconciliation, tenant/project/document scoping, and idempotent retry. Run `tests/test_vector_persistence_postgres.py` on a disposable PostgreSQL database at its pinned revision (`e71c4a9b203d`) using the restricted runtime role and the test's `STEP10_POSTGRES_*` settings. Rehearse full ingestion and run the storage audit on a separate disposable database migrated to the candidate's current head.

## Rollout and recovery

Canary with newly submitted jobs on the candidate worker image. Track errors, timing and retrieval checks by release. For a regression, route new work to the previous worker, drain or recover in-flight jobs according to their verified retry compatibility and keep the existing active indexes available. This change can benefit future ingestions without a bulk re-index.

Verify canary queue isolation and retain the previous image before routing traffic. Keep the candidate on evaluation jobs while any release evidence is pending. On rollback, return new submissions to the previous worker and confirm the active indexes and queued-job recovery before resuming the rollout.
