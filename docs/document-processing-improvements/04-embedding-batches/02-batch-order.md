# 4.2 Batch by length and restore source order

[Implementation index](../README.md) · [Next step](03-parity-and-rollout.md)

**Outcome.** Short passages embed together, and each vector returns to the exact chunk that produced it.

## Implementation

1. Implement ordering at [embed_canonical_chunks](../../../backend/app/services/ingestion/embeddings/base.py), after its existing canonical ordinal and input-count validation. This layer already has the token counts. Preserve the generic provider interface used by question-bank seeding, readiness and query embedding.
2. Build an ordered list of source indices sorted by `(chunk.token_count, chunk.ordinal)`. Pass the corresponding chunk texts in a single call to `provider.embed_documents`. Let the [provider](../../../backend/app/services/ingestion/embeddings/fastembed_provider.py) retain aggregate limits, batch size, process-local model reuse and its concurrency semaphore.
3. Check output cardinality, allocate a result slot for each original index, then scatter each returned vector to its source index. Construct the final embedded items in canonical ordinal order. For token lengths 210, 15 and 90, the call order is 1, 2, 0; the output must still pair chunks 0, 1, 2 with their own vectors.
4. Keep ties deterministic. Handle empty input, one item, a partial final batch and repeated text with different source references. Use positions rather than text as the mapping key. Propagate invalid output or batch failure before handing anything to the persistence repository.
5. Keep source text, declared token counts, canonical chunk hashes, model revision and formatting identical. Confirm retry parity against the repository's actual vector comparison before allowing a changed worker to resume a partially staged run. If batch composition produces incompatible vectors, finish in-flight runs with their original implementation or introduce an explicit versioned processing policy.

## Checkpoint

Add a deterministic fake provider in [embedding type tests](../../../backend/tests/test_embedding_types.py) that encodes input identity. Assert the provider receives length order and downstream code sees the correct original pairs. Include equal lengths, duplicates, invalid ordinals, a short provider result and an exception in processing.
