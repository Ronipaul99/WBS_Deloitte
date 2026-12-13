"""Map the WBS lifecycle result to an editable application draft."""

from typing import Annotated, Literal
from uuid import UUID

from pydantic import BaseModel, Field, StringConstraints

Identifier = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class ActivityClassification(BaseModel):
    status: str | None = None
    color: str | None = None
    display_color: str | None = None
    rfp_supported: bool | None = None


class Node(BaseModel):
    node_id: Identifier
    parent_id: Identifier | None
    code: Identifier
    level: int = Field(strict=True, ge=0, le=64)
    title: str = Field(min_length=1, max_length=2000)
    description: str = Field(max_length=32_000)
    requirement_ids: list[Identifier] = Field(default_factory=list)
    evidence_ids: list[Identifier] = Field(default_factory=list)
    origin: str | None = None
    node_type: str | None = None
    activity_classification: ActivityClassification | None = None

    def source_classification(self, legacy_evidence: bool) -> str | None:
        classification = self.activity_classification
        if self.node_type == "STRUCTURAL" or (
            classification and classification.status == "STRUCTURE"
        ):
            return None
        if classification and classification.status == "UNRESOLVED":
            return "needs_review"
        if classification and (
            classification.rfp_supported is True or "GREEN" in {
                classification.color, classification.display_color,
            }
        ):
            return "rfp_and_wbs"
        if (
            self.origin in {"AI_ADDED", "AI_SUGGESTED", "DOMAIN_PROPOSED", "DOMAIN_INFERRED"}
            or (
                classification and classification.status == "CLASSIFIED"
                and classification.rfp_supported is False
                and {classification.color, classification.display_color} & {"YELLOW", "AMBER"}
            )
        ):
            return "ai_added"
        if classification is None and legacy_evidence:
            return "rfp_and_wbs"
        return None


class Requirement(BaseModel):
    requirement_id: Identifier
    description: str = Field(min_length=1, max_length=32_000)
    evidence_ids: list[Identifier] = Field(default_factory=list)


class Evidence(BaseModel):
    evidence_id: Identifier
    quote: str = Field(min_length=1, max_length=32_000)
    pages: list[Annotated[int, Field(strict=True, ge=1)]] = Field(default_factory=list)


class Coverage(BaseModel):
    discovery_complete: bool | None = None
    unmapped_requirement_ids: list[Identifier] = Field(default_factory=list)


class ScopeModel(BaseModel):
    actionable_fact_ids: list[Identifier] | None = None
    unmapped_actionable_fact_ids: list[Identifier] = Field(default_factory=list)


class ResultData(BaseModel):
    document_id: UUID
    project_id: UUID
    processing_run_id: UUID
    filename: str = Field(min_length=1, max_length=1024)
    review_status: str = Field(min_length=1, max_length=120)
    nodes: list[Node] = Field(min_length=1, max_length=10_000)
    scope_register: list[Requirement] = Field(default_factory=list)
    evidence: list[Evidence] = Field(default_factory=list)
    coverage: Coverage = Field(default_factory=Coverage)
    scope_model: ScopeModel = Field(default_factory=ScopeModel)
    unresolved_issues: list[Annotated[str, Field(max_length=2000)]] = Field(default_factory=list)


class WbsResult(BaseModel):
    status: Literal["success", "partial"]
    data: ResultData

    def draft(self, *, document_id: UUID, project_id: UUID, run_id: UUID) -> tuple[list, dict]:
        data = self.data
        if (data.document_id, data.project_id, data.processing_run_id) != (
            document_id,
            project_id,
            run_id,
        ):
            raise ValueError("WBS result scope mismatch")

        nodes = {node.node_id: node for node in data.nodes}
        if len(nodes) != len(data.nodes) or len({node.code for node in data.nodes}) != len(nodes):
            raise ValueError("Duplicate WBS node ID or code")
        evidence = {item.evidence_id: item for item in data.evidence}

        def first_evidence(ids: list[str]) -> dict:
            source = next((evidence[id_] for id_ in ids if id_ in evidence), None)
            if source is None:
                return {}
            pages = ", ".join(map(str, source.pages))
            return {"evidence": {
                "text": source.quote,
                "document": data.filename,
                "section": f"PDF pages {pages}" if pages else "Source excerpt",
                "pages": source.pages,
            }}

        requirements = {item.requirement_id: item for item in data.scope_register}
        actionable = data.scope_model.actionable_fact_ids
        if actionable is not None:
            requirements = {key: requirements[key] for key in actionable if key in requirements}
        tree = {}
        for node in data.nodes:
            parent = nodes.get(node.parent_id) if node.parent_id is not None else None
            if node.parent_id is None:
                valid_level = node.level == 0
            else:
                valid_level = parent is not None and node.level == parent.level + 1
            if not valid_level or not node.title.strip():
                raise ValueError("Invalid WBS parent or level")
            tree[node.node_id] = {
                "id": node.node_id,
                "code": node.code,
                "name": node.title,
                "parent": node.parent_id or "Root",
                "description": node.description,
                "children": [],
                **first_evidence(node.evidence_ids),
            }
        roots = []
        for node in data.nodes:
            target = roots if node.parent_id is None else tree[node.parent_id]["children"]
            target.append(tree[node.node_id])
        for node in data.nodes:
            entry = tree[node.node_id]
            entry["type"] = "Phase" if entry["children"] or node.level == 0 else "Work Package"
            classification = node.source_classification(
                not entry["children"] and node.level > 0 and "evidence" in entry
                and bool(requirements.keys() & set(node.requirement_ids))
            )
            if classification is not None:
                entry["sourceClassification"] = classification
            if classification == "ai_added":
                entry["isAiAdded"] = True
            if node.requirement_ids:
                entry["requirementIds"] = node.requirement_ids

        mapped = requirements.keys() & {id_ for node in data.nodes for id_ in node.requirement_ids}
        unmapped = (requirements.keys() - mapped) | set(data.coverage.unmapped_requirement_ids)
        unmapped.update(data.scope_model.unmapped_actionable_fact_ids)
        unmapped &= requirements.keys()
        total = len(requirements)
        mapped_count = total - len(unmapped)
        return roots, {
            "overallScore": round(mapped_count / total * 100) if total else 0,
            "totalRequirements": total,
            "mappedCount": mapped_count,
            "gapCount": len(unmapped),
            "unmappedRequirements": [
                {
                    "id": id_,
                    "code": id_,
                    "title": requirement.description,
                    "sourceDoc": data.filename,
                    "reason": "The generation service left it unmapped.",
                    **first_evidence(requirement.evidence_ids),
                }
                for id_, requirement in requirements.items()
                if id_ in unmapped
            ],
            "external_wbs_review": {
                "status": self.status,
                "source_classification_version": 1,
                "review_status": data.review_status,
                "discovery_complete": data.coverage.discovery_complete,
                "unresolved_issues": data.unresolved_issues,
            },
        }
