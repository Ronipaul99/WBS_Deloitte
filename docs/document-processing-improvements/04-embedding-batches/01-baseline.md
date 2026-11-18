# 4.1 Build a comparable baseline

[Implementation index](../README.md) · [Next step](02-batch-order.md)

**Outcome.** The worker team has a repeatable baseline that isolates embedding inference time and captures retrieval quality.

## Implementation

1. Use an authorized representative set containing a native RFP, a mixed or scanned PDF, a table-heavy source and a short document. Save ordered chunk ordinals, canonical hashes, token counts, model/tokenizer revisions and formatting identity. Use disposable evaluation storage and the packaged offline model.
2. Run the existing [canonical embedding path](../../../backend/app/services/ingestion/embeddings/base.py) in ordinal order. Fix CPU allocation, thread count, batch size, provider and model files for both runs. Record cold initialization separately, warm the model consistently and alternate baseline/candidate runs to reduce ordering bias.
3. Capture embedding-only elapsed time, time per batch, peak memory, chunk count and end-to-end ingestion duration. Compute padded token positions as batch count of items times the longest token length in that batch, summed across batches. Use this as a work estimate.
4. For the labelled questions, save exact-cosine top five by ordinal, hybrid results separately, expected pages, vector dimensions and similarity scores. Include negative questions and numeric facts with similar wording. Use the [existing quality verification tooling](../../../backend/scripts/verify_pdf_quality_storage.py) against evaluation data.
5. Reference result from the prior local replay: 391 chunks took 195.96 seconds in document order and 130.57 seconds in length order with one CPU thread. Both runs retrieved labelled evidence for 17 of 20 exact-cosine queries and had identical top-five order on those queries. Treat these as one-document observations.

## Checkpoint

Both variants receive the exact same chunk texts. Baseline evidence contains model identity, timings and per-question outcomes so a lost critical clause remains visible even if aggregate recall is flat.

## Run the offline replay

Prepare each case with its canonical chunk artifact from `scripts.evaluate_native_pdf_quality`
and a labelled question file. Use the native RFP, mixed or scanned source, table-heavy source,
and short document as separate cases. Keep the manifest and inputs in disposable private
evaluation storage. Paths in the manifest resolve relative to the manifest file.

```json
[
  {
    "id": "native-rfp",
    "category": "native RFP",
    "artifact": "canonical-rfp.json",
    "questions": "rfp-questions.json",
    "storage_report": "rfp-disposable-postgres-audit.json",
    "ingestion_timing": {
      "seconds": 271.6,
      "source": "Recorded worker start through completed activation"
    }
  }
]
```

From `backend`, use the approved SHA-256 pin for the offline model manifest and choose a new
report path in the evaluation directory.

```powershell
.\.venv\Scripts\python.exe -m scripts.benchmark_embedding_baseline `
  --corpus .data/evaluation/corpus.json `
  --model .data/question-bank-model/verified-bge `
  --manifest-sha256 '<approved-manifest-sha256>' `
  --output .data/evaluation/embedding-baseline.json `
  --cpus 1 --threads 1 --batch-size 32 --repeats 2
```

Keep the storage audit and ingestion timing fields optional. Use the output of
`scripts.verify_pdf_quality_storage` from a disposable PostgreSQL evaluation for
`storage_report`. The replay reports that archived hybrid result separately from its offline
lexical and cosine preview. Use `--rerank` when the offline reranker package is installed at
its configured path. Record ingestion time from the matching completed run's start and
activation timestamps. A case without a recorded ingestion run leaves that duration empty.

The report contains per-batch timings, sampled peak process RSS, model and tokenizer pins,
and ordered chunk hashes. It records per-question evidence results from the first trial of
each ordering and keeps individual warm trials for the timing comparison. It omits source
and question text.
