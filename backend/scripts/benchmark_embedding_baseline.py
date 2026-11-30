"""Replay authorized, local canonical chunk artifacts with the packaged embedding model.

The corpus JSON lists cases with id, category, artifact and questions paths relative
to the manifest. An optional storage_report is the saved output of
scripts.verify_pdf_quality_storage from a disposable PostgreSQL evaluation.
Run as a module from backend. The output excludes document and question text.
"""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import math
import os
import platform
import statistics
import threading
import time
from dataclasses import asdict
from itertools import batched
from pathlib import Path
from typing import NamedTuple

from app.core.config import Settings
from app.services.ingestion.chunk_types import (
    CanonicalChunk,
    ChunkingPolicy,
    ChunkSourceReference,
    ChunkWarningCode,
    SourceReferenceRole,
)
from app.services.ingestion.chunking import canonical_chunk_sha256
from app.services.ingestion.embeddings.base import (
    EmbeddedChunk,
    EmbeddingPolicy,
    EmbeddingVector,
    embed_canonical_chunks,
)
from app.services.ingestion.embeddings.fastembed_provider import FastEmbedProvider
from app.services.ingestion.tokenizer import LocalBgeTokenizer
from app.services.ingestion.types import ExtractionMethod
from scripts.evaluate_native_pdf_quality import evaluate_queries

WARMUP_TEXT = "Offline embedding baseline warm-up."
RSS_SAMPLE_SECONDS = 0.025


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def benchmark_settings(model: Path, manifest_sha256: str, *, batch_size: int, threads: int):
    manifest_bytes = (model / "model-manifest.json").read_bytes()
    if hashlib.sha256(manifest_bytes).hexdigest() != manifest_sha256:
        raise ValueError("Model manifest does not match the supplied package pin.")
    manifest = json.loads(manifest_bytes)
    tokenizer_sha = next(
        row["sha256"] for row in manifest["files"] if row["path"] == "tokenizer.json"
    )
    return Settings(
        _env_file=None,
        embedding_model_path=str(model.resolve()),
        embedding_model_manifest_sha256=manifest_sha256,
        embedding_model_revision=manifest["model_revision"],
        embedding_tokenizer_revision=manifest["model_revision"],
        embedding_tokenizer_sha256=tokenizer_sha,
        embedding_batch_size=batch_size,
        embedding_cpu_threads=threads,
        embedding_max_concurrent_batches=1,
    )


def fixed_cpu_allocation(count: int) -> list[int]:
    if os.name == "nt":
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.GetCurrentProcess.restype = ctypes.c_void_p
        process = kernel.GetCurrentProcess()
        allowed, system = ctypes.c_size_t(), ctypes.c_size_t()
        kernel.GetProcessAffinityMask.argtypes = (
            ctypes.c_void_p,
            ctypes.POINTER(ctypes.c_size_t),
            ctypes.POINTER(ctypes.c_size_t),
        )
        if not kernel.GetProcessAffinityMask(process, ctypes.byref(allowed), ctypes.byref(system)):
            raise ctypes.WinError(ctypes.get_last_error())
        available = [cpu for cpu in range(allowed.value.bit_length()) if allowed.value & (1 << cpu)]
        if not 0 < count <= len(available):
            raise ValueError("Requested CPUs exceed available affinity.")
        cpus = available[:count]
        kernel.SetProcessAffinityMask.argtypes = (ctypes.c_void_p, ctypes.c_size_t)
        if not kernel.SetProcessAffinityMask(process, sum(1 << cpu for cpu in cpus)):
            raise ctypes.WinError(ctypes.get_last_error())
        return cpus
    available = sorted(os.sched_getaffinity(0))
    if not 0 < count <= len(available):
        raise ValueError("Requested CPUs exceed available affinity.")
    cpus = available[:count]
    os.sched_setaffinity(0, cpus)
    return cpus


class WindowsMemory(ctypes.Structure):
    _fields_ = [
        ("cb", ctypes.c_ulong),
        ("page_fault_count", ctypes.c_ulong),
        *(
            (name, ctypes.c_size_t)
            for name in (
                "peak_working_set",
                "working_set",
                "peak_paged_pool",
                "paged_pool",
                "peak_non_paged_pool",
                "non_paged_pool",
                "pagefile_usage",
                "peak_pagefile_usage",
            )
        ),
    ]


def rss_reader():
    if os.name == "nt":
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        psapi = ctypes.WinDLL("psapi", use_last_error=True)
        kernel.GetCurrentProcess.restype = ctypes.c_void_p
        process = kernel.GetCurrentProcess()
        psapi.GetProcessMemoryInfo.argtypes = (
            ctypes.c_void_p,
            ctypes.POINTER(WindowsMemory),
            ctypes.c_ulong,
        )

        def working_set():
            data = WindowsMemory(cb=ctypes.sizeof(WindowsMemory))
            if not psapi.GetProcessMemoryInfo(process, ctypes.byref(data), data.cb):
                raise ctypes.WinError(ctypes.get_last_error())
            return data.working_set

        return working_set
    page_size = os.sysconf("SC_PAGE_SIZE")

    def working_set():
        return int(Path("/proc/self/statm").read_text(encoding="ascii").split()[1]) * page_size

    return working_set


class TimedProvider(FastEmbedProvider):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.batch_seconds: list[float] = []

    def initialize(self) -> float:
        start = time.perf_counter()
        self._engine_for_process()
        return time.perf_counter() - start

    def _embed_batch(self, engine, texts):
        started = time.perf_counter()
        vectors = super()._embed_batch(engine, texts)
        self.batch_seconds.append(time.perf_counter() - started)
        return vectors


class CorpusCase(NamedTuple):
    case_id: str
    category: str
    source_hash: str
    chunks: tuple[CanonicalChunk, ...]
    questions: list[dict]
    archived_hybrid: dict | None
    ingestion: dict | None


def load_case(entry, root: Path, policy: ChunkingPolicy, tokenizer, identity) -> CorpusCase:
    artifact = read_json(root / entry["artifact"])
    chunking = artifact["chunking"]
    source_hash = chunking["source_content_sha256"]
    version = chunking["chunker_version"]
    if (
        artifact["source_sha256"] != source_hash
        or artifact["manifest_sha256"] != identity["manifest_sha256"]
        or artifact["tokenizer_sha256"] != identity["tokenizer_sha256"]
        or chunking["tokenizer_name"] != tokenizer.name
        or chunking["tokenizer_revision"] != tokenizer.revision
        or any(
            artifact["model_identity"][key] != identity[key]
            for key in ("provider", "model", "revision", "formatting_version")
        )
    ):
        raise ValueError(f"{entry['id']}: source or model identity differs from the replay pin.")
    chunks = []
    for ordinal, row in enumerate(chunking["chunks"]):
        refs = row["source_references"]
        digest = canonical_chunk_sha256(
            content=row["content"],
            heading_path=row["heading_path"],
            source_references=refs,
            chunker_version=version,
            tokenizer_name=tokenizer.name,
            tokenizer_revision=tokenizer.revision,
            source_content_sha256=source_hash,
            confirmed_format=chunking["confirmed_format"],
        )
        if (
            row["ordinal"] != ordinal
            or row["chunk_sha256"] != digest
            or row["token_count"] != tokenizer.count(row["content"])
        ):
            raise ValueError(f"{entry['id']}: canonical identity differs at ordinal {ordinal}.")
        chunks.append(
            CanonicalChunk(
                ordinal=ordinal,
                content=row["content"],
                token_count=row["token_count"],
                chunk_sha256=digest,
                heading_path=row["heading_path"],
                source_references=[
                    ChunkSourceReference(
                        **{
                            **ref,
                            "role": SourceReferenceRole(ref["role"]),
                            "extraction_method": ExtractionMethod(ref["extraction_method"]),
                        }
                    )
                    for ref in refs
                ],
                warning_codes=[ChunkWarningCode(code) for code in row["warning_codes"]],
                policy=policy,
            )
        )
    questions = read_json(root / entry["questions"])
    if not chunks or not questions or len({q["id"] for q in questions}) != len(questions):
        raise ValueError(f"{entry['id']}: supply chunks and unique labelled question IDs.")
    archived = None
    if entry.get("storage_report"):
        report = read_json(root / entry["storage_report"])
        run = report["run"]
        if (
            run["status"] != "COMPLETED"
            or run["document_content_sha256"] != source_hash
            or report["active_chunk_count"] != len(chunks)
            or run["chunker_version"] != version
            or run["embedding_model_revision"] != identity["revision"]
            or run["embedding_formatting_version"] != identity["formatting_version"]
            or run["embedding_dimensions"] != identity["dimensions"]
        ):
            raise ValueError(f"{entry['id']}: archived storage report identity differs.")
        archived = {
            "scope": "archived PostgreSQL verification, separate from this replay",
            "recall_at_5": report["recall_at_5"],
            "questions": [
                {key: result.get(key) for key in ("id", "expected_pages", "top5", "hit")}
                for result in report["evaluation"]
            ],
        }
    return CorpusCase(
        entry["id"],
        entry["category"],
        source_hash,
        tuple(chunks),
        questions,
        archived,
        entry.get("ingestion_timing"),
    )


def replay(case: CorpusCase, provider: TimedProvider, policy: EmbeddingPolicy, order_name: str):
    chunks = case.chunks
    order = list(range(len(chunks)))
    if order_name == "length":
        order.sort(key=lambda i: (chunks[i].token_count, chunks[i].ordinal))
    provider.embed_documents((WARMUP_TEXT,))
    provider.batch_seconds.clear()
    sample_rss = rss_reader()
    peak_bytes = sample_rss()
    done = threading.Event()

    def sample_memory():
        nonlocal peak_bytes
        while not done.wait(RSS_SAMPLE_SECONDS):
            peak_bytes = max(peak_bytes, sample_rss())

    sampler = threading.Thread(target=sample_memory)
    sampler.start()
    started = time.perf_counter()
    try:
        if order_name == "ordinal":
            # Reproduce the previous provider call independently of the worker's ordering.
            returned = provider.embed_documents(tuple(chunk.content for chunk in chunks))
            vectors = [vector.values for vector in returned]
            if len(vectors) != len(chunks):
                raise ValueError("Ordinal reference has an invalid vector count.")
        else:
            embedded = embed_canonical_chunks(chunks, provider=provider, policy=policy)
            vectors = [item.vector.values for item in embedded.items]
    finally:
        elapsed = time.perf_counter() - started
        done.set()
        sampler.join()
    peak_bytes = max(peak_bytes, sample_rss())
    batches = [
        {
            "seconds": seconds,
            "input_count": len(indices),
            "padded_token_positions": len(indices) * max(chunks[i].token_count for i in indices),
        }
        for indices, seconds in zip(
            batched(order, policy.batch_size), provider.batch_seconds, strict=True
        )
    ]
    return vectors, {
        "order": order_name,
        "embedding_seconds": elapsed,
        "peak_sampled_rss_bytes": peak_bytes,
        "padded_token_positions": sum(batch["padded_token_positions"] for batch in batches),
        "batches": batches,
    }


def compare_vectors(chunks, ordinal_vectors, length_vectors, dimensions):
    from app.models.domain import DocumentChunk
    from app.services.ingestion.repository import VectorPersistenceRepository

    repository = VectorPersistenceRepository(None)
    comparisons = []
    for chunk, ordinal, length in zip(chunks, ordinal_vectors, length_vectors, strict=True):
        before = repository._record(
            EmbeddedChunk(chunk, EmbeddingVector(ordinal, dimensions=dimensions))
        )
        after = repository._record(
            EmbeddedChunk(chunk, EmbeddingVector(length, dimensions=dimensions))
        )
        row = DocumentChunk(**asdict(before), block_type="canonical_chunk")
        ordinal_norm = math.hypot(*ordinal)
        length_norm = math.hypot(*length)
        cosine = (
            math.fsum(a * b for a, b in zip(ordinal, length, strict=True))
            / (ordinal_norm * length_norm)
            if ordinal_norm and length_norm
            else None
        )
        comparisons.append(
            {
                "ordinal": chunk.ordinal,
                "chunk_sha256": chunk.chunk_sha256,
                "dimensions": dimensions,
                "finite_values": all(map(math.isfinite, (*ordinal, *length))),
                "ordinal_norm": ordinal_norm,
                "length_norm": length_norm,
                "cosine_similarity": cosine,
                "raw_exact_match": ordinal == length,
                "raw_max_component_difference": max(
                    abs(a - b) for a, b in zip(ordinal, length, strict=True)
                ),
                "float32_max_component_difference": max(
                    abs(a - b) for a, b in zip(before.embedding, after.embedding, strict=True)
                ),
                "persistence_exact_match": repository._row_matches(row, after),
            }
        )
    return comparisons


def evaluate_case(case, provider, policy, *, repeats, rerank):
    trials = []
    quality = {}
    first_vectors = {}
    for repeat in range(repeats):
        orders = ("ordinal", "length") if repeat % 2 == 0 else ("length", "ordinal")
        for order_name in orders:
            vectors, timing = replay(case, provider, policy, order_name)
            print(
                f"{case.case_id} trial {repeat + 1} {order_name}: "
                f"{timing['embedding_seconds']:.2f} s",
                flush=True,
            )
            timing["matches_first_trial_exactly"] = vectors == first_vectors.setdefault(
                order_name, vectors
            )
            trials.append(timing)
            if order_name not in quality:
                evaluations = evaluate_queries(
                    case.chunks,
                    vectors,
                    case.questions,
                    provider,
                    rerank=rerank,
                    emit_progress=False,
                )
                quality[order_name] = [
                    {
                        **{
                            key: row.get(key)
                            for key in (
                                "id",
                                "split",
                                "expected_pages",
                                "relevant_ordinals",
                                "exact_cosine_top5",
                                "hybrid_top5_details",
                                "semantic_hit",
                                "hybrid_preview_hit",
                                "scope",
                            )
                        },
                        "answerable": bool(row.get("expected_regex")),
                    }
                    for row in evaluations
                ]
    return {
        "id": case.case_id,
        "category": case.category,
        "source_sha256": case.source_hash,
        "chunk_count": len(case.chunks),
        "chunks": [
            {"ordinal": c.ordinal, "sha256": c.chunk_sha256, "token_count": c.token_count}
            for c in case.chunks
        ],
        "end_to_end_ingestion": case.ingestion,
        "warm_trials": trials,
        "median_embedding_seconds": {
            order: statistics.median(t["embedding_seconds"] for t in trials if t["order"] == order)
            for order in quality
        },
        "quality": quality,
        "vector_parity": compare_vectors(
            case.chunks, first_vectors["ordinal"], first_vectors["length"], provider.dimensions
        ),
        "archived_postgres_hybrid": case.archived_hybrid,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--corpus", type=Path, required=True)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--manifest-sha256", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--cpus", type=int, default=1)
    parser.add_argument("--threads", type=int, default=1)
    parser.add_argument("--batch-size", type=int, default=32)
    parser.add_argument("--repeats", type=int, default=2)
    parser.add_argument("--rerank", action="store_true", help="Use the packaged offline reranker")
    args = parser.parse_args()
    if args.repeats < 1 or not 0 < args.threads <= args.cpus:
        parser.error("Choose positive repeats and no more threads than allocated CPUs.")
    if args.output.exists():
        parser.error("Choose a new disposable report path.")
    cpus = fixed_cpu_allocation(args.cpus)
    settings = benchmark_settings(
        args.model,
        args.manifest_sha256,
        batch_size=args.batch_size,
        threads=args.threads,
    )
    policy = EmbeddingPolicy.from_settings(settings)
    provider = TimedProvider.from_settings(settings)
    tokenizer = LocalBgeTokenizer.from_settings(settings)
    identity = {
        "provider": provider.provider_name,
        "model": provider.model_name,
        "revision": provider.model_revision,
        "dimensions": provider.dimensions,
        "formatting_version": provider.formatting_version,
        "tokenizer_name": tokenizer.name,
        "tokenizer_revision": tokenizer.revision,
        "tokenizer_sha256": settings.embedding_tokenizer_sha256,
        "manifest_sha256": settings.embedding_model_manifest_sha256,
    }
    entries = read_json(args.corpus)
    if not entries or len({entry["id"] for entry in entries}) != len(entries):
        parser.error("Supply a nonempty corpus with unique case IDs.")
    chunk_policy = ChunkingPolicy.from_settings(settings)
    cases = [
        load_case(entry, args.corpus.parent, chunk_policy, tokenizer, identity) for entry in entries
    ]
    report = {
        "model_identity": identity,
        "runtime": {
            "system": platform.platform(),
            "architecture": platform.machine(),
            "cpu_affinity": cpus,
            "threads": args.threads,
            "batch_size": args.batch_size,
            "repeats_per_order": args.repeats,
            "rss_sample_interval_seconds": RSS_SAMPLE_SECONDS,
        },
        "cold_model_initialization_seconds": provider.initialize(),
        "cases": [],
    }
    for case in cases:
        report["cases"].append(
            evaluate_case(case, provider, policy, repeats=args.repeats, rerank=args.rerank)
        )
        print(
            f"Completed embedding replay for {case.case_id} ({len(case.chunks)} chunks).",
            flush=True,
        )
    with args.output.open("x", encoding="utf-8") as output:
        json.dump(report, output, indent=2, allow_nan=False)


if __name__ == "__main__":
    main()
