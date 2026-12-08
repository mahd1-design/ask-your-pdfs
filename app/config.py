"""Application settings, loaded from environment variables / a local .env file.

Secrets never live in code: they come from the environment (Render/Cloudflare
dashboard in production, an untracked .env file locally).
"""

from functools import lru_cache

from pydantic import SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    # --- Credentials (required) ---
    cf_account_id: str
    cf_api_token: SecretStr
    openrouter_api_key: SecretStr

    # --- Models ---
    embed_model: str = "@cf/baai/bge-m3"
    llm_model: str = "nvidia/nemotron-3.5-lightning:free"
    llm_max_tokens: int = 2000
    llm_reasoning: str = "off"  # off | low | medium | high | default (model decides)
    llm_temperature: float = 0.0

    # --- Upload limits ---
    max_files: int = 3
    max_file_mb: float = 10.0
    max_pages_per_file: int = 200
    max_chunks_per_session: int = 1200

    # --- Retrieval ---
    chunk_size: int = 1000
    chunk_overlap: int = 150
    top_k: int = 5
    max_question_chars: int = 500

    # --- Abuse protection (protects your API tokens) ---
    rate_limit_upload: str = "5/hour"
    rate_limit_ask: str = "10/minute"  # burst protection per IP
    rate_limit_restore: str = "30/hour"  # re-sending documents saved in the browser
    daily_questions_per_user: int = 50  # per IP per UTC day, shown live in the UI
    daily_question_budget: int = 1000  # global cap across ALL users
    rate_limit_storage_uri: str = "memory://"  # e.g. redis://... when scaling out
    # Behind Cloudflare (Containers/proxy) the real visitor IP is in CF-Connecting-IP.
    # Only enable when the app is reachable exclusively through Cloudflare, or the
    # header could be spoofed to dodge rate limits.
    trust_cf_connecting_ip: bool = False

    # --- Sessions ---
    session_ttl_minutes: int = 60
    max_sessions: int = 200

    # --- Runtime ---
    environment: str = "production"
    cookie_secure: bool = True
    log_level: str = "INFO"

    @property
    def max_file_bytes(self) -> int:
        return int(self.max_file_mb * 1024 * 1024)

    @property
    def max_request_bytes(self) -> int:
        # all files + 1 MB multipart overhead
        return self.max_files * self.max_file_bytes + 1024 * 1024

    @property
    def max_restore_bytes(self) -> int:
        # per chunk: 1024-dim float32 vector as base64 (~5.5 KB) + text/JSON (~6 KB)
        return self.max_chunks_per_session * 12_000

    @property
    def is_production(self) -> bool:
        return self.environment.lower() == "production"


@lru_cache
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]
