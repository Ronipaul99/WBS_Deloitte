"""Server-side transport for the provider's WBS v3 endpoints."""

import asyncio
import json
from typing import Literal
from uuid import UUID

import httpx
from fastapi import HTTPException
from pydantic import BaseModel

from app.core.config import Settings
from app.services.external_summary_transport import ORIGIN

PATH = "/api/v3/wbs"
MAX_RESULT_BYTES = 2_097_152


class Acknowledgement(BaseModel):
    job_id: UUID
    document_id: UUID
    job_type: Literal["WBS_GENERATION"]


class ProviderError(Exception):
    def __init__(self, *, unsent: bool = False):
        self.unsent = unsent


def api_key(settings: Settings) -> str:
    secret = settings.external_wbs_api_key or settings.external_summary_api_key
    value = secret.get_secret_value() if secret else ""
    if not 1 <= len(value) <= 512 or any(not 33 <= ord(char) <= 126 for char in value):
        raise HTTPException(503, detail="The WBS service API key is unavailable.")
    return value


async def submit(
    document_id: UUID, key: str, *, transport: httpx.AsyncBaseTransport | None = None
) -> Acknowledgement:
    try:
        async with (
            asyncio.timeout(15),
            httpx.AsyncClient(
                timeout=httpx.Timeout(15, connect=5),
                transport=transport,
                follow_redirects=False,
                trust_env=False,
            ) as client,
        ):
            async with client.stream(
                "POST",
                ORIGIN + PATH,
                json={"document_id": str(document_id)},
                headers={
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                    "Accept-Encoding": "identity",
                    "ngrok-skip-browser-warning": "true",
                    "X-API-Key": key,
                },
            ) as response:
                if (
                    response.status_code not in {200, 201, 202}
                    or response.headers.get("content-type", "").split(";")[0] != "application/json"
                    or response.headers.get("content-encoding", "identity") != "identity"
                ):
                    raise ProviderError()
                data = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(data) + len(chunk) > 16_384:
                        raise ProviderError()
                    data.extend(chunk)
                if key.encode() in data:
                    raise ProviderError()
                ack = Acknowledgement.model_validate(json.loads(data))
    except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
        raise ProviderError(unsent=True) from None
    except (httpx.HTTPError, TimeoutError, ValueError, RecursionError):
        raise ProviderError() from None
    if ack.document_id != document_id:
        raise ProviderError()
    return ack
