from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.authorization import TENANT_AUTH_RESPONSES, require_permission
from app.api.dependencies import TenantContext
from app.api.routes.helpers import get_tenant_project, get_tenant_wbs_version
from app.core.permissions import Permission
from app.db.session import ensure_tenant_transaction, get_db, set_local_tenant_context
from app.models.document_workflows import DocumentWorkflow
from app.models.domain import Document, Job, JobType, WbsVersion
from app.schemas.domain import WbsVersionReset, WbsVersionResponse, WbsVersionUpdate
from app.services.external_wbs import original_external_draft, restore_source_classification

router = APIRouter(prefix="/tenants/{tenant_id}", tags=["wbs"], responses=TENANT_AUTH_RESPONSES)


async def version_with_source(
    db: AsyncSession, context: TenantContext, version: WbsVersion
) -> WbsVersionResponse:
    response = WbsVersionResponse.model_validate(version)
    await restore_source_classification(db, version, response)
    if Permission.DOCUMENT_READ not in context.permissions:
        return response
    source = select(Document.id).where(
        Document.tenant_id == version.tenant_id, Document.project_id == version.project_id
    )
    if version.workflow_id:
        source = source.join(DocumentWorkflow, DocumentWorkflow.document_id == Document.id).where(
            DocumentWorkflow.id == version.workflow_id,
            DocumentWorkflow.tenant_id == version.tenant_id,
            DocumentWorkflow.project_id == version.project_id,
        )
    elif version.generation_job_id:
        document_id = await db.scalar(select(Job.request_payload["document_id"].as_string()).where(
            Job.id == version.generation_job_id,
            Job.tenant_id == version.tenant_id,
            Job.project_id == version.project_id,
            Job.job_type == JobType.WBS_GENERATION,
        ))
        try:
            source = source.where(Document.id == UUID(document_id or ""))
        except ValueError:
            return response
    else:
        return response
    response.source_document_id = await db.scalar(source)
    return response


@router.get("/projects/{project_id}/wbs/latest", response_model=WbsVersionResponse)
async def latest_wbs(
    project_id: UUID,
    context: TenantContext = Depends(require_permission(Permission.WBS_READ)),
    db: AsyncSession = Depends(get_db),
) -> WbsVersionResponse:
    await get_tenant_project(db, context.tenant.id, project_id)
    version = await db.scalar(
        select(WbsVersion)
        .where(WbsVersion.tenant_id == context.tenant.id, WbsVersion.project_id == project_id)
        .order_by(WbsVersion.version_number.desc())
        .limit(1)
    )
    if version is None:
        raise HTTPException(status_code=404, detail="No WBS version exists for this project.")
    return await version_with_source(db, context, version)


@router.get("/projects/{project_id}/wbs/versions", response_model=list[WbsVersionResponse])
async def list_wbs_versions(
    project_id: UUID,
    context: TenantContext = Depends(require_permission(Permission.WBS_READ)),
    db: AsyncSession = Depends(get_db),
) -> list[WbsVersion]:
    await get_tenant_project(db, context.tenant.id, project_id)
    result = await db.scalars(
        select(WbsVersion)
        .where(WbsVersion.tenant_id == context.tenant.id, WbsVersion.project_id == project_id)
        .order_by(WbsVersion.version_number.desc())
    )
    return list(result)


@router.get("/wbs/{version_id}", response_model=WbsVersionResponse)
async def get_wbs_version(
    version_id: UUID,
    context: TenantContext = Depends(require_permission(Permission.WBS_READ)),
    db: AsyncSession = Depends(get_db),
) -> WbsVersionResponse:
    version = await get_tenant_wbs_version(db, context.tenant.id, version_id)
    return await version_with_source(db, context, version)


async def preserve_original(
    db: AsyncSession, context: TenantContext, version: WbsVersion
) -> None:
    if version.generated_snapshot is not None:
        return
    if version.revision == 1:
        original = await version_with_source(db, context, version)
        version.generated_snapshot = {
            "tree": original.tree, "scope_coverage": original.scope_coverage,
        }
    elif recovered := await original_external_draft(db, version):
        version.generated_snapshot = {"tree": recovered[0], "scope_coverage": recovered[1]}


def check_revision(version: WbsVersion, expected: int) -> None:
    if expected != version.revision:
        raise HTTPException(
            409, detail="This WBS changed since you opened it. Reload and try again."
        )


async def publish_revision(
    db: AsyncSession, context: TenantContext, version: WbsVersion
) -> WbsVersionResponse:
    version.revision += 1
    if version.workflow_id:
        await set_local_tenant_context(db, context.tenant.id)
        await db.execute(update(DocumentWorkflow).where(
            DocumentWorkflow.id == version.workflow_id,
            DocumentWorkflow.tenant_id == context.tenant.id,
        ).values(checkpoint_revision=DocumentWorkflow.checkpoint_revision + 1))
    await db.commit()
    await ensure_tenant_transaction(db, context.tenant.id)
    await db.refresh(version)
    return await version_with_source(db, context, version)


def validate_edited_tree(tree: list[dict]) -> None:
    seen = set()
    pending = [(tree, "Root", 0)]
    while pending:
        children, parent, level = pending.pop()
        for node in children:
            node_id = node.get("id") if isinstance(node, dict) else None
            if (
                not isinstance(node_id, str) or not node_id or node_id in seen
                or node_id == "Root" or node.get("parent") != parent or level > 64
            ):
                raise HTTPException(422, detail="The WBS contains an invalid step or parent.")
            seen.add(node_id)
            descendants = node.get("children", [])
            if not isinstance(descendants, list):
                raise HTTPException(422, detail="The WBS contains an invalid child list.")
            if descendants:
                pending.append((descendants, node_id, level + 1))


@router.put("/wbs/{version_id}", response_model=WbsVersionResponse)
async def update_wbs(
    version_id: UUID,
    payload: WbsVersionUpdate,
    context: TenantContext = Depends(require_permission(Permission.WBS_UPDATE)),
    db: AsyncSession = Depends(get_db),
) -> WbsVersionResponse:
    version = await get_tenant_wbs_version(db, context.tenant.id, version_id)
    await db.refresh(version, with_for_update=True)
    if payload.expected_revision is not None:
        check_revision(version, payload.expected_revision)
        validate_edited_tree(payload.tree)
    await preserve_original(db, context, version)
    version.tree = payload.tree
    if payload.scope_coverage is not None:
        coverage = {**version.scope_coverage, **payload.scope_coverage}
        coverage.pop("external_wbs_review", None)
        review = version.scope_coverage.get("external_wbs_review")
        if review is not None:
            coverage["external_wbs_review"] = review
        version.scope_coverage = coverage
    return await publish_revision(db, context, version)


@router.post("/wbs/{version_id}/reset", response_model=WbsVersionResponse)
async def reset_wbs(
    version_id: UUID,
    payload: WbsVersionReset,
    context: TenantContext = Depends(require_permission(Permission.WBS_UPDATE)),
    db: AsyncSession = Depends(get_db),
) -> WbsVersionResponse:
    version = await get_tenant_wbs_version(db, context.tenant.id, version_id)
    await db.refresh(version, with_for_update=True)
    check_revision(version, payload.expected_revision)
    await preserve_original(db, context, version)
    original = version.generated_snapshot
    if original is None:
        raise HTTPException(409, detail="The original generated WBS is unavailable for this draft.")
    version.tree = original["tree"]
    version.scope_coverage = original["scope_coverage"]
    return await publish_revision(db, context, version)
