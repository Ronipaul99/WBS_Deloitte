from uuid import uuid4

from app.services.external_wbs_result import WbsResult, mapping_coverage


def test_link_approval_and_provider_gaps_are_counted_independently():
    document_id, project_id, run_id = uuid4(), uuid4(), uuid4()
    green = {"status": "CLASSIFIED", "color": "GREEN", "rfp_supported": True}
    result = WbsResult.model_validate({
        "status": "partial",
        "data": {
            "document_id": document_id,
            "project_id": project_id,
            "processing_run_id": run_id,
            "filename": "scope.pdf",
            "review_status": "REQUIRES_HUMAN_REVIEW",
            "nodes": [
                {"node_id": "P", "parent_id": None, "code": "P", "level": 0,
                 "title": "Project", "description": "", "node_type": "STRUCTURAL",
                 "requirement_ids": ["R4"]},
                {"node_id": "A", "parent_id": "P", "code": "P.1", "level": 1,
                 "title": "Plan work", "description": "",
                 "activity_classification": green, "requirement_ids": ["R1", "R2", "R2"]},
                {"node_id": "B", "parent_id": "P", "code": "P.2", "level": 1,
                 "title": "Get approval", "description": "",
                 "activity_classification": green, "requirement_ids": ["R3"]},
                {"node_id": "C", "parent_id": "P", "code": "P.3", "level": 1,
                 "title": "AI suggestion", "description": "", "origin": "AI_ADDED",
                 "requirement_ids": ["R4"]},
            ],
            "scope_register": [
                {"requirement_id": key, "description": key}
                for key in ("R1", "R2", "R3", "R4", "F1")
            ],
            "coverage": {"discovery_complete": False, "unmapped_requirement_ids": ["R3"]},
            "scope_model": {
                "actionable_fact_ids": ["R1", "R2", "R3", "R4", "R4"],
                "unapproved_actionable_fact_ids": ["R2", "R3", "R4"],
                "recorded_non_activity_fact_ids": ["F1"],
            },
        },
    })
    tree, coverage = result.draft(document_id=document_id, project_id=project_id, run_id=run_id)
    assert coverage["overallScore"] == 25
    assert coverage["mappedCount"] == 2
    assert coverage["mappingAudit"]["approved"] == 1
    assert coverage["mappingAudit"]["pending"] == 1
    assert coverage["mappingAudit"]["plannerReview"] == 1
    assert [row["id"] for row in coverage["unmappedRequirements"]] == ["R3", "R4"]
    assert tree[0]["children"][1]["sourceClassification"] == "needs_review"

    tree[0]["children"].append({"id": "manual", "requirementIds": ["R3"]})
    remapped = mapping_coverage(tree, coverage)
    assert remapped["overallScore"] == 25
    assert remapped["mappedCount"] == 3
    assert remapped["mappingAudit"]["pending"] == 2
    assert [row["id"] for row in remapped["unmappedRequirements"]] == ["R4"]
