"""Track the provider-owned job and import its result into the local workflow."""

import re
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from uuid import UUID

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import case, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.routes.helpers import require_ready_active_run
from app.core.config import Settings
from app.db.session import ensure_tenant_transaction
from app.models.document_workflows import DocumentWorkflow
from app.models.domain import DocumentSummary, Job, JobType, ProcessingStatus, Project, WbsVersion
from app.schemas.domain import JobResponse, WbsVersionResponse
from app.services import external_wbs_transport as transport
from app.services.document_content import utc
from app.services.document_workflow_resume import load_workflow
from app.services.external_summary_import import byte_size
from app.services.external_wbs_result import WbsResult, iter_nodes, mapping_coverage

BACKEND = "external_wbs"
SUBMISSION_UNKNOWN = "WBS_SUBMISSION_UNKNOWN"
SUBMISSION_UNSENT = "WBS_SUBMISSION_UNSENT"
ACTIVE = {ProcessingStatus.QUEUED, ProcessingStatus.IN_PROGRESS}
STOPPED = {ProcessingStatus.FAILED, ProcessingStatus.CANCELLED}
STATUSES = {status.value: status.value for status in ProcessingStatus}
STATUSES["RUNNING"] = ProcessingStatus.IN_PROGRESS
STATUS_CODE = re.compile(r"[A-Z][A-Z0-9_:-]{0,79}")


def is_external(job: Job) -> bool:
    return (
        job.job_type == JobType.WBS_GENERATION
        and isinstance(job.request_payload, dict)
        and job.request_payload.get("execution_backend") == BACKEND
    )


def local_status(job: Job) -> JobResponse:
    view = JobResponse.model_validate(job)
    if is_external(job):
        version_id = job.result_payload.get("wbs_version_id")
        view.execution_backend = BACKEND
        view.result_payload = {"wbs_version_id": version_id} if version_id else {}
        view.restart_allowed = job.error_code == SUBMISSION_UNSENT
    return view


class ResultUnavailable(HTTPException):
    """The provider stopped, but its result cannot be imported."""


def failure(
    view: JobResponse, code: str, message: str, *, restart_allowed: bool = False
) -> JobResponse:
    return view.model_copy(
        update={
            "status": "FAILED",
            "error_code": code,
            "error_message": message,
            "result_ready": False,
            "restart_allowed": restart_allowed,
        }
    )


def provider_document_scope(job: Job):
    return (
        Job.id != job.id,
        Job.tenant_id == job.tenant_id,
        Job.project_id == job.project_id,
        Job.job_type == JobType.WBS_GENERATION,
        Job.request_payload["document_id"].as_string() == job.request_payload["document_id"],
        func.coalesce(Job.request_payload["execution_backend"].as_string(), "") != BACKEND,
    )


def provider_scope(job: Job):
    return (
        Job.id == UUID(job.result_payload["external_job_id"]),
        *provider_document_scope(job),
    )


async def has_possible_provider_work(db: AsyncSession, job: Job) -> bool:
    # A transport error can leave an accepted provider job without a local acknowledgement.
    return await db.scalar(
        select(Job.id).where(
            *provider_document_scope(job),
            Job.created_at >= job.created_at,
            func.upper(Job.status).not_in(STOPPED),
        ).limit(1)
    ) is not None


async def provider_row_is_bound(db: AsyncSession, tenant_id: UUID, job_id: UUID) -> bool:
    return (
        await db.scalar(
            select(Job.id)
            .where(
                Job.tenant_id == tenant_id,
                Job.job_type == JobType.WBS_GENERATION,
                Job.request_payload["execution_backend"].as_string() == BACKEND,
                Job.result_payload["external_job_id"].as_string() == str(job_id),
            )
            .limit(1)
        )
        is not None
    )


async def submit(db: AsyncSession, job: Job, settings: Settings, key: str) -> JobResponse:
    # The caller has committed the workflow and submission intent before contacting v3.
    try:
        ack = await transport.submit(UUID(job.request_payload["document_id"]), key)
        if ack.job_id == job.id:
            raise transport.ProviderError()
    except transport.ProviderError as exc:
        await ensure_tenant_transaction(db, job.tenant_id)
        job.status = ProcessingStatus.FAILED
        job.error_code = SUBMISSION_UNSENT if exc.unsent else SUBMISSION_UNKNOWN
        job.error_message = (
            "The WBS service could not be reached. You can retry generation."
            if exc.unsent
            else "The WBS service did not confirm whether it accepted the request."
        )
    else:
        await ensure_tenant_transaction(db, job.tenant_id)
        job.result_payload = {"external_job_id": str(ack.job_id)}
        job.current_step = "Waiting for WBS job status"
    await db.flush()
    await db.refresh(job)
    view = await read_status(db, job, settings)
    await db.commit()
    return view


async def read_status(db: AsyncSession, job: Job, settings: Settings) -> JobResponse:
    view = local_status(job)
    if not is_external(job) or (job.status not in ACTIVE and job.error_code != SUBMISSION_UNKNOWN):
        return view
    await ensure_tenant_transaction(db, job.tenant_id)
    if "external_job_id" not in job.result_payload:
        if datetime.now(UTC) - utc(job.created_at) > timedelta(
            seconds=settings.external_summary_job_visibility_grace_seconds
        ):
            return failure(
                view, SUBMISSION_UNKNOWN, "The WBS service did not confirm submission.",
                restart_allowed=not await has_possible_provider_work(db, job),
            )
        return view.model_copy(update={
            "status": ProcessingStatus.IN_PROGRESS,
            "current_step": "Waiting for WBS service confirmation",
            "error_code": None,
            "error_message": None,
        })

    provider = (
        await db.execute(
            select(
                Job.status,
                Job.progress,
                Job.current_step,
                Job.attempt_count,
                Job.error_code,
                Job.created_at,
                Job.updated_at,
            ).where(*provider_scope(job))
        )
    ).one_or_none()
    if provider is None:
        if datetime.now(UTC) - utc(job.updated_at) > timedelta(
            seconds=settings.external_summary_job_visibility_grace_seconds,
        ):
            return failure(
                view, "WBS_JOB_UNAVAILABLE", "Waiting for the WBS job record timed out.",
                restart_allowed=not await has_possible_provider_work(db, job),
            )
        return view

    normalized = STATUSES.get(provider.status.upper())
    result_grace_elapsed = datetime.now(UTC) - utc(provider.updated_at) > timedelta(
        seconds=settings.external_summary_import_grace_seconds
    )
    if normalized is None or not 0 <= provider.progress <= 100 or provider.attempt_count < 0:
        return failure(
            view, "WBS_STATUS_INVALID", "The WBS service returned an invalid job state.",
            restart_allowed=normalized not in ACTIVE
            and (normalized != ProcessingStatus.COMPLETED or result_grace_elapsed),
        )
    if normalized == "COMPLETED" and provider.progress != 100 and result_grace_elapsed:
        return failure(
            view, "WBS_STATUS_INVALID", "The completed WBS job reported inconsistent progress.",
            restart_allowed=True,
        )
    keys = (settings.external_wbs_api_key, settings.external_summary_api_key)
    secrets = tuple(key.get_secret_value() for key in keys if key and key.get_secret_value())
    step = provider.current_step or ""
    safe_step = step if step.isprintable() and not any(key in step for key in secrets) else None
    code = provider.error_code or ""
    safe_error = (
        code if STATUS_CODE.fullmatch(code) and not any(key in code for key in secrets) else None
    )
    ready = normalized == "COMPLETED" and provider.progress == 100
    stopped = normalized in {"FAILED", "CANCELLED"}
    return view.model_copy(
        update={
            "status": "IN_PROGRESS" if normalized == "COMPLETED" else normalized,
            "current_step": "Finalizing WBS" if normalized == "COMPLETED" else safe_step,
            "progress": provider.progress,
            "attempt_count": provider.attempt_count,
            "created_at": provider.created_at,
            "updated_at": provider.updated_at,
            "error_code": safe_error if stopped else None,
            "error_message": f"The WBS service reported {normalized.lower()}." if stopped else None,
            "result_ready": ready,
            "restart_allowed": stopped,
        }
    )


async def import_result(db: AsyncSession, job: Job, settings: Settings) -> JobResponse:
    if not is_external(job) or job.workflow_id is None:
        raise HTTPException(404, detail="External WBS job not found.")
    workflow, document = await load_workflow(db, job.tenant_id, job.workflow_id, lock=True)
    await db.refresh(job, with_for_update=True)
    if (workflow.generation_job_id, workflow.project_id, str(document.id)) != (
        job.id,
        job.project_id,
        job.request_payload["document_id"],
    ):
        raise HTTPException(409, detail="The generation attempt is no longer linked.")
    view = await read_status(db, job, settings)
    if not view.result_ready:
        return view

    run = await require_ready_active_run(db, job.tenant_id, document)
    summary = await db.scalar(
        select(DocumentSummary).where(
            DocumentSummary.id == workflow.summary_id,
            DocumentSummary.tenant_id == job.tenant_id,
            DocumentSummary.document_id == document.id,
        )
    )
    if (
        run.id != workflow.processing_run_id
        or summary is None
        or not summary.is_approved
        or summary.revision != job.request_payload["summary_revision"]
    ):
        raise HTTPException(409, detail="The approved summary or document processing run changed.")

    size = byte_size(db, Job.result_payload)
    result = (
        await db.execute(
            select(
                size.label("size"),
                case((size <= transport.MAX_RESULT_BYTES, Job.result_payload), else_=None).label(
                    "payload"
                ),
            )
            .where(*provider_scope(job), func.upper(Job.status) == "COMPLETED", Job.progress == 100)
            .with_for_update(read=True)
        )
    ).one_or_none()

    if result is not None and (result.size or 0) > transport.MAX_RESULT_BYTES:
        limit_mib = transport.MAX_RESULT_BYTES // (1024 * 1024)
        raise ResultUnavailable(
            422, detail=f"The completed WBS result exceeds the {limit_mib} MiB import limit."
        )

    if result is None or result.payload in ({}, None):
        if datetime.now(UTC) - utc(view.updated_at) > timedelta(
            seconds=settings.external_summary_import_grace_seconds,
        ):
            raise ResultUnavailable(
                503, detail="The completed WBS job has not published its result."
            )
        return view
    try:
        tree, coverage = WbsResult.model_validate(result.payload).draft(
            document_id=document.id,
            project_id=workflow.project_id,
            run_id=run.id,
        )
    except (ValidationError, ValueError):
        raise ResultUnavailable(
            422, detail="The completed WBS result is invalid for this workflow."
        ) from None

    project = await db.scalar(
        select(Project)
        .where(
            Project.id == job.project_id,
            Project.tenant_id == job.tenant_id,
        )
        .with_for_update()
    )
    if project is None or project.status != "ACTIVE":
        raise HTTPException(409, detail="The project is unavailable.")
    last_version = await db.scalar(
        select(func.max(WbsVersion.version_number)).where(
            WbsVersion.tenant_id == job.tenant_id,
            WbsVersion.project_id == project.id,
        )
    )
    version = WbsVersion(
        tenant_id=job.tenant_id,
        project_id=project.id,
        generation_job_id=job.id,
        workflow_id=workflow.id,
        version_number=(last_version or 0) + 1,
        tree=tree,
        scope_coverage=coverage,
        generated_snapshot={"tree": tree, "scope_coverage": coverage},
    )
    db.add(version)
    await db.flush()
    workflow.wbs_version_id = version.id
    workflow.checkpoint_revision += 1
    job.status = ProcessingStatus.COMPLETED
    job.progress = 100
    job.attempt_count = view.attempt_count
    job.current_step = "WBS draft ready for review"
    job.result_payload = {**job.result_payload, "wbs_version_id": str(version.id)}
    await db.flush()
    await db.refresh(job)
    return local_status(job)


async def original_external_result(db: AsyncSession, version: WbsVersion) -> WbsResult | None:
    """Read the exact provider job bound to this version, document and processing run."""
    if not version.workflow_id or not version.generation_job_id:
        return
    workflow = await db.get(DocumentWorkflow, version.workflow_id)
    job = await db.get(Job, version.generation_job_id)
    if (
        workflow is None or job is None or not is_external(job)
        or (job.tenant_id, job.project_id, job.workflow_id)
        != (version.tenant_id, version.project_id, workflow.id)
        or (workflow.tenant_id, workflow.project_id)
        != (version.tenant_id, version.project_id)
        or workflow.processing_run_id is None
        or str(workflow.document_id) != job.request_payload.get("document_id")
        or job.result_payload.get("wbs_version_id") != str(version.id)
        or "external_job_id" not in job.result_payload
    ):
        return
    size = byte_size(db, Job.result_payload)
    try:
        payload = await db.scalar(
            select(Job.result_payload).where(
                *provider_scope(job), size <= transport.MAX_RESULT_BYTES,
                func.upper(Job.status) == "COMPLETED", Job.progress == 100,
            )
        )
        if not payload:
            return
        result = WbsResult.model_validate(payload)
        data = result.data
        if (data.document_id, data.project_id, data.processing_run_id) == (
            workflow.document_id, workflow.project_id, workflow.processing_run_id,
        ):
            return result
    except ValueError:
        return


async def original_external_draft(
    db: AsyncSession, version: WbsVersion
) -> tuple[list, dict] | None:
    result = await original_external_result(db, version)
    if result is not None:
        data = result.data
        try:
            return result.draft(
                document_id=data.document_id, project_id=data.project_id,
                run_id=data.processing_run_id,
            )
        except ValueError:
            return


async def restore_source_classification(
    db: AsyncSession, version: WbsVersion, response: WbsVersionResponse
) -> None:
    # Older imports discarded the provider metadata. Restore it without changing the saved tree.
    review = response.scope_coverage.get("external_wbs_review")
    if not isinstance(review, dict):
        return
    if review.get("mapping_version") and review.get("source_classification_version"):
        response.scope_coverage = mapping_coverage(response.tree, response.scope_coverage)
        return
    saved = version.generated_snapshot or {}
    if "requirementMappings" in saved.get("scope_coverage", {}):
        original = saved["tree"]
        coverage = saved["scope_coverage"]
    else:
        snapshot = await original_external_draft(db, version)
        if snapshot is None:
            return
        original, coverage = snapshot

    source_nodes = {node["id"]: node for node in iter_nodes(original)}
    requirements = {item["id"] for item in coverage["requirementMappings"]}
    tree = deepcopy(response.tree)
    for node in iter_nodes(tree):
        source = source_nodes.get(node.get("id"))
        if source is not None:
            for key in ("sourceClassification", "isAiAdded"):
                node.pop(key, None)
                if key in source:
                    node[key] = source[key]
            if "requirementIds" in source:
                node.setdefault("requirementIds", source["requirementIds"])
            saved_evidence = node.get("evidence")
            source_evidence = source.get("evidence", {})
            if (
                isinstance(saved_evidence, dict)
                and saved_evidence.get("text") == source_evidence.get("text")
            ):
                saved_evidence.setdefault("pages", source_evidence.get("pages", []))
        elif node.get("requirementIds") and requirements.intersection(node["requirementIds"]):
            node["sourceClassification"] = "needs_review"
    response.tree = tree
    response.scope_coverage = mapping_coverage(tree, {**response.scope_coverage, **coverage})
