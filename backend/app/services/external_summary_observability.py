"""Request-correlated summary observations with bounded metric labels."""

import logging
from datetime import UTC, datetime
from uuid import UUID

from prometheus_client import Counter, Histogram

logger = logging.getLogger("uvicorn.error.wbs.external_summary")
PHASE_EVENTS = Counter(
    "wbs_external_summary_phase_total",
    "External summary lifecycle observations",
    ["phase", "outcome"],
)
PHASE_DURATION = Histogram(
    "wbs_external_summary_phase_seconds",
    "Measured external summary intervals by phase",
    ["phase", "outcome"],
    buckets=(0.05, 0.25, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1800),
)


def sampled_summary_request(request_id: UUID) -> bool:
    # Keep every phase of a sampled request together across API and worker processes.
    return request_id.int % 10 == 0


def record_summary_phase(
    phase: str,
    outcome: str,
    tenant_id: UUID,
    request_id: UUID,
    *,
    job_id: UUID | None = None,
    database_at: datetime | None = None,
    elapsed_seconds: float | None = None,
) -> None:
    PHASE_EVENTS.labels(phase=phase, outcome=outcome).inc()
    if elapsed_seconds is not None and elapsed_seconds >= 0:
        PHASE_DURATION.labels(phase=phase, outcome=outcome).observe(elapsed_seconds)
    if sampled_summary_request(request_id):
        logger.info(
            "external_summary_phase phase=%s outcome=%s tenant_id=%s request_id=%s job_id=%s "
            "clock=%s observed_at=%s elapsed_seconds=%s",
            phase,
            outcome,
            tenant_id,
            request_id,
            job_id or "-",
            "database" if database_at is not None else "host_utc",
            (database_at or datetime.now(UTC)).isoformat(),
            elapsed_seconds,
        )
