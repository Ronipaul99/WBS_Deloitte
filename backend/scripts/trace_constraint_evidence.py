"""Trace Q005 using private evaluation files. This command has no network or database access."""

from __future__ import annotations

import argparse
import json
import runpy
from collections import defaultdict
from pathlib import Path
from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from app.schemas.external_summary_result import ExternalSummaryResult

Digest = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
Count = Annotated[int, Field(ge=0)]
Positive = Annotated[int, Field(gt=0)]


class EvaluationInput(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True, allow_inf_nan=False)


class SourceSpan(EvaluationInput):
    page: Positive
    text: str = Field(min_length=1)


class FactLabel(EvaluationInput):
    id: str = Field(min_length=1)
    category: str
    split: Literal["development", "held_out"]
    evidence: list[SourceSpan] = Field(min_length=1)
    obligation: str = Field(min_length=1)
    party: str | None
    value: str | None
    unit: str | None
    applicability: str | None
    exceptions: str | None


class Labels(EvaluationInput):
    source_sha256: Digest
    facts: list[FactLabel]
    unsupported_categories: list[str] = Field(default_factory=list)


class Scope(EvaluationInput):
    tenant_id: UUID
    project_id: UUID
    document_id: UUID
    processing_run_id: UUID
    source_sha256: Digest


class PinnedChunk(EvaluationInput):
    id: UUID
    ordinal: Count
    chunk_sha256: Digest


class RunSnapshot(EvaluationInput):
    scope: Scope
    chunks: list[PinnedChunk] = Field(min_length=1)


class Candidate(EvaluationInput):
    chunk_id: UUID
    rank: Positive
    pages: list[Positive]


class Excerpt(EvaluationInput):
    chunk_id: UUID
    start: Count
    end: Positive


class FactReview(EvaluationInput):
    status: Literal["supported", "omitted", "wrong_scope_or_units"]
    citation_numbers: list[Positive] = Field(default_factory=list)


class Review(EvaluationInput):
    facts: dict[str, FactReview]
    supporting_citation_numbers: list[Positive]
    unsupported_categories_respected: bool | None = None


class Trace(EvaluationInput):
    scope: Scope
    question_id: Literal["Q005"]
    question_set_id: str
    service_version: str = Field(min_length=1)
    retriever: str = Field(min_length=1)
    elapsed_ms: Count
    remaining_tokens_before_selection: Count
    remaining_tokens_after_selection: Count
    truncated: bool
    candidates: list[Candidate]
    before_budget: list[Excerpt]
    in_prompt: list[Excerpt]
    result: ExternalSummaryResult
    review: Review


def question_definition() -> tuple[str, tuple[str, ...]]:
    bank_path = Path(__file__).resolve().parents[2] / "question_doc" / "question_bank.py"
    bank = runpy.run_path(str(bank_path))
    question = next(q for q in bank["QUESTIONS"] if q["question_id"] == "Q005")
    categories = (
        question["question"]
        .removeprefix("What mandatory ")
        .removesuffix(" constraints apply?")
        .replace(" or ", ", ")
        .split(", ")
    )
    return bank["QUESTION_SET_ID"], tuple(categories)


def normalized(text: str) -> str:
    return " ".join(text.split())


class AuditError(ValueError):
    pass


def covers(fact: FactLabel, passages: list[tuple[list[int], str]]) -> bool:
    for span in fact.evidence:
        needle = normalized(span.text)
        if not needle or not any(span.page in pages and needle in text for pages, text in passages):
            return False
    return True


def audit_source(
    labels: Labels, artifact: dict, categories: tuple[str, ...]
) -> tuple[list[dict], list[dict]]:
    extraction = artifact["extraction"]
    chunking = artifact["chunking"]
    if (
        {
            artifact["source_sha256"],
            extraction["source_content_sha256"],
            chunking["source_content_sha256"],
        }
        != {labels.source_sha256}
        or len({fact.id for fact in labels.facts}) != len(labels.facts)
        or not set(labels.unsupported_categories).issubset(categories)
        or any(fact.category not in categories for fact in labels.facts)
        or set(labels.unsupported_categories) & {fact.category for fact in labels.facts}
    ):
        raise AuditError("Label or canonical artifact identity mismatch.")
    blocks_by_page = defaultdict(list)
    for block in extraction["blocks"]:
        if block["page_number"] is not None:
            blocks_by_page[block["page_number"]].append(block["text"])
    pages = [([page], normalized(" ".join(blocks))) for page, blocks in blocks_by_page.items()]
    chunks = chunking["chunks"]
    passages = [(chunk["page_numbers"], normalized(chunk["content"])) for chunk in chunks]
    facts = [
        {
            "id": fact.id,
            "category": fact.category,
            "split": fact.split,
            "expected_pages": sorted({span.page for span in fact.evidence}),
            "in_extraction": covers(fact, pages),
            "in_chunks": covers(fact, passages),
        }
        for fact in labels.facts
    ]
    return facts, chunks


def audit_trace(
    labels: Labels,
    facts: list[dict],
    chunks: list[dict],
    run: RunSnapshot,
    trace: Trace,
    question_set_id: str,
) -> dict:
    data = trace.result.data
    section = next(section for section in data.summary_sections if section.key == "constraints")
    if (
        run.scope != trace.scope
        or run.scope.source_sha256 != labels.source_sha256
        or (data.project_id, data.document_id, data.processing_run_id)
        != (run.scope.project_id, run.scope.document_id, run.scope.processing_run_id)
        or trace.question_set_id != data.question_set_id
        or trace.question_set_id != question_set_id
        or section.question_id != trace.question_id
        or trace.truncated != section.evidence_context_truncated
        or trace.remaining_tokens_after_selection > trace.remaining_tokens_before_selection
        or trace.review.facts.keys() != {fact.id for fact in labels.facts}
        or (labels.unsupported_categories and trace.review.unsupported_categories_respected is None)
    ):
        raise AuditError("Trace, labels, run scope or result identity mismatch.")

    canonical = {chunk["ordinal"]: chunk for chunk in chunks}
    if (
        len({chunk.id for chunk in run.chunks}) != len(chunks)
        or len(run.chunks) != len(chunks)
        or len(canonical) != len(chunks)
        or {chunk.ordinal: chunk.chunk_sha256 for chunk in run.chunks}
        != {ordinal: chunk["chunk_sha256"] for ordinal, chunk in canonical.items()}
    ):
        raise AuditError("Pinned chunk IDs, ordinals or hashes differ from the canonical artifact.")
    by_id = {item.id: canonical[item.ordinal] for item in run.chunks}
    ranks = {item.chunk_id: item.rank for item in trace.candidates}
    if len(ranks) != len(trace.candidates) or len(set(ranks.values())) != len(ranks):
        raise AuditError("Candidate chunk IDs and ranks must be unique.")
    candidates = []
    for item in trace.candidates:
        chunk = by_id.get(item.chunk_id)
        if chunk is None or sorted(item.pages) != sorted(chunk["page_numbers"]):
            raise AuditError("Candidate chunk or pages are outside the pinned run.")
        candidates.append((item.pages, normalized(chunk["content"])))

    def passages(excerpts: list[Excerpt]) -> list[tuple[list[int], str]]:
        result = []
        for excerpt in excerpts:
            if excerpt.chunk_id not in ranks:
                raise AuditError("Evidence excerpt lacks a retrieved candidate.")
            chunk = by_id[excerpt.chunk_id]
            text = chunk["content"]
            if not excerpt.start < excerpt.end <= len(text):
                raise AuditError("Evidence excerpt is outside the canonical text.")
            result.append((chunk["page_numbers"], normalized(text[excerpt.start : excerpt.end])))
        return result

    before = passages(trace.before_budget)
    after = passages(trace.in_prompt)
    prompt_text_by_id = defaultdict(list)
    for excerpt, (_, text) in zip(trace.in_prompt, after, strict=True):
        prompt_text_by_id[excerpt.chunk_id].append(text)
    for excerpt in trace.in_prompt:
        if not any(
            prior.chunk_id == excerpt.chunk_id
            and prior.start <= excerpt.start
            and excerpt.end <= prior.end
            for prior in trace.before_budget
        ):
            raise AuditError("Prompt evidence was absent before token budgeting.")
    before_ranges = {(e.chunk_id, e.start, e.end) for e in trace.before_budget}
    after_ranges = {(e.chunk_id, e.start, e.end) for e in trace.in_prompt}
    if trace.truncated != (before_ranges != after_ranges):
        raise AuditError("Truncation flag differs from the actual evidence ranges.")

    citations = {citation.citation_number: citation for citation in section.evidence_citations}
    reviewed_support = set(trace.review.supporting_citation_numbers)
    reviewed_references = reviewed_support | {
        number for review in trace.review.facts.values() for number in review.citation_numbers
    }
    if not reviewed_references <= citations.keys():
        raise AuditError("The citation review references a missing citation.")
    supported_citations = {}
    for number in reviewed_support:
        citation = citations[number]
        chunk = by_id.get(citation.chunk_id)
        quote = normalized(citation.quote)
        if (
            chunk
            and set(citation.pages) <= set(chunk["page_numbers"])
            and quote
            and any(quote in text for text in prompt_text_by_id[citation.chunk_id])
        ):
            supported_citations[number] = (citation.pages, quote)

    for label, finding in zip(labels.facts, facts, strict=True):
        review = trace.review.facts[label.id]
        support = [
            supported_citations[n] for n in review.citation_numbers if n in supported_citations
        ]
        answer_supported = review.status == "supported" and covers(label, support)
        if not finding["in_extraction"]:
            stage = "missing_from_extraction"
        elif not finding["in_chunks"]:
            stage = "missing_from_canonical_chunks"
        elif not covers(label, candidates):
            stage = "missing_from_candidates"
        elif not covers(label, before):
            stage = "discarded_before_budget"
        elif not covers(label, after):
            stage = "removed_by_token_budget"
        elif review.status == "omitted":
            stage = "omitted_from_answer"
        elif not answer_supported:
            stage = "wrong_scope_or_units"
        else:
            stage = None
        finding["first_failure"] = stage
        finding["answer_review"] = review.status
        finding["answer_supported"] = answer_supported

    return {
        "scope": run.scope.model_dump(mode="json"),
        "service_version": trace.service_version,
        "retriever": trace.retriever,
        "generation_model": data.llm_model,
        "candidates": [candidate.model_dump(mode="json") for candidate in trace.candidates],
        "before_budget": [excerpt.model_dump(mode="json") for excerpt in trace.before_budget],
        "in_prompt": [excerpt.model_dump(mode="json") for excerpt in trace.in_prompt],
        "remaining_tokens_before_selection": trace.remaining_tokens_before_selection,
        "remaining_tokens_after_selection": trace.remaining_tokens_after_selection,
        "truncated": trace.truncated,
        "elapsed_ms": trace.elapsed_ms,
        "answer_status": section.answer_status,
        "baseline_answer": section.content,
        "cited_chunk_ids": [str(citation.chunk_id) for citation in citations.values()],
        "citation_precision": len(supported_citations) / len(citations) if citations else None,
        "supported_constraint_coverage": (
            sum(finding["answer_supported"] for finding in facts) / len(facts) if facts else None
        ),
        "truncation_rate": float(trace.truncated),
        "unsupported_categories_respected": trace.review.unsupported_categories_respected,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--labels", type=Path, required=True)
    parser.add_argument("--canonical", type=Path, required=True)
    parser.add_argument("--run", type=Path, help="Independent snapshot of the pinned active run")
    parser.add_argument(
        "--trace", type=Path, help="Trace and reviewed result from the external service"
    )
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if (args.run is None) != (args.trace is None):
        parser.error("Supply --run and --trace together for a service baseline.")
    try:
        labels = Labels.model_validate_json(args.labels.read_bytes(), strict=True)
        artifact = json.loads(args.canonical.read_bytes())
        question_set_id, categories = question_definition()
        facts, chunks = audit_source(labels, artifact, categories)
        report = {
            "question_id": "Q005",
            "question_set_id": question_set_id,
            "categories": categories,
            "source_sha256": labels.source_sha256,
            "facts": facts,
            "unsupported_categories": labels.unsupported_categories,
            "service_trace": None,
        }
        if args.trace:
            run = RunSnapshot.model_validate_json(args.run.read_bytes(), strict=True)
            trace = Trace.model_validate_json(args.trace.read_bytes(), strict=True)
            report["service_trace"] = audit_trace(
                labels, facts, chunks, run, trace, question_set_id
            )
        with args.output.open("x", encoding="utf-8") as output:
            json.dump(report, output, ensure_ascii=False, indent=2)
            output.write("\n")
    except (OSError, ValidationError, ValueError, TypeError, KeyError) as error:
        # Validation and JSON exceptions can include source text, field keys or paths.
        message = str(error) if isinstance(error, AuditError) else type(error).__name__
        parser.exit(1, f"Q005 audit failed. {message}\n")


if __name__ == "__main__":
    main()
