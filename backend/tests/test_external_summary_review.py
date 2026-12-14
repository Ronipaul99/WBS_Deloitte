"""Step 5 production API tests with isolated synthetic SQLite fixtures."""

import copy
import json
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import httpx
import pytest
from pydantic import SecretStr
from sqlalchemy import select

from app.core.config import get_settings
from app.db.session import SessionLocal
from app.models.document_workflows import DocumentWorkflow
from app.models.domain import Document, DocumentSummary, Job, TenantMembership, WbsVersion
from app.services import external_summary_import as importer
from app.services import external_wbs_transport
from tests.test_document_deduplication_api import get_state
from tests.test_document_deduplication_api import workspace as workspace
from tests.test_external_summary_import import complete as complete
from tests.test_external_summary_import import read_import
from tests.test_external_summary_submission import fake_broker as fake_broker
from tests.test_external_summary_submission import prepared as prepared
from tests.test_external_summary_tracking import acknowledged as acknowledged


@pytest.fixture
async def draft(workspace, complete):
    created, request_id, job_id, raw = complete
    summary_id = await importer.process_import(UUID(workspace), request_id)
    base = f"/api/v1/tenants/{workspace}/documents/{created['document_id']}/summary"
    return created, request_id, job_id, raw, summary_id, base


def patch(content="Edited caf\u00e9 text. [1]", revision=1, **changes):
    return {
        "format": "external_summary_v1",
        "expected_revision": revision,
        "sections": [{"id": "sec_1", "key": "project_overview", "content": content}],
        **changes,
    }


def approval(revision):
    return {"format": "external_summary_v1", "expected_revision": revision}


async def test_approved_external_summary_generates_and_imports_exact_wbs_job(
    client, workspace, draft, monkeypatch
):
    created, _, _, _, summary_id, summary_path = draft
    settings = get_settings()
    monkeypatch.setattr(settings, "external_wbs_enabled", True)
    monkeypatch.setattr(settings, "external_wbs_api_key", SecretStr("synthetic-wbs-service-key"))
    document_id = UUID(created["document_id"])
    initial = get_state(client, workspace, created["workflow_id"])
    provider_id, decoy_id = uuid4(), uuid4()
    result = {
        "status": "partial",
        "data": {
            "document_id": str(document_id),
            "project_id": initial["project_id"],
            "processing_run_id": initial["processing_run_id"],
            "filename": "project.pdf",
            "review_status": "REQUIRES_HUMAN_REVIEW",
            "nodes": [
                {"node_id": "P.01", "parent_id": "P", "code": "P.01", "level": 1,
                 "title": "Plan work", "description": "Plan the deliverables",
                 "requirement_ids": ["R1"], "evidence_ids": ["E1"],
                 "activity_classification": {"status": "CLASSIFIED", "display_color": "GREEN"}},
                {"node_id": "P", "parent_id": None, "code": "P", "level": 0,
                 "title": "Project", "description": "Project root"},
                {"node_id": "P.02", "parent_id": "P", "code": "P.02", "level": 1,
                 "title": "Suggest a rehearsal", "description": "Additional planning",
                 "activity_classification": {"status": "CLASSIFIED", "display_color": "YELLOW",
                                             "rfp_supported": False}},
                {"node_id": "P.03", "parent_id": "P", "code": "P.03", "level": 1,
                 "title": "Review owner", "description": "Owner is uncertain",
                 "activity_classification": {"status": "UNRESOLVED", "rfp_supported": False}},
                {"node_id": "P.01.01", "parent_id": "P.01", "code": "P.01.01", "level": 2,
                 "title": "Prepare a checklist", "description": "Child step"},
            ],
            "scope_register": [
                {"requirement_id": "R1", "description": "Plan the work"},
                {"requirement_id": "R2", "description": "Record acceptance",
                 "evidence_ids": ["E1"]},
                {"requirement_id": "F1", "description": "Background detail",
                 "evidence_ids": ["E1"]},
            ],
            "evidence": [{"evidence_id": "E1", "quote": "Plan the work", "pages": [2, 3]}],
            "coverage": {
                "discovery_complete": False, "unmapped_requirement_ids": [],
                "total_source_passages": 10, "reviewed_source_passages": 8,
                "unresolved_source_windows": [
                    {"task_id": "W1", "source_ids": ["S3"], "reason": "Source recovery needed"},
                    {"task_id": "W2", "source_ids": ["S3"]},
                ],
                "source_windows": {
                    "W1": {"source_context": {"S3": {"pages": [3]}}},
                    "W2": {"source_context": {"S3": {"pages": [4]}}},
                },
            },
            "scope_model": {
                "actionable_fact_ids": ["R1", "R2"],
                "unapproved_actionable_fact_ids": ["R2"],
                "recorded_non_activity_fact_ids": ["F1"],
            },
            "template_evaluation": {
                "reference_rows": 2,
                "template_dispositions": [
                    {"code": "T1", "status": "MATCHED"},
                    {"code": "T2", "status": "NOT_MAPPED_REQUIRES_APPLICABILITY_REVIEW"},
                ],
            },
            "unresolved_issues": ["Review the work plan."],
            "review_items": [{"status": "REVIEW_REQUIRED"}, {"status": "RESOLVED"}],
            "completion": {"unresolved_blockers": ["ISSUE:1", "ISSUE:1"]},
            "proposed_additions": [],
        },
    }
    calls = []

    async def provider_api(request):
        assert request.method == "POST"
        assert str(request.url) == "https://euros-concepts-cave-submit.trycloudflare.com/api/v3/wbs"
        assert request.headers["X-API-Key"] == "synthetic-wbs-service-key"
        assert request.headers["Content-Type"] == "application/json"
        calls.append(json.loads(request.content))
        async with SessionLocal() as db:
            document = await db.get(Document, document_id)
            for id_, status, progress, payload in (
                (provider_id, "RUNNING", 100, {}),
                (decoy_id, "COMPLETED", 100, result),
            ):
                db.add(Job(
                    id=id_, tenant_id=document.tenant_id, project_id=document.project_id,
                    created_by=document.uploaded_by, job_type="WBS_GENERATION",
                    status=status, progress=progress, current_step="WBS:GENERATING",
                    request_payload={"document_id": str(document_id)}, result_payload=payload,
                ))
            await db.commit()
        return httpx.Response(202, json={
            "job_id": str(provider_id), "document_id": str(document_id),
            "job_type": "WBS_GENERATION", "status": "RUNNING",
            "result_url": f"/api/v3/wbs/jobs/{provider_id}/result",
        })

    real_submit = external_wbs_transport.submit

    async def submit(submitted_document, key):
        mock = httpx.MockTransport(provider_api)
        return await real_submit(submitted_document, key, transport=mock)

    monkeypatch.setattr(external_wbs_transport, "submit", submit)
    base = f"/api/v1/tenants/{workspace}"
    generations = f"{base}/projects/{initial['project_id']}/generations"
    request = {
        "summary_id": str(summary_id), "document_id": str(document_id),
        "workflow_id": created["workflow_id"], "expected_summary_revision": 1,
    }
    assert client.get(summary_path).json()["capabilities"]["can_generate_wbs"] is False
    assert client.post(generations, json=request).status_code == 409
    approved = client.post(summary_path + "/approve", json=approval(1))
    assert approved.status_code == 200, approved.text
    assert approved.json()["capabilities"]["can_generate_wbs"] is True

    response = client.post(generations, json=request)
    assert response.status_code == 202, response.text
    job = response.json()
    assert job["execution_backend"] == "external_wbs"
    assert job["status"] == "IN_PROGRESS" and job["progress"] == 100
    assert job["current_step"] == "WBS:GENERATING" and job["result_ready"] is False
    assert client.post(generations, json=request).json()["id"] == job["id"]
    assert calls == [{"document_id": str(document_id)}]
    path = f"{base}/jobs/{job['id']}"
    assert client.get(f"{base}/jobs/{provider_id}").status_code == 404
    assert client.post(path + "/cancel").status_code == 409
    assert client.post(path + "/wbs-result").json()["status"] == "IN_PROGRESS"

    async with SessionLocal() as db:
        provider = await db.get(Job, provider_id)
        provider.status = "COMPLETED"
        await db.commit()

    ready = client.get(path).json()
    assert ready["status"] == "IN_PROGRESS" and ready["result_ready"] is True
    assert ready["result_payload"] == {}
    assert client.post(path + "/wbs-result").json()["status"] == "IN_PROGRESS"
    async with SessionLocal() as db:
        provider = await db.get(Job, provider_id)
        provider.result_payload = {
            **result, "data": {**result["data"], "processing_run_id": str(uuid4())},
        }
        await db.commit()
    assert client.post(path + "/wbs-result").status_code == 422
    assert get_state(client, workspace, created["workflow_id"])["wbs_version_id"] is None
    async with SessionLocal() as db:
        provider = await db.get(Job, provider_id)
        provider.result_payload = {
            **result, "data": {**result["data"], "agent_trace": "x" * (8 * 1024 * 1024)},
        }
        await db.commit()
    too_large = client.post(path + "/wbs-result")
    assert too_large.status_code == 422
    assert too_large.json()["detail"] == "The completed WBS result exceeds the 8 MiB import limit."
    assert get_state(client, workspace, created["workflow_id"])["wbs_version_id"] is None

    result["data"]["agent_trace"] = "x" * (3 * 1024 * 1024)
    async with SessionLocal() as db:
        provider = await db.get(Job, provider_id)
        provider.result_payload = result
        await db.commit()

    response = client.post(generations, json={**request, "retry_job_id": job["id"]})
    assert response.status_code == 202, response.text
    completed = response.json()
    assert completed["id"] == job["id"] and len(calls) == 1
    assert completed["status"] == "COMPLETED"
    version_id = completed["result_payload"]["wbs_version_id"]
    assert client.post(path + "/wbs-result").json() == completed
    version = client.get(f"{base}/wbs/{version_id}").json()
    assert version["source_document_id"] == str(document_id)
    assert version["tree"][0]["children"][0]["code"] == "P.01"
    assert version["tree"][0]["children"][0]["evidence"]["pages"] == [2, 3]
    assert [item["sourceClassification"] for item in version["tree"][0]["children"]] == [
        "rfp_and_wbs", "ai_added", "needs_review",
    ]
    coverage = version["scope_coverage"]
    assert coverage["external_wbs_review"]["status"] == "partial"
    assert (
        coverage["totalRequirements"], coverage["mappedCount"], coverage["gapCount"]
    ) == (2, 1, 1)
    assert [item["id"] for item in coverage["unmappedRequirements"]] == ["R2"]
    assert coverage["overallScore"] == 50
    assert coverage["mappingAudit"]["plannerReview"] == 1
    assert coverage["mappingAudit"]["templateApplicabilityReview"] == 1
    assert get_state(client, workspace, created["workflow_id"])["wbs_version_id"] == version_id
    async with SessionLocal() as db:
        assert (await db.get(Job, provider_id)).result_payload == result
        stored = await db.get(WbsVersion, UUID(version_id))
        old_tree = copy.deepcopy(stored.tree)
        old_tree[0]["children"][0]["name"] = "Planner-edited title"
        for node in old_tree[0]["children"]:
            node.pop("sourceClassification")
        stored.tree = old_tree
        old_coverage = copy.deepcopy(stored.scope_coverage)
        old_coverage["external_wbs_review"].pop("source_classification_version")
        stored.scope_coverage = old_coverage
        await db.commit()
    restored = client.get(f"{base}/wbs/{version_id}").json()
    assert restored["tree"][0]["children"][0]["name"] == "Planner-edited title"
    assert restored["tree"][0]["children"][0]["sourceClassification"] == "rfp_and_wbs"
    async with SessionLocal() as db:
        assert (await db.get(WbsVersion, UUID(version_id))).tree == old_tree

    version_path = f"{base}/wbs/{version_id}"
    edited = copy.deepcopy(version["tree"])
    original_branch, destination, _ = edited[0]["children"]
    edited[0]["children"].remove(original_branch)
    original_branch["parent"] = destination["id"]
    destination["children"].append(original_branch)
    saved = client.put(version_path, json={"tree": edited, "expected_revision": 1})
    assert saved.status_code == 200, saved.text
    assert saved.json()["revision"] == 2
    moved = saved.json()["tree"][0]["children"][0]["children"][0]
    assert (moved["id"], moved["parent"], moved["children"][0]["id"]) == (
        "P.01", "P.02", "P.01.01",
    )
    stale_save = client.put(version_path, json={"tree": edited, "expected_revision": 1})
    assert stale_save.status_code == 409
    invalid = copy.deepcopy(edited)
    invalid[0]["children"][0]["children"][0]["parent"] = "P.01"
    assert client.put(
        version_path, json={"tree": invalid, "expected_revision": 2}
    ).status_code == 422

    assert client.post(version_path + "/reset", json={"expected_revision": 1}).status_code == 409
    reset = client.post(version_path + "/reset", json={"expected_revision": 2})
    assert reset.status_code == 200, reset.text
    assert reset.json()["revision"] == 3
    assert reset.json()["tree"] == version["tree"]
    assert reset.json()["scope_coverage"] == version["scope_coverage"]

    # A draft edited before the snapshot column was added can recover its provider result.
    async with SessionLocal() as db:
        stored = await db.get(WbsVersion, UUID(version_id))
        stored.generated_snapshot = None
        stored.tree = edited
        await db.commit()
    historical_reset = client.post(version_path + "/reset", json={"expected_revision": 3})
    assert historical_reset.status_code == 200, historical_reset.text
    assert historical_reset.json()["tree"] == version["tree"]
    assert historical_reset.json()["scope_coverage"] == version["scope_coverage"]

    # Deleting an approved step reopens its gap. A new link needs its own evidence review.
    current = historical_reset.json()
    tree = current["tree"]
    tree[0]["children"].pop(0)
    deleted = client.put(
        version_path, json={"tree": tree, "expected_revision": current["revision"]},
    )
    assert deleted.status_code == 200, deleted.text
    coverage = deleted.json()["scope_coverage"]
    assert coverage["overallScore"] == 0
    assert coverage["mappedCount"] == 0
    assert {item["id"] for item in coverage["unmappedRequirements"]} == {"R1", "R2"}
    tree = deleted.json()["tree"]
    tree[0]["children"].append({
        "id": "manual-R1", "code": "P.04", "name": "Review plan",
        "parent": "P", "requirementIds": ["R1"], "sourceClassification": "rfp_and_wbs",
    })
    linked = client.put(version_path, json={
        "tree": tree, "expected_revision": deleted.json()["revision"],
        "scope_coverage": {"overallScore": 100, "mappedCount": 2},
    })
    assert linked.status_code == 200, linked.text
    coverage = linked.json()["scope_coverage"]
    assert coverage["overallScore"] == 0
    assert coverage["mappedCount"] == 1
    assert coverage["mappingAudit"]["pending"] == 1
    assert linked.json()["tree"][0]["children"][-1]["sourceClassification"] == "needs_review"

    review = client.get(f"{version_path}/mapping-review")
    assert review.status_code == 200, review.text
    details = review.json()
    assert (details["reviewedPassages"], details["sourcePassages"]) == (8, 10)
    assert details["unresolvedSources"] == [
        {"id": "S3", "pages": [3, 4], "reason": "Source recovery needed"},
    ]
    assert details["outstanding"] == {
        "sourceWindows": 2, "reviewIssues": 1, "completionBlockers": 1, "proposedAdditions": 0,
    }
    assert details["outstanding"] == {
        "sourceWindows": 2, "reviewIssues": 1, "completionBlockers": 1, "proposedAdditions": 0,
    }
    assert [item["id"] for item in details["plannerItems"]] == ["F1"]
    assert details["plannerItems"][0]["evidence"]["pages"] == [2, 3]
    assert [item["code"] for item in details["templateItems"]] == ["T2"]

    planner_id = str(uuid4())
    current = linked.json()
    tree = current["tree"]
    tree[0]["children"].append({
        "id": "planner-step", "code": "P.05", "name": "Furnish performance security",
        "parent": "P", "requirementIds": [planner_id],
    })
    request = {
        "tree": tree, "expected_revision": current["revision"],
        "planner_requirements": [{
            "id": planner_id, "title": "Furnish performance security",
            "quote": "The selected bidder shall furnish performance security.",
            "provider_item_id": "F1",
        }],
    }
    saved = client.put(version_path, json=request)
    assert saved.status_code == 200, saved.text
    scoped = saved.json()["scope_coverage"]
    assert (scoped["totalRequirements"], scoped["mappedCount"], scoped["overallScore"]) == (3, 2, 0)
    assert scoped["requirementMappings"][-1]["plannerReviewItemId"] == "F1"
    assert scoped["mappingAudit"]["pending"] == 2
    assert saved.json()["tree"][0]["children"][-1]["sourceClassification"] == "needs_review"
    assert client.get(version_path).json()["scope_coverage"] == scoped
    request["expected_revision"] = saved.json()["revision"]
    request["planner_requirements"][0]["id"] = str(uuid4())
    assert client.put(version_path, json=request).status_code == 422
    reset = client.post(
        version_path + "/reset", json={"expected_revision": saved.json()["revision"]},
    )
    assert reset.status_code == 200, reset.text
    assert reset.json()["scope_coverage"] == version["scope_coverage"]


@pytest.mark.parametrize("failure", ["unconfirmed", "unavailable", "failed", "invalid_result"])
async def test_wbs_retry_replaces_only_the_stopped_attempt(
    client, workspace, draft, monkeypatch, failure
):
    created, _, _, _, summary_id, summary_path = draft
    settings = get_settings()
    monkeypatch.setattr(settings, "external_wbs_enabled", True)
    monkeypatch.setattr(settings, "external_wbs_api_key", SecretStr("synthetic-wbs-key"))
    document_id = UUID(created["document_id"])
    workflow_id = created["workflow_id"]
    initial = get_state(client, workspace, workflow_id)
    provider_id = uuid4()
    calls = []

    async def submit(submitted_document, key):
        calls.append(submitted_document)
        if len(calls) == 1 and failure == "unconfirmed":
            raise external_wbs_transport.ProviderError()
        return external_wbs_transport.Acknowledgement(
            job_id=provider_id if len(calls) == 1 else uuid4(),
            document_id=submitted_document,
            job_type="WBS_GENERATION",
        )

    monkeypatch.setattr(external_wbs_transport, "submit", submit)
    generations = f"/api/v1/tenants/{workspace}/projects/{initial['project_id']}/generations"
    request = {
        "summary_id": str(summary_id), "document_id": str(document_id), "workflow_id": workflow_id,
    }
    assert client.post(summary_path + "/approve", json=approval(1)).status_code == 200
    response = client.post(generations, json=request)
    assert response.status_code == 202, response.text
    first_id = response.json()["id"]
    retry = {**request, "retry_job_id": first_id}
    assert client.post(generations, json=retry).json()["id"] == first_id
    async with SessionLocal() as db:
        job = await db.get(Job, UUID(first_id))
        past = datetime.now(UTC) - timedelta(minutes=15)
        job.created_at = job.updated_at = past
        if failure != "unavailable":
            db.add(Job(
                id=provider_id, tenant_id=job.tenant_id, project_id=job.project_id,
                created_by=job.created_by, job_type="WBS_GENERATION",
                status={"unconfirmed": "RUNNING", "failed": "FAILED",
                        "invalid_result": "COMPLETED"}[failure],
                progress=100 if failure == "invalid_result" else 0,
                request_payload={"document_id": str(document_id)},
                result_payload={"invalid": True} if failure == "invalid_result" else {},
            ))
        await db.commit()

    if failure == "unconfirmed":
        assert "retry" not in get_state(client, workspace, workflow_id)["allowed_actions"]
        assert client.post(generations, json=retry).status_code == 409
        async with SessionLocal() as db:
            provider = await db.get(Job, provider_id)
            provider.status = "FAILED"
            await db.commit()

    state = get_state(client, workspace, workflow_id)
    if failure == "invalid_result":
        assert state["job"]["result_ready"]
    else:
        assert state["failed_stage"] == "generation"
        assert state["allowed_actions"] == ["check_generation", "retry"]
    retry["expected_revision"] = state["checkpoint_revision"]
    response = client.post(generations, json=retry)
    assert response.status_code == 202, response.text
    replacement = response.json()
    assert replacement["id"] != first_id and replacement["workflow_id"] == workflow_id
    assert client.post(generations, json=retry).json()["id"] == replacement["id"]
    assert calls == [document_id, document_id]
    resumed = get_state(client, workspace, workflow_id)
    assert (resumed["summary_id"], resumed["generation_job_id"]) == (
        str(summary_id), replacement["id"],
    )
    assert resumed["resume_screen"] == "analyzing"


async def test_partial_edit_noop_approval_replay_and_scope(client, workspace, draft):
    created, request_id, job_id, raw, summary_id, base = draft
    initial = client.get(base).json()
    response = client.patch(base, json=patch())
    assert response.status_code == 200, response.text
    saved = response.json()
    assert saved["revision"] == 2 and not saved["is_approved"]
    assert saved["structured_summary"]["generated_result"] == raw
    assert saved["structured_summary"]["current_sections"] == patch()["sections"]
    assert saved["structured_summary"]["content_state"] == "edited_review_required"
    assert saved["requirements"] == saved["key_points"] == []
    assert "Edited caf\u00e9 text." in saved["summary_text"]
    assert saved["provenance"] == initial["provenance"]
    assert saved["capabilities"] == {
        "structured_review_available": True,
        "can_generate_wbs": False,
        "reason": "REQUIREMENTS_CONTRACT_UNAVAILABLE",
    }
    state = get_state(client, workspace, created["workflow_id"])
    assert state["resume_screen"] == "doc_summary" and state["summary_revision"] == 2
    assert "start_generation" not in state["allowed_actions"]
    before = state["checkpoint_revision"]
    approved = client.post(base + "/approve", json=approval(2))
    assert approved.status_code == 200, approved.text
    approved = approved.json()
    assert approved["is_approved"] and approved["revision"] == 2
    assert (
        client.post(base + "/approve", json=approval(2)).json()["approved_at"]
        == approved["approved_at"]
    )
    assert get_state(client, workspace, created["workflow_id"])["checkpoint_revision"] == before + 1
    noop = client.patch(base, json=patch(revision=2)).json()
    assert noop["revision"] == 2 and noop["approved_at"] == approved["approved_at"]
    assert client.patch(base, json=patch(revision=1)).status_code == 409
    assert client.post(base + "/approve", json=approval(1)).status_code == 409
    second = client.patch(base, json=patch("New local text [99]", 2)).json()
    assert second["revision"] == 3 and second["is_approved"] is False
    assert second["approved_at"] is None
    assert await importer.process_import(UUID(workspace), request_id) == summary_id
    assert client.get(base).json()["structured_summary"] == second["structured_summary"]
    assert (await read_import(workspace, request_id)).imported_revision == 1
    async with SessionLocal() as db:
        job = await db.get(Job, job_id)
        assert job.result_payload == raw and job.status == "COMPLETED"
    foreign = base.replace(workspace, str(get_settings().dev_tenant_id))
    assert client.get(foreign).status_code == 404
    assert client.patch(foreign, json=patch()).status_code == 404
    assert client.post(foreign + "/approve", json=approval(3)).status_code == 404


@pytest.mark.parametrize(
    "change",
    [
        "duplicate",
        "key",
        "unknown",
        "limit",
        "extra",
        "citation",
        "raise_limit",
        "bool_revision",
        "null",
        "wrong_format",
        "nul",
        "surrogate",
    ],
)
async def test_reject_forged_and_bounded_edits_without_echo(client, draft, change):
    *_, base = draft
    body = patch()
    if change == "duplicate":
        body["sections"] *= 2
    elif change == "key":
        body["sections"][0]["key"] = "project_scope"
    elif change == "unknown":
        body["sections"][0]["id"] = "foreign"
    elif change == "limit":
        body["sections"][0]["content"] = "x" * 2001
    elif change == "extra":
        body["provenance"] = "synthetic-private-must-not-echo"
    elif change == "citation":
        body["sections"][0]["evidence_citations"] = ["synthetic-private-must-not-echo"]
    elif change == "raise_limit":
        body["sections"][0]["max_length"] = 3000
    elif change == "bool_revision":
        body["expected_revision"] = True
    elif change == "null":
        body["sections"][0]["content"] = None
    elif change == "wrong_format":
        body["format"] = "other"
    if change == "nul":
        body["sections"][0]["content"] = "bad\x00text"
    if change == "surrogate":
        body["sections"][0]["content"] = "bad\ud800text"
    result = client.patch(
        base,
        content=json.dumps(body, ensure_ascii=True),
        headers={"Content-Type": "application/json"},
    )
    assert result.status_code == 422, result.text
    assert "synthetic-private" not in result.text
    assert client.get(base).json()["revision"] == 1


async def test_noop_empty_patch_and_restore_original_preserve_generated(client, draft):
    _, _, _, raw, _, base = draft
    assert client.patch(base, json=patch(sections=[])).json()["revision"] == 1
    assert (
        client.patch(base, json=patch(raw["data"]["summary_sections"][0]["content"])).json()[
            "revision"
        ]
        == 1
    )
    client.patch(base, json=patch("Edited"))
    restored = client.patch(
        base, json=patch(raw["data"]["summary_sections"][0]["content"], 2)
    ).json()
    assert restored["revision"] == 3
    assert restored["structured_summary"]["current_sections"] == []
    assert restored["structured_summary"]["content_state"] == "generated_unreviewed"


@pytest.mark.parametrize("mode", ["deleting", "source", "run", "membership"])
async def test_lifecycle_and_authorization_revalidated(client, workspace, draft, mode):
    created, _, _, _, _, base = draft
    async with SessionLocal() as db:
        doc = await db.get(Document, UUID(created["document_id"]))
        if mode == "deleting":
            doc.lifecycle_status = "DELETING"
            doc.deletion_requested_at = doc.vectors_hidden_at = datetime.now(UTC)
        elif mode == "source":
            doc.content_sha256 = "f" * 64
        elif mode == "run":
            doc.current_processing_run_id = None
        else:
            member = await db.scalar(
                select(TenantMembership).where(TenantMembership.tenant_id == UUID(workspace))
            )
            member.role = "VIEWER"
        await db.commit()
    assert client.patch(base, json=patch()).status_code in {403, 409}
    assert client.post(base + "/approve", json=approval(1)).status_code in {403, 409}


async def test_reordered_storage_keeps_identity_and_citations(client, draft):
    _, _, _, _, summary_id, base = draft
    async with SessionLocal() as db:
        summary = await db.get(DocumentSummary, summary_id)
        await db.refresh(summary, ["structured_summary"])
        stored = copy.deepcopy(summary.structured_summary)
        stored["generated_result"]["data"]["summary_sections"].reverse()
        summary.structured_summary = stored
        await db.commit()
    result = client.patch(base, json=patch("Unicode \U0001f600\n<script>plain text</script> [99]"))
    assert result.status_code == 200, result.text
    saved = result.json()["structured_summary"]
    assert saved["current_sections"][0]["id"] == "sec_1"
    assert saved["generated_result"]["data"]["summary_sections"][0]["id"] == "sec_7"
    assert (
        saved["generated_result"]["data"]["summary_sections"][-1]["evidence_citations"][0][
            "citation_number"
        ]
        == 1
    )


async def test_atomic_rollback_when_workflow_update_fails(client, draft, monkeypatch):
    from app.services import external_summary_review

    created, _, _, _, _, base = draft

    def fail(*args, **kwargs):
        raise RuntimeError("synthetic local fault")

    monkeypatch.setattr(external_summary_review, "advance_workflows", fail)
    with pytest.raises(RuntimeError, match="synthetic local fault"):
        client.patch(base, json=patch())
    assert client.get(base).json()["revision"] == 1
    async with SessionLocal() as db:
        workflow = await db.get(DocumentWorkflow, UUID(created["workflow_id"]))
        assert workflow.summary_revision == 1


async def test_projection_limit_rejects_without_partial_save(client, workspace, complete):
    from tests.test_external_summary_import import alter_job

    created, request_id, job_id, raw = complete
    for section in raw["data"]["summary_sections"]:
        section["max_length"] = 20000
    await alter_job(job_id, result_payload=raw)
    await importer.process_import(UUID(workspace), request_id)
    base = f"/api/v1/tenants/{workspace}/documents/{created['document_id']}/summary"
    edits = [
        {"id": s["id"], "key": s["key"], "content": "x" * 20000}
        for s in raw["data"]["summary_sections"][:3]
    ]
    result = client.patch(base, json=patch(sections=edits))
    assert result.status_code == 422
    assert client.get(base).json()["revision"] == 1


async def test_unicode_codepoint_limit_and_approval_save_order(client, draft):
    *_, base = draft
    assert client.patch(base, json=patch("\U0001f600" * 2000)).status_code == 200
    assert client.patch(base, json=patch("\U0001f600" * 2001, 2)).status_code == 422
    assert client.post(base + "/approve", json=approval(1)).status_code == 409
    assert client.post(base + "/approve", json=approval(2)).status_code == 200
    assert client.patch(base, json=patch("later", 2)).json()["revision"] == 3
    assert client.post(base + "/approve", json=approval(2)).status_code == 409
    assert not client.get(base).json()["is_approved"]


@pytest.mark.parametrize("role", ["VIEWER", "unknown-role"])
async def test_review_permission_denial(client, workspace, draft, role):
    *_, base = draft
    async with SessionLocal() as db:
        membership = await db.scalar(
            select(TenantMembership).where(TenantMembership.tenant_id == UUID(workspace))
        )
        membership.role = role
        await db.commit()
    assert client.patch(base, json=patch()).status_code == 403
    assert client.post(base + "/approve", json=approval(1)).status_code == 403
    assert client.get(base).status_code == (200 if role == "VIEWER" else 403)


async def test_unassociated_workflow_is_not_rewritten(client, workspace, draft):
    created, _, job_id, raw, summary_id, base = draft
    async with SessionLocal() as db:
        # A same-document row is not a verified association merely because its IDs match.
        unassociated = DocumentWorkflow(
            tenant_id=UUID(workspace),
            project_id=UUID(created["project_id"]),
            document_id=UUID(created["document_id"]),
            summary_id=summary_id,
            summary_revision=1,
            summary_job_id=job_id,
            processing_run_id=UUID(raw["data"]["processing_run_id"]),
        )
        db.add(unassociated)
        await db.flush()
        other_id, checkpoint = unassociated.id, unassociated.checkpoint_revision
        await db.commit()
    response = client.patch(base, json=patch())
    assert response.status_code == 200, response.text
    async with SessionLocal() as db:
        other = await db.get(DocumentWorkflow, other_id)
        assert other.summary_revision == 1 and other.checkpoint_revision == checkpoint


@pytest.mark.skip(
    reason="No verified disposable PostgreSQL target and restricted runtime roles available"
)
def test_postgresql_review_locking_rls_and_concurrent_save_approval():
    pass
