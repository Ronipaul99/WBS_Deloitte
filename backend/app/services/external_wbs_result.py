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

    @property
    def structural(self) -> bool:
        return self.node_type == "STRUCTURAL" or (
            self.activity_classification is not None
            and self.activity_classification.status == "STRUCTURE"
        )

    def source_classification(self, legacy_evidence: bool) -> str | None:
        classification = self.activity_classification
        if self.structural:
            return None
        if classification and classification.status == "UNRESOLVED":
            return "needs_review"
        colors = {classification.color, classification.display_color} if classification else set()
        if classification and (
            classification.rfp_supported is True
            or (classification.rfp_supported is not False and "GREEN" in colors)
        ):
            return "rfp_and_wbs"
        if (
            self.origin in {"AI_ADDED", "AI_SUGGESTED", "DOMAIN_PROPOSED", "DOMAIN_INFERRED"}
            or (
                classification and classification.status == "CLASSIFIED"
                and classification.rfp_supported is False
                and colors & {"YELLOW", "AMBER"}
            )
        ):
            return "ai_added"
        if classification is None and legacy_evidence:
            return "needs_review"
        return None


class Requirement(BaseModel):
    requirement_id: Identifier
    description: str = Field(min_length=1, max_length=32_000)
    kind: str | None = None
    evidence_ids: list[Identifier] = Field(default_factory=list)


class Evidence(BaseModel):
    evidence_id: Identifier
    quote: str = Field(min_length=1, max_length=32_000)
    pages: list[Annotated[int, Field(strict=True, ge=1)]] = Field(default_factory=list)


class UnresolvedSourceWindow(BaseModel):
    task_id: Identifier
    source_ids: list[Identifier] = Field(default_factory=list)
    reason: str = ""


class SourceContext(BaseModel):
    pages: list[Annotated[int, Field(strict=True, ge=1)]] = Field(default_factory=list)


class SourceWindow(BaseModel):
    source_context: dict[str, SourceContext] = Field(default_factory=dict)


class Coverage(BaseModel):
    discovery_complete: bool | None = None
    unmapped_requirement_ids: list[Identifier] = Field(default_factory=list)
    total_source_passages: int | None = Field(default=None, ge=0)
    reviewed_source_passages: int | None = Field(default=None, ge=0)
    unresolved_source_windows: list[UnresolvedSourceWindow] = Field(default_factory=list)
    source_windows: dict[str, SourceWindow] = Field(default_factory=dict)


class FactDisposition(BaseModel):
    status: str | None = None
    node_ids: list[Identifier] = Field(default_factory=list)
    reason: str = ""


class ScopeModel(BaseModel):
    actionable_fact_ids: list[Identifier] | None = None
    unmapped_actionable_fact_ids: list[Identifier] = Field(default_factory=list)
    unapproved_actionable_fact_ids: list[Identifier] | None = None
    recorded_non_activity_fact_ids: list[Identifier] = Field(default_factory=list)
    fact_dispositions: dict[Identifier, FactDisposition] = Field(default_factory=dict)

    def planner_review_ids(self) -> set[str]:
        return set(self.recorded_non_activity_fact_ids) | {
            key for key, row in self.fact_dispositions.items()
            if row.status == "RECORDED_REQUIRES_PLANNER_REVIEW"
        }


class TemplateDisposition(BaseModel):
    code: Identifier
    status: str
    reason: str = ""


class TemplateEvaluation(BaseModel):
    reference_rows: int = Field(default=0, ge=0)
    template_dispositions: list[TemplateDisposition] = Field(default_factory=list)


class ReviewItem(BaseModel):
    status: str | None = None


class Completion(BaseModel):
    unresolved_blockers: list[Identifier] | None = None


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
    template_evaluation: TemplateEvaluation = Field(default_factory=TemplateEvaluation)
    unresolved_issues: list[Annotated[str, Field(max_length=2000)]] = Field(default_factory=list)
    review_items: list[ReviewItem] | None = None
    completion: Completion = Field(default_factory=Completion)
    proposed_additions: list[object] | None = None

    def review_details(self, *, include_evidence: bool) -> dict:
        recorded = self.scope_model.planner_review_ids() - set(
            (self.scope_model.actionable_fact_ids or [])
            + self.scope_model.unmapped_actionable_fact_ids
        )
        evidence = {item.evidence_id: item for item in self.evidence} if include_evidence else {}
        planner = []
        for item in self.scope_register:
            if item.requirement_id not in recorded:
                continue
            recorded.remove(item.requirement_id)
            disposition = self.scope_model.fact_dispositions.get(item.requirement_id)
            planner.append({
                "id": item.requirement_id,
                "title": item.description,
                "kind": item.kind,
                "reason": disposition.reason if disposition else "",
                **first_evidence(item.evidence_ids, evidence, self.filename),
            })
        unresolved: dict[str, dict] = {}
        for window in self.coverage.unresolved_source_windows:
            source_window = self.coverage.source_windows.get(window.task_id)
            for source_id in window.source_ids:
                current = unresolved.setdefault(
                    source_id, {"id": source_id, "pages": set(), "reason": window.reason},
                )
                context = source_window.source_context.get(source_id) if source_window else None
                if context:
                    current["pages"].update(context.pages)
        return {
            "sourceDocument": self.filename,
            "sourcePassages": self.coverage.total_source_passages,
            "reviewedPassages": self.coverage.reviewed_source_passages,
            "outstanding": {
                "sourceWindows": len(self.coverage.unresolved_source_windows)
                if "unresolved_source_windows" in self.coverage.model_fields_set else None,
                "reviewIssues": sum(item.status == "REVIEW_REQUIRED" for item in self.review_items)
                if self.review_items is not None else None,
                "completionBlockers": len(set(self.completion.unresolved_blockers))
                if self.completion.unresolved_blockers is not None else None,
                "proposedAdditions": len(self.proposed_additions)
                if self.proposed_additions is not None else None,
            },
            "unresolvedSources": [
                {**source, "pages": sorted(source["pages"])} for source in unresolved.values()
            ],
            "plannerItems": planner,
            "templateItems": [
                row.model_dump() for row in self.template_evaluation.template_dispositions
                if row.status == "NOT_MAPPED_REQUIRES_APPLICABILITY_REVIEW"
            ],
        }


def first_evidence(ids: list[str], evidence: dict[str, Evidence], filename: str) -> dict:
    source = next((evidence[id_] for id_ in ids if id_ in evidence), None)
    if source is None:
        return {}
    pages = ", ".join(map(str, source.pages))
    return {"evidence": {
        "text": source.quote,
        "document": filename,
        "section": f"PDF pages {pages}" if pages else "Source excerpt",
        "pages": source.pages,
    }}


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

        scope = data.scope_model
        register = {item.requirement_id: item for item in data.scope_register}
        recorded = scope.planner_review_ids()
        actionable = (
            dict.fromkeys(scope.actionable_fact_ids) if scope.actionable_fact_ids is not None
            else dict.fromkeys(key for key in register if key not in recorded)
        )
        actionable.update(dict.fromkeys(scope.unmapped_actionable_fact_ids))
        requirements = {key: register[key] for key in actionable if key in register}
        forced_gaps = set(data.coverage.unmapped_requirement_ids)
        forced_gaps.update(scope.unmapped_actionable_fact_ids)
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
                **first_evidence(node.evidence_ids, evidence, data.filename),
            }
        roots = []
        for node in data.nodes:
            target = roots if node.parent_id is None else tree[node.parent_id]["children"]
            target.append(tree[node.node_id])
        for node in data.nodes:
            entry = tree[node.node_id]
            entry["type"] = "Phase" if entry["children"] or node.level == 0 else "Work Package"
            actionable_links = requirements.keys() & set(node.requirement_ids)
            classification = node.source_classification(
                not entry["children"] and node.level > 0 and "evidence" in entry
                and bool(actionable_links)
            )
            if (
                classification == "rfp_and_wbs"
                and actionable_links and actionable_links <= forced_gaps
            ):
                classification = "needs_review"
            if classification is not None:
                entry["sourceClassification"] = classification
            if classification == "ai_added":
                entry["isAiAdded"] = True
            if node.requirement_ids and not node.structural:
                entry["requirementIds"] = node.requirement_ids

        unapproved = set(scope.unapproved_actionable_fact_ids or [])
        links: dict[str, list[str]] = {key: [] for key in requirements}
        for node_id, entry in tree.items():
            if entry.get("sourceClassification") == "ai_added":
                continue
            for key in entry.get("requirementIds", []):
                if key in links:
                    links[key].append(node_id)

        confirmed: dict[str, list[str]] = {}
        for key, linked_nodes in links.items():
            if key in unapproved or key in forced_gaps:
                continue
            disposition = scope.fact_dispositions.get(key)
            if disposition is not None:
                if disposition.status != "EVIDENCE_APPROVED":
                    continue
                approved_nodes = set(disposition.node_ids)
                confirmed[key] = [node for node in linked_nodes if node in approved_nodes]
            else:
                confirmed[key] = [
                    node for node in linked_nodes
                    if tree[node].get("sourceClassification") == "rfp_and_wbs"
                ]

        evaluation = data.template_evaluation
        template_status: dict[str, set[str]] = {}
        for row in evaluation.template_dispositions:
            template_status.setdefault(row.code, set()).add(row.status)
        return roots, mapping_coverage(roots, {
            "requirementMappings": [
                {
                    "id": id_,
                    "code": id_,
                    "title": requirement.description,
                    "sourceDoc": data.filename,
                    "reason": "The provider flagged this requirement as unmapped."
                    if id_ in forced_gaps else "There is no current WBS link for this requirement.",
                    "blockedNodeIds": list(dict.fromkeys(links[id_])) if id_ in forced_gaps else [],
                    "approvedNodeIds": list(dict.fromkeys(confirmed.get(id_, []))),
                    **first_evidence(requirement.evidence_ids, evidence, data.filename),
                }
                for id_, requirement in requirements.items()
            ],
            "mappingAudit": {
                "plannerReview": len((recorded & register.keys()) - requirements.keys()),
                "missingActionableDetails": len(actionable.keys() - register.keys()),
                "templateRows": max(evaluation.reference_rows, len(template_status)),
                "templateMatched": sum(s == {"MATCHED"} for s in template_status.values()),
                "templateApplicabilityReview": sum(
                    "NOT_MAPPED_REQUIRES_APPLICABILITY_REVIEW" in status
                    for status in template_status.values()
                ),
            },
            "external_wbs_review": {
                "status": self.status,
                "source_classification_version": 1,
                "mapping_version": 1,
                "review_status": data.review_status,
                "discovery_complete": data.coverage.discovery_complete,
                "unresolved_issues": data.unresolved_issues,
            },
        })


def iter_nodes(tree: list[dict]):
    for node in tree:
        yield node
        yield from iter_nodes(node.get("children") or [])


def mapping_coverage(tree: list[dict], coverage: dict) -> dict:
    requirements = coverage.get("requirementMappings")
    if not isinstance(requirements, list):
        return coverage
    links: dict[str, set[str]] = {}
    unresolved_activities = 0
    for node in iter_nodes(tree):
        unresolved_activities += node.get("sourceClassification") == "needs_review"
        if node.get("sourceClassification") == "ai_added" or node.get("isAiAdded") is True:
            continue
        for requirement_id in node.get("requirementIds") or []:
            if isinstance(requirement_id, str):
                links.setdefault(requirement_id, set()).add(node["id"])
    unmapped = []
    approved = 0
    for item in requirements:
        current = links.get(item["id"], set()).difference(item["blockedNodeIds"])
        if not current:
            unmapped.append({
                k: v for k, v in item.items() if k not in {"blockedNodeIds", "approvedNodeIds"}
            })
        elif current.intersection(item["approvedNodeIds"]):
            approved += 1
    total = len(requirements)
    mapped = total - len(unmapped)
    return {
        **coverage,
        "overallScore": (100 * approved + total // 2) // total if total else 0,
        "totalRequirements": total,
        "mappedCount": mapped,
        "gapCount": len(unmapped),
        "unmappedRequirements": unmapped,
        "mappingAudit": {
            **coverage["mappingAudit"], "approved": approved, "pending": mapped - approved,
            "unresolvedActivities": unresolved_activities,
        },
    }
