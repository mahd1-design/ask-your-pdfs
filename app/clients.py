"""Thin async clients for the external AI providers."""

import asyncio
import logging

import httpx
import numpy as np

from app.config import Settings

logger = logging.getLogger(__name__)

EMBED_BATCH_SIZE = 50
EMBED_CONCURRENCY = 4


class UpstreamError(RuntimeError):
    """An AI provider failed. Details are logged, never shown to users."""


class CloudflareEmbedder:
    def __init__(self, settings: Settings, http: httpx.AsyncClient) -> None:
        self._http = http
        self._url = (
            f"https://api.cloudflare.com/client/v4/accounts/"
            f"{settings.cf_account_id}/ai/run/{settings.embed_model}"
        )
        self._headers = {"Authorization": f"Bearer {settings.cf_api_token.get_secret_value()}"}

    async def _embed_batch(self, batch: list[str], limit: asyncio.Semaphore) -> list[list[float]]:
        async with limit:
            try:
                resp = await self._http.post(self._url, headers=self._headers, json={"text": batch})
                resp.raise_for_status()
                body = resp.json()
                if not body.get("success"):
                    raise UpstreamError(f"Cloudflare error: {body.get('errors')}")
                data = body["result"]["data"]
            except httpx.HTTPError as exc:
                logger.error("Embedding request failed: %s", exc)
                raise UpstreamError("embedding service unavailable") from exc
            except (KeyError, ValueError) as exc:
                raise UpstreamError("unexpected embedding response") from exc
        if len(data) != len(batch):
            raise UpstreamError("embedding count mismatch")
        return data

    async def embed(self, texts: list[str]) -> np.ndarray:
        """Return L2-normalised float32 vectors, one row per text (order preserved)."""
        limit = asyncio.Semaphore(EMBED_CONCURRENCY)
        batches = [texts[i : i + EMBED_BATCH_SIZE] for i in range(0, len(texts), EMBED_BATCH_SIZE)]
        results = await asyncio.gather(*(self._embed_batch(b, limit) for b in batches))
        vectors = [v for batch in results for v in batch]

        arr = np.asarray(vectors, dtype=np.float32)
        norms = np.linalg.norm(arr, axis=1, keepdims=True)
        return arr / np.clip(norms, 1e-12, None)


class OpenRouterLLM:
    URL = "https://openrouter.ai/api/v1/chat/completions"

    def __init__(self, settings: Settings, http: httpx.AsyncClient) -> None:
        self._http = http
        self._settings = settings
        self._headers = {
            "Authorization": f"Bearer {settings.openrouter_api_key.get_secret_value()}",
            "X-Title": "PDF Q&A Service",
        }

    async def complete(self, messages: list[dict[str, str]]) -> str:
        payload = {
            "model": self._settings.llm_model,
            "messages": messages,
            "max_tokens": self._settings.llm_max_tokens,
            "temperature": self._settings.llm_temperature,
        }
        # "Thinking" models can spend the whole token budget reasoning and return
        # an empty answer. RAG answers don't need it, so turn it off when allowed.
        if self._settings.llm_reasoning == "off":
            payload["reasoning"] = {"enabled": False}
        elif self._settings.llm_reasoning in ("low", "medium", "high"):
            payload["reasoning"] = {"effort": self._settings.llm_reasoning, "exclude": True}

        try:
            resp = await self._http.post(self.URL, headers=self._headers, json=payload)
            if resp.status_code >= 400:
                logger.error("LLM HTTP %s: %s", resp.status_code, resp.text[:500])
            resp.raise_for_status()
            body = resp.json()
            choice = body["choices"][0]
            content = (choice["message"].get("content") or "").strip()
        except httpx.HTTPError as exc:
            logger.error("LLM request failed: %s", exc)
            raise UpstreamError("language model unavailable") from exc
        except (KeyError, IndexError, ValueError, TypeError) as exc:
            raise UpstreamError("unexpected LLM response") from exc

        truncated = choice.get("finish_reason") == "length"
        if truncated:
            logger.warning("LLM answer truncated (model=%s); consider raising LLM_MAX_TOKENS", body.get("model"))
        if not content:
            raise UpstreamError(f"empty LLM answer (model={body.get('model')}, truncated={truncated})")
        return content + (" …" if truncated else "")
