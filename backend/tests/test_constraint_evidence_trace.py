import json
from uuid import uuid4

import pytest

from app.schemas.external_summary_result import KEYS
from scripts.trace_constraint_evidence import (
    AuditError,
    Labels,
    RunSnapshot,
    Trace,
    audit_source,
    audit_trace,
    question_definition,
)

SOURCE = "a" * 64
CHUNK_HASH = "b" * 64
CLAUSE = "The bidder shall deposit USD 400 for Option A."
OTHER_CLAUSE = "The payment is due before submission."


@pytest.fixture
def sample():
    labels = {
        "source_sha256": SOURCE,
        "facts": [
            {
                "id": "deposit-option-a",
                "category": "financial",
                "split": "held_out",
                "evidence": [{"page": 26, "text": CLAUSE}, {"page": 26, "text": OTHER_CLAUSE}],
                "obligation": "Deposit before submission",
                "party": "bidder",
                "value": "400",
                "unit": "USD",
                "applicability": "Option A",
                "exceptions": None,
            }
        ],
    }
    source_text = f"{CLAUSE}\n{OTHER_CLAUSE}"
    artifact = {
        "source_sha256": SOURCE,
        "extraction": {
            "source_content_sha256": SOURCE,
            "blocks": [{"page_number": 26, "text": text} for text in (CLAUSE, OTHER_CLAUSE)],
        },
        "chunking": {
            "source_content_sha256": SOURCE,
            "chunks": [
                {
                    "ordinal": 0,
                    "chunk_sha256": CHUNK_HASH,
                    "page_numbers": [26],
                    "content": source_text,
                }
            ],
        },
    }
    scope = {
        **{
            name: str(uuid4())
            for name in ("tenant_id", "project_id", "document_id", "processing_run_id")
        },
        "source_sha256": SOURCE,
    }
    chunk_id = str(uuid4())
    run = {
        "scope": dict(scope),
        "chunks": [{"id": chunk_id, "ordinal": 0, "chunk_sha256": CHUNK_HASH}],
    }
    sections = [
        {
            "id": key,
            "order": i,
            "key": key,
            "title": key,
            "badge": "AI Draft",
            "subtitle": "",
            "content": "",
            "max_length": 200,
            "source_references": {"label": "Source", "pages": []},
            "question_id": f"Q{i:03}",
            "answer_status": "insufficient_evidence",
            "evidence_context_truncated": False,
            "evidence_citations": [],
        }
        for i, key in enumerate(KEYS, start=1)
    ]
    section = sections[4]
    section.update(
        content=f"{CLAUSE} {OTHER_CLAUSE} [1]",
        answer_status="answered",
        source_references={"label": "Source", "pages": [26]},
        evidence_citations=[
            {"chunk_id": chunk_id, "quote": source_text, "citation_number": 1, "pages": [26]}
        ],
    )
    excerpt = {"chunk_id": chunk_id, "start": 0, "end": len(source_text)}
    trace = {
        "scope": dict(scope),
        "question_id": "Q005",
        "question_set_id": "GENERAL_RFP_V1",
        "service_version": "synthetic-build",
        "retriever": "synthetic-retriever",
        "elapsed_ms": 19,
        "remaining_tokens_before_selection": 300,
        "remaining_tokens_after_selection": 273,
        "truncated": False,
        "candidates": [{"chunk_id": chunk_id, "rank": 1, "pages": [26]}],
        "before_budget": [dict(excerpt)],
        "in_prompt": [dict(excerpt)],
        "result": {
            "status": "success",
            "message": "Synthetic capture",
            "data": {
                **{key: scope[key] for key in ("project_id", "document_id", "processing_run_id")},
                "document_information": {
                    "filename": "synthetic.pdf",
                    "file_size": "1 KB",
                    "file_type": "PDF",
                    "extraction_confidence": None,
                    "confidence_status": "synthetic",
                },
                "summary_sections": sections,
                "question_set_id": "GENERAL_RFP_V1",
                "llm_model": "synthetic-model",
            },
        },
        "review": {
            "facts": {"deposit-option-a": {"status": "supported", "citation_numbers": [1]}},
            "supporting_citation_numbers": [1],
        },
    }
    return labels, artifact, run, trace, section


def audit(sample):
    labels, artifact, run, trace, _ = sample
    question_set_id, categories = question_definition()
    labels = Labels.model_validate_json(json.dumps(labels), strict=True)
    facts, chunks = audit_source(labels, artifact, categories)
    metrics = audit_trace(
        labels,
        facts,
        chunks,
        RunSnapshot.model_validate_json(json.dumps(run), strict=True),
        Trace.model_validate_json(json.dumps(trace), strict=True),
        question_set_id,
    )
    return facts, metrics


@pytest.mark.parametrize(
    "stage",
    [
        None,
        "missing_from_extraction",
        "missing_from_canonical_chunks",
        "missing_from_candidates",
        "discarded_before_budget",
        "removed_by_token_budget",
        "omitted_from_answer",
        "wrong_scope_or_units",
    ],
)
def test_reports_first_failure_and_reviewed_metrics(sample, stage):
    _, artifact, _, trace, section = sample
    if stage == "missing_from_extraction":
        artifact["extraction"]["blocks"].pop()
    if stage == "missing_from_canonical_chunks":
        chunk = artifact["chunking"]["chunks"][0]
        chunk["content"] = chunk["content"].replace(OTHER_CLAUSE, " " * len(OTHER_CLAUSE))
    if stage in {"missing_from_candidates", "discarded_before_budget"}:
        trace.update(before_budget=[], in_prompt=[])
    if stage == "missing_from_candidates":
        trace["candidates"].clear()
    if stage == "removed_by_token_budget":
        trace["in_prompt"][0]["end"] = len(CLAUSE)
        trace["truncated"] = section["evidence_context_truncated"] = True
    if stage == "omitted_from_answer":
        trace["review"]["facts"]["deposit-option-a"]["status"] = "omitted"
    if stage == "wrong_scope_or_units":
        section["evidence_citations"][0]["pages"] = section["source_references"]["pages"] = [27]
    facts, metrics = audit(sample)
    assert facts[0]["first_failure"] == stage
    if stage is None:
        assert metrics["citation_precision"] == 1
        assert metrics["supported_constraint_coverage"] == 1
    if stage == "removed_by_token_budget":
        assert metrics["truncation_rate"] == 1
        assert metrics["supported_constraint_coverage"] == 0
    if stage == "wrong_scope_or_units":
        assert metrics["citation_precision"] == 0
        assert metrics["supported_constraint_coverage"] == 0


def test_accepts_no_evidence_and_records_undefined_precision(sample):
    labels, _, _, trace, section = sample
    labels.update(facts=[], unsupported_categories=["safety"])
    trace.update(candidates=[], before_budget=[], in_prompt=[])
    trace["review"] = {
        "facts": {},
        "supporting_citation_numbers": [],
        "unsupported_categories_respected": True,
    }
    section.update(
        content="Insufficient evidence.",
        answer_status="insufficient_evidence",
        evidence_citations=[],
    )
    section["source_references"]["pages"] = []
    facts, metrics = audit(sample)
    assert facts == []
    assert metrics["answer_status"] == "insufficient_evidence"
    assert metrics["citation_precision"] is None
    assert metrics["supported_constraint_coverage"] is None
    assert metrics["unsupported_categories_respected"] is True


def test_rejects_mismatched_run_scope(sample):
    sample[3]["scope"]["tenant_id"] = str(uuid4())
    with pytest.raises(AuditError, match="scope"):
        audit(sample)


def test_rejects_unreported_evidence_truncation(sample):
    sample[3]["in_prompt"][0]["end"] = len(CLAUSE)
    with pytest.raises(AuditError, match="Truncation flag"):
        audit(sample)
