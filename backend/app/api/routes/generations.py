import hashlib
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.authorization import TENANT_AUTH_RESPONSES, require_permission
from app.api.dependencies import TenantContext
from app.api.routes.helpers import (
    get_tenant_document,
    get_tenant_project,
    get_tenant_template,
    require_ready_active_run,
)
from app.core.config import Settings, get_settings
from app.core.permissions import Permission
from app.db.session import get_db
from app.models.document_workflows import DocumentWorkflow, WorkflowRequestKey
from app.models.domain import DocumentSummary, Job, JobType, ProcessingStatus
from app.schemas.domain import GenerationCreate, JobResponse
from app.services import external_wbs, external_wbs_transport
from app.services.dispatcher import dispatch_generation
from app.services.document_content import conflict, insert_for
from app.services.document_workflow_dispatch import enqueue_dispatch, publish_dispatch
from app.services.document_workflow_resume import (
    digest_json,
    ensure_workflow,
    generation_inputs,
    load_workflow,
    scoped_document,
)
from app.services.external_summary_review import read_structured

router = APIRouter(
    prefix="/tenants/{tenant_id}/projects/{project_id}/generations",
    tags=["generation"],
    responses=TENANT_AUTH_RESPONSES,
)


@router.post("", response_model=JobResponse, status_code=status.HTTP_202_ACCEPTED)
async def create_generation(
    project_id: UUID,
    payload: GenerationCreate,
    background_tasks: BackgroundTasks,
    context: TenantContext = Depends(require_permission(Permission.WBS_GENERATE)),
    db: AsyncSession = Depends(get_db),
    settings: Settings = Depends(get_settings),
) -> Job | JobResponse:
    if payload.retry_job_id and (not payload.workflow_id or payload.regenerate):
        raise HTTPException(
            422, detail="Retry requires an existing workflow and generation attempt."
        )
    if payload.retry_job_id and not settings.external_wbs_enabled:
        raise HTTPException(409, detail="External WBS generation is currently unavailable.")
    await get_tenant_project(db, context.tenant.id, project_id)
    document = await get_tenant_document(db, context.tenant.id, payload.document_id)
    if payload.template_id is not None:
        await get_tenant_template(db, context.tenant.id, payload.template_id)
    summary = await db.scalar(
        select(DocumentSummary).where(
            DocumentSummary.id == payload.summary_id,
            DocumentSummary.tenant_id == context.tenant.id,
        )
    )
    if document.project_id != project_id:
        raise HTTPException(status_code=400, detail="Document does not belong to this project.")
    await require_ready_active_run(db, context.tenant.id, document)
    if summary is None:
        raise HTTPException(status_code=404, detail="Approved summary not found.")
    if summary.source_request_id is not None and not settings.external_wbs_enabled:
        raise HTTPException(
            409,
            detail="Structured review and a supported requirements register "
            "are required before WBS generation.",
        )
    if summary.document_id != document.id or not summary.is_approved:
        raise HTTPException(status_code=409, detail="The document summary must be approved first.")

    workflow = None
    inputs = None
    regeneration_request = None
    if settings.document_workflow_resume_enabled or settings.external_wbs_enabled:
        document = await scoped_document(db, context.tenant.id, document.id, lock=True)
        await db.refresh(summary)
        if not summary.is_approved:
            raise HTTPException(409, detail="The document summary must be approved first.")
        if settings.external_wbs_enabled:
            await require_ready_active_run(db, context.tenant.id, document)
            if summary.source_request_id is not None:
                await read_structured(db, context.tenant.id, document.id, summary)
        if (
            payload.expected_summary_revision is not None
            and summary.revision != payload.expected_summary_revision
        ):
            raise conflict("SUMMARY_CHANGED", "The approved summary changed. Refresh first.")
        if payload.workflow_id:
            workflow, owned = await load_workflow(
                db, context.tenant.id, payload.workflow_id, lock=True
            )
            if owned.id != document.id:
                raise HTTPException(409, detail="Workflow does not belong to this document.")
        else:
            workflow = await ensure_workflow(db, document)
        if payload.regenerate:
            if payload.request_key is None:
                raise HTTPException(422, detail="A request key is required for regeneration.")
            key_digest = hashlib.sha256(
                ("generation:" + str(payload.request_key)).encode()
            ).hexdigest()
            request_digest = digest_json(payload.model_dump(
                mode="json", exclude={"request_key", "retry_job_id"}
            ))
            await db.execute(insert_for(db, WorkflowRequestKey).values(
                tenant_id=context.tenant.id, user_id=context.user.id, key_digest=key_digest,
                request_digest=request_digest,
            ).on_conflict_do_nothing())
            regeneration_request = await db.get(WorkflowRequestKey, (
                context.tenant.id, context.user.id, key_digest,
            ))
            if regeneration_request.request_digest != request_digest:
                raise conflict("IDEMPOTENCY_KEY_REUSED", "The generation request key was reused.")
            if regeneration_request.result_workflow_id:
                previous_workflow = await db.get(
                    DocumentWorkflow, regeneration_request.result_workflow_id
                )
                if previous_workflow and previous_workflow.generation_job_id:
                    previous = await db.get(Job, previous_workflow.generation_job_id)
                    if previous:
                        return await external_wbs.read_status(db, previous, settings)
        if (
            payload.expected_revision is not None
            and payload.expected_revision != workflow.checkpoint_revision
            and not (payload.retry_job_id and workflow.generation_job_id != payload.retry_job_id)
        ):
            raise conflict("WORKFLOW_CHANGED", "The saved workflow changed. Refresh first.")
        inputs = await generation_inputs(db, document, summary, payload.template_id)
        fingerprint = digest_json(inputs)
        if payload.retry_job_id:
            previous = (
                await db.get(Job, workflow.generation_job_id)
                if workflow.generation_job_id else None
            )
            if (
                previous is None
                or not external_wbs.is_external(previous)
                or previous.workflow_id != workflow.id
                or previous.tenant_id != document.tenant_id
                or previous.project_id != document.project_id
                or previous.request_payload.get("document_id") != str(document.id)
                or workflow.generation_input_fingerprint != fingerprint
            ):
                raise conflict(
                    "WORKFLOW_CHANGED", "The saved generation inputs changed. Check status."
                )
            previous_view = await external_wbs.read_status(db, previous, settings)
            if previous.id != payload.retry_job_id or workflow.wbs_version_id:
                return previous_view
            can_retry = previous_view.restart_allowed
            if previous_view.result_ready:
                try:
                    previous_view = await external_wbs.import_result(db, previous, settings)
                except external_wbs.ResultUnavailable:
                    can_retry = True
                else:
                    await db.commit()
                    return previous_view
            if not can_retry:
                if previous_view.status in external_wbs.ACTIVE:
                    return previous_view
                raise conflict(
                    "WBS_RETRY_UNAVAILABLE",
                    "The WBS service may still have this request. Check status.",
                )
        elif workflow.generation_job_id:
            previous = await db.get(Job, workflow.generation_job_id)
            if previous is None:
                raise conflict("WORKFLOW_STATE_INCONSISTENT", "Generation history is unavailable.")
            previous_view = await external_wbs.read_status(db, previous, settings)
            if previous_view.status in external_wbs.ACTIVE or previous_view.error_code in {
                external_wbs.SUBMISSION_UNKNOWN, "WBS_JOB_UNAVAILABLE", "WBS_STATUS_INVALID",
            }:
                return previous_view
            if not payload.regenerate:
                if workflow.generation_input_fingerprint != fingerprint:
                    raise conflict(
                        "GENERATION_INPUTS_CHANGED",
                        "The inputs changed. Start a new generation workflow explicitly.",
                    )
                return previous_view
            workflow = DocumentWorkflow(
                tenant_id=document.tenant_id, project_id=document.project_id,
                document_id=document.id, template_id=payload.template_id,
            )
            db.add(workflow)
            await db.flush()

    provider_key = (
        external_wbs_transport.api_key(settings) if settings.external_wbs_enabled else None
    )
    job = Job(
        tenant_id=context.tenant.id,
        project_id=project_id,
        created_by=context.user.id,
        job_type=JobType.WBS_GENERATION,
        status=ProcessingStatus.IN_PROGRESS if provider_key else ProcessingStatus.QUEUED,
        current_step="Submitting WBS request" if provider_key else "Queued for WBS generation",
        request_payload={
            "document_id": str(payload.document_id),
            "template_id": str(payload.template_id) if payload.template_id else None,
            "summary_id": str(payload.summary_id),
        },
    )
    db.add(job)
    outbox_id = None
    if workflow and inputs:
        await db.flush()
        job.workflow_id = workflow.id
        job.request_payload = {**job.request_payload, "input_snapshot": inputs}
        workflow.generation_job_id = job.id
        workflow.processing_run_id = document.current_processing_run_id
        workflow.summary_id = summary.id
        workflow.summary_revision = summary.revision
        workflow.template_id = payload.template_id
        workflow.template_identity = inputs["template_identity"]
        workflow.generation_input_fingerprint = digest_json(inputs)
        workflow.checkpoint_revision += 1
        if provider_key:
            job.request_payload = {
                "execution_backend": external_wbs.BACKEND,
                "document_id": str(document.id),
                "summary_revision": summary.revision,
            }
            if payload.retry_job_id:
                job.request_payload = {**job.request_payload, "retry_of": str(payload.retry_job_id)}
        else:
            outbox_id = await enqueue_dispatch(db, workflow, kind="generation", job_id=job.id)
        if regeneration_request:
            regeneration_request.result_workflow_id = workflow.id
    await db.commit()
    if provider_key:
        return await external_wbs.submit(db, job, settings, provider_key)
    await db.refresh(job)
    if outbox_id:
        await publish_dispatch(context.tenant.id, outbox_id, background_tasks)
    else:
        dispatch_generation(background_tasks, job.id)
    return job
