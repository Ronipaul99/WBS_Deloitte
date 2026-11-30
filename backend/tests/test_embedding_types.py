import math
from dataclasses import FrozenInstanceError

import pytest
from chunking_fixtures import CharacterTokenizer, extraction_result

from app.services.ingestion.chunk_types import ChunkingPolicy
from app.services.ingestion.chunking import DocumentChunker
from app.services.ingestion.embeddings.base import (
    EmbeddingPolicy,
    EmbeddingVector,
    embed_canonical_chunks,
)
from app.services.ingestion.errors import EmbeddingError, EmbeddingErrorCode
from app.services.ingestion.types import ConfirmedDocumentFormat


def vector(value: float = 0.25) -> EmbeddingVector:
    return EmbeddingVector((value for _ in range(384)), dimensions=384)


def canonical_chunks(*texts: str):
    if not texts:
        return ()
    source = extraction_result(
        ConfirmedDocumentFormat.DOCX,
        [{"text": text, "heading_path": (f"Section {index}",)} for index, text in enumerate(texts)],
    )
    policy = ChunkingPolicy(
        target_tokens=400,
        overlap_tokens=50,
        maximum_content_tokens=480,
        formatting_headroom_tokens=32,
        maximum_chunks=100,
        maximum_source_references=20,
        maximum_characters=10_000,
        maximum_heading_depth=8,
        maximum_heading_label_characters=100,
        maximum_warnings=10,
    )
    return DocumentChunker(tokenizer=CharacterTokenizer(), policy=policy).chunk(source).chunks


class RecordingProvider:
    provider_name = "fastembed"
    model_name = "BAAI/bge-small-en-v1.5"
    model_revision = "aa8f8b060edb00e03bfdd08813a2949946c8ba55"
    dimensions = 384
    formatting_version = "bge-small-en-v1.5-format-v1"

    def __init__(self):
        self.calls: list[tuple[str, ...]] = []
        self.vectors: tuple[EmbeddingVector, ...] = ()

    def embed_documents(self, texts):
        self.calls.append(tuple(texts))
        # Include the input position to distinguish separate chunks containing identical text.
        self.vectors = tuple(
            vector((ord(text[0]) + index) / 1_000) for index, text in enumerate(texts)
        )
        return self.vectors

    def embed_query(self, text):
        return vector()


def test_embedding_vector_is_finite_dimensioned_immutable_and_redacted() -> None:
    result = vector()

    assert result.dimensions == 384
    assert all(math.isfinite(value) for value in result.values)
    assert "0.25" not in repr(result)
    with pytest.raises(FrozenInstanceError):
        result.values = ()


@pytest.mark.parametrize(
    "values",
    [
        [0.0] * 383,
        [0.0] * 385,
        [0.0] * 383 + [float("nan")],
        [0.0] * 383 + [float("inf")],
        [0.0] * 383 + [True],
        [0.0] * 383 + ["0.1"],
        [0.0] * 383 + [1 + 2j],
    ],
)
def test_embedding_vector_rejects_invalid_runtime_output(values) -> None:
    with pytest.raises(EmbeddingError) as error:
        EmbeddingVector(values, dimensions=384)
    assert error.value.code is EmbeddingErrorCode.EMBEDDING_OUTPUT_INVALID


@pytest.mark.parametrize(
    ("texts", "input_order"),
    [
        (("L" * 208, "s" * 13, "m" * 88), (1, 2, 0)),
        (("longer", "same", "tied", "same", "a"), (4, 1, 2, 3, 0)),
        (("private synthetic scope content",), (0,)),
        ((), ()),
    ],
    ids=["length-order", "stable-ties-and-duplicates", "singleton", "empty"],
)
def test_canonical_chunk_handoff_preserves_order_identity_and_hides_payloads(texts, input_order):
    chunks = canonical_chunks(*texts)
    assert tuple(chunk.content for chunk in chunks) == texts
    provider = RecordingProvider()
    result = embed_canonical_chunks(
        chunks,
        provider=provider,
        policy=EmbeddingPolicy(batch_size=2),
    )

    assert provider.calls == [tuple(texts[index] for index in input_order)]
    assert tuple(item.ordinal for item in result.items) == tuple(chunk.ordinal for chunk in chunks)
    assert tuple(item.chunk_sha256 for item in result.items) == tuple(
        chunk.chunk_sha256 for chunk in chunks
    )
    assert all(
        result.items[source_index].chunk is chunks[source_index]
        and result.items[source_index].vector is provider.vectors[output_index]
        for output_index, source_index in enumerate(input_order)
    )
    assert result.metadata.model_revision == provider.model_revision
    assert result.metadata.formatting_version == provider.formatting_version
    rendered = repr(result)
    assert all(chunk.content not in rendered for chunk in chunks if len(chunk.content) > 1)
    assert all(str(v.values[0]) not in rendered for v in provider.vectors)


def test_canonical_handoff_rejects_missing_vectors_without_partial_result() -> None:
    class MissingProvider(RecordingProvider):
        def embed_documents(self, texts):
            return super().embed_documents(texts)[:-1]

    with pytest.raises(EmbeddingError) as error:
        embed_canonical_chunks(
            canonical_chunks("longer", "short"),
            provider=MissingProvider(),
            policy=EmbeddingPolicy(),
        )
    assert error.value.code is EmbeddingErrorCode.EMBEDDING_OUTPUT_INVALID


@pytest.mark.parametrize("indices", [(1, 0), (0, 0), (1,)])
def test_invalid_canonical_ordinals_never_reach_provider(indices) -> None:
    chunks = canonical_chunks("longer", "short")
    provider = RecordingProvider()
    with pytest.raises(EmbeddingError) as error:
        embed_canonical_chunks(
            (chunks[index] for index in indices), provider=provider, policy=EmbeddingPolicy()
        )
    assert error.value.code is EmbeddingErrorCode.DOCUMENT_EMBEDDING_FAILED
    assert provider.calls == []


def test_excess_canonical_input_never_reaches_provider() -> None:
    provider = RecordingProvider()
    with pytest.raises(EmbeddingError) as error:
        embed_canonical_chunks(
            canonical_chunks("longer", "short"),
            provider=provider,
            policy=EmbeddingPolicy(maximum_inputs=1),
        )
    assert error.value.code is EmbeddingErrorCode.DOCUMENT_EMBEDDING_LIMIT_EXCEEDED
    assert provider.calls == []


def test_provider_failure_propagates_without_partial_result() -> None:
    failure = EmbeddingError(EmbeddingErrorCode.DOCUMENT_EMBEDDING_FAILED)

    class FailingProvider(RecordingProvider):
        def embed_documents(self, texts):
            super().embed_documents(texts)
            raise failure

    with pytest.raises(EmbeddingError) as error:
        embed_canonical_chunks(
            canonical_chunks("longer", "short"),
            provider=FailingProvider(),
            policy=EmbeddingPolicy(batch_size=1),
        )
    assert error.value is failure
