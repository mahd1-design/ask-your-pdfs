"""FastAPI entry point: upload 1-3 PDFs, then ask questions about them."""

import base64
import binascii
import logging
import time
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import numpy as np
from fastapi import Depends, FastAPI, File, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from slowapi import Limiter
from slowapi.errors import RateLimitExceeded
from slowapi.util import get_remote_address

from app.clients import CloudflareEmbedder, OpenRouterLLM, UpstreamError
from app.config import Settings, get_settings
from app.pdf import Chunk, PDFError, chunk_pages, extract_pages, safe_filename
from app.rag import build_messages, retrieve
from app.store import DailyBudget, Session, SessionStore, UserQuota

settings = get_settings()
logging.basicConfig(
    level=settings.log_level.upper(),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
)
logger = logging.getLogger("app")

STATIC_DIR = Path(__file__).parent / "static"
SESSION_COOKIE = "rag_session"

def client_ip(request: Request) -> str:
    """The visitor's IP: from Cloudflare's header when trusted, else the socket peer."""
    if get_settings().trust_cf_connecting_ip:
        if cf_ip := request.headers.get("cf-connecting-ip"):
            return cf_ip.strip()
    return get_remote_address(request)


limiter = Limiter(key_func=client_ip, storage_uri=settings.rate_limit_storage_uri)


# ---------- Lifespan & dependencies ----------


@asynccontextmanager
async def lifespan(app: FastAPI):
    async with httpx.AsyncClient(timeout=httpx.Timeout(60.0, connect=10.0)) as http:
        app.state.embedder = CloudflareEmbedder(settings, http)
        app.state.llm = OpenRouterLLM(settings, http)
        app.state.store = SessionStore(settings.session_ttl_minutes * 60, settings.max_sessions)
        app.state.budget = DailyBudget(settings.daily_question_budget)
        app.state.quota = UserQuota(settings.daily_questions_per_user)
        logger.info("Service started (env=%s, model=%s)", settings.environment, settings.llm_model)
        yield


def get_embedder(request: Request) -> CloudflareEmbedder:
    return request.app.state.embedder


def get_llm(request: Request) -> OpenRouterLLM:
    return request.app.state.llm


def get_store(request: Request) -> SessionStore:
    return request.app.state.store


def get_budget(request: Request) -> DailyBudget:
    return request.app.state.budget


def get_quota(request: Request) -> UserQuota:
    return request.app.state.quota


app = FastAPI(
    title="PDF Q&A Service",
    version="1.0.0",
    lifespan=lifespan,
    docs_url=None if settings.is_production else "/docs",
    redoc_url=None,
    openapi_url=None if settings.is_production else "/openapi.json",
)
app.state.limiter = limiter


# ---------- Middleware ----------

SECURITY_HEADERS = {
    "Content-Security-Policy": (
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
        "connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    ),
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
}


@app.middleware("http")
async def guard_and_log(request: Request, call_next):
    start = time.perf_counter()

    # Reject oversized bodies before they are read into memory.
    body_limits = {
        "/api/upload": (settings.max_request_bytes, f"Upload too large. Max {settings.max_file_mb:g} MB per file."),
        "/api/restore": (settings.max_restore_bytes, "Saved documents are too large to restore."),
    }
    if request.method == "POST" and request.url.path in body_limits:
        max_bytes, message = body_limits[request.url.path]
        length = request.headers.get("content-length")
        if length is None:
            return JSONResponse({"detail": "Content-Length required."}, status_code=411)
        if not length.isdigit() or int(length) > max_bytes:
            return JSONResponse({"detail": message}, status_code=413)

    response = await call_next(request)
    for name, value in SECURITY_HEADERS.items():
        response.headers.setdefault(name, value)
    if settings.is_production:
        response.headers.setdefault("Strict-Transport-Security", "max-age=63072000; includeSubDomains")

    logger.info(
        "%s %s -> %s (%.0f ms)",
        request.method,
        request.url.path,
        response.status_code,
        (time.perf_counter() - start) * 1000,
    )
    return response


# ---------- Error handlers ----------


@app.exception_handler(RateLimitExceeded)
async def rate_limited(request: Request, exc: RateLimitExceeded):
    return JSONResponse(
        {"detail": f"Too many requests ({exc.detail}). Please slow down."}, status_code=429
    )


@app.exception_handler(UpstreamError)
async def upstream_failed(request: Request, exc: UpstreamError):
    logger.error("Upstream failure: %s", exc)
    return JSONResponse(
        {"detail": "The AI service is temporarily unavailable. Please try again."}, status_code=502
    )


# ---------- Schemas ----------


class FileInfo(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    pages: int = Field(ge=0, le=10_000)
    chunks: int = Field(ge=0, le=100_000)


class ChunkModel(BaseModel):
    source: str = Field(min_length=1, max_length=100)
    page: int = Field(ge=1, le=10_000)
    text: str = Field(min_length=1, max_length=4000)


class IndexPayload(BaseModel):
    """A session's searchable index, sent to the browser to keep in IndexedDB."""

    dim: int = Field(ge=1, le=4096)
    vectors_b64: str  # little-endian float32, row-major (len(chunks) x dim)
    chunks: list[ChunkModel]


class UploadResponse(BaseModel):
    files: list[FileInfo]
    total_chunks: int
    index: IndexPayload


class RestoreRequest(BaseModel):
    files: list[FileInfo] = Field(min_length=1)
    index: IndexPayload


class RestoreResponse(BaseModel):
    files: list[FileInfo]
    total_chunks: int


class AskRequest(BaseModel):
    question: str = Field(min_length=1, max_length=4000)


class Source(BaseModel):
    file: str
    page: int
    snippet: str


class Usage(BaseModel):
    used: int
    limit: int
    remaining: int
    resets_in_seconds: int


class AskResponse(BaseModel):
    answer: str
    sources: list[Source]
    usage: Usage


# ---------- Routes ----------


@app.get("/", include_in_schema=False)
async def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/healthz", include_in_schema=False)
async def healthz() -> dict:
    return {"status": "ok"}


@app.get("/api/config")
async def public_config(s: Settings = Depends(get_settings)) -> dict:
    """Limits the UI needs for client-side validation."""
    return {
        "max_files": s.max_files,
        "max_file_mb": s.max_file_mb,
        "max_pages_per_file": s.max_pages_per_file,
        "max_question_chars": s.max_question_chars,
        "max_chunks_per_session": s.max_chunks_per_session,
    }


@app.get("/api/usage", response_model=Usage)
async def usage(request: Request, quota: UserQuota = Depends(get_quota)) -> Usage:
    """How many questions this user has asked today (drives the live counter)."""
    return Usage(**quota.snapshot(client_ip(request)))


@app.post("/api/upload", response_model=UploadResponse)
@limiter.limit(lambda: get_settings().rate_limit_upload)
async def upload(
    request: Request,
    files: list[UploadFile] = File(...),
    embedder: CloudflareEmbedder = Depends(get_embedder),
    store: SessionStore = Depends(get_store),
    s: Settings = Depends(get_settings),
):
    if not files:
        raise HTTPException(400, "Please choose at least one PDF.")
    if len(files) > s.max_files:
        raise HTTPException(400, f"You can upload at most {s.max_files} PDFs.")

    chunks, infos = [], []
    for upload_file in files:
        name = safe_filename(upload_file.filename)
        data = await upload_file.read(s.max_file_bytes + 1)
        if len(data) > s.max_file_bytes:
            raise HTTPException(413, f"{name} is larger than {s.max_file_mb:g} MB.")
        try:
            pages = await run_in_threadpool(extract_pages, data, s.max_pages_per_file)
        except PDFError as exc:
            raise HTTPException(400, f"{name}: {exc}.") from exc
        file_chunks = chunk_pages(name, pages, s.chunk_size, s.chunk_overlap)
        chunks.extend(file_chunks)
        infos.append(FileInfo(name=name, pages=len(pages), chunks=len(file_chunks)))

    if not chunks:
        raise HTTPException(422, "No text found. Scanned/image-only PDFs are not supported.")
    if len(chunks) > s.max_chunks_per_session:
        raise HTTPException(413, "These documents contain too much text. Try fewer or shorter PDFs.")

    vectors = await embedder.embed([c.text for c in chunks])

    logger.info("Indexed %d files / %d chunks", len(infos), len(chunks))
    index = IndexPayload(
        dim=int(vectors.shape[1]),
        vectors_b64=base64.b64encode(vectors.astype("<f4").tobytes()).decode("ascii"),
        chunks=[ChunkModel(source=c.source, page=c.page, text=c.text) for c in chunks],
    )
    body = UploadResponse(files=infos, total_chunks=len(chunks), index=index)
    return _start_session(request, store, s, infos, chunks, vectors, body.model_dump())


@app.post("/api/restore", response_model=RestoreResponse)
@limiter.limit(lambda: get_settings().rate_limit_restore)
async def restore(
    request: Request,
    payload: RestoreRequest,
    store: SessionStore = Depends(get_store),
    s: Settings = Depends(get_settings),
):
    """Recreate a session from an index the browser saved earlier (no re-embedding)."""
    idx = payload.index
    if len(payload.files) > s.max_files:
        raise HTTPException(400, f"At most {s.max_files} documents.")
    if not idx.chunks:
        raise HTTPException(422, "Saved index is empty.")
    if len(idx.chunks) > s.max_chunks_per_session:
        raise HTTPException(413, "These documents contain too much text. Try fewer or shorter PDFs.")

    names = {safe_filename(f.name) for f in payload.files}
    if any(safe_filename(c.source) not in names for c in idx.chunks):
        raise HTTPException(422, "Saved index does not match its file list.")

    try:
        raw = base64.b64decode(idx.vectors_b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(422, "Saved index is corrupted.") from exc
    if len(raw) != len(idx.chunks) * idx.dim * 4:
        raise HTTPException(422, "Saved index is corrupted.")
    vectors = np.frombuffer(raw, dtype="<f4").reshape(len(idx.chunks), idx.dim).astype(np.float32)
    if not np.isfinite(vectors).all():
        raise HTTPException(422, "Saved index is corrupted.")
    vectors /= np.clip(np.linalg.norm(vectors, axis=1, keepdims=True), 1e-12, None)

    infos = [FileInfo(name=safe_filename(f.name), pages=f.pages, chunks=f.chunks) for f in payload.files]
    chunks = [Chunk(source=safe_filename(c.source), page=c.page, text=c.text) for c in idx.chunks]
    logger.info("Restored %d files / %d chunks from browser storage", len(infos), len(chunks))
    body = RestoreResponse(files=infos, total_chunks=len(chunks))
    return _start_session(request, store, s, infos, chunks, vectors, body.model_dump())


@app.get("/api/session")
async def session_status(request: Request, store: SessionStore = Depends(get_store)) -> dict:
    """Whether this browser's server-side session is still alive (it is lost when the server sleeps)."""
    sid = request.cookies.get(SESSION_COOKIE)
    session = store.get(sid) if sid else None
    return {"active": session is not None, "files": [f["name"] for f in session.files] if session else []}


def _start_session(request, store, s, infos, chunks, vectors, body: dict) -> JSONResponse:
    if old := request.cookies.get(SESSION_COOKIE):
        store.delete(old)
    sid = store.create(Session(files=[i.model_dump() for i in infos], chunks=chunks, vectors=vectors))
    response = JSONResponse(body)
    response.set_cookie(
        SESSION_COOKIE,
        sid,
        max_age=s.session_ttl_minutes * 60,
        httponly=True,
        secure=s.cookie_secure,
        samesite="strict",
    )
    return response


@app.post("/api/ask", response_model=AskResponse)
@limiter.limit(lambda: get_settings().rate_limit_ask)
async def ask(
    request: Request,
    payload: AskRequest,
    embedder: CloudflareEmbedder = Depends(get_embedder),
    llm: OpenRouterLLM = Depends(get_llm),
    store: SessionStore = Depends(get_store),
    budget: DailyBudget = Depends(get_budget),
    quota: UserQuota = Depends(get_quota),
    s: Settings = Depends(get_settings),
) -> AskResponse:
    question = payload.question.strip()
    if not question:
        raise HTTPException(422, "Question must not be empty.")
    if len(question) > s.max_question_chars:
        raise HTTPException(422, f"Question is too long (max {s.max_question_chars} characters).")

    sid = request.cookies.get(SESSION_COOKIE)
    session = store.get(sid) if sid else None
    if session is None:
        raise HTTPException(
            404, f"No documents found. Upload PDFs first (they expire after {s.session_ttl_minutes} min)."
        )

    user = client_ip(request)
    if not quota.consume(user):
        raise HTTPException(
            429, f"You've used all {quota.limit} questions for today. The counter resets at midnight UTC."
        )
    if not budget.consume():
        quota.refund(user)
        raise HTTPException(503, "The service has reached its daily limit. Please come back tomorrow.")

    try:
        query_vec = (await embedder.embed([question]))[0]
        if query_vec.shape[0] != session.vectors.shape[1]:
            # A restored index made with a different embedding model.
            quota.refund(user)
            budget.refund()
            raise HTTPException(409, "Your saved documents are out of date. Please upload them again.")
        hits = retrieve(session, query_vec, s.top_k)
        answer = await llm.complete(build_messages(question, hits))
    except UpstreamError:
        # Don't charge the user for our provider's failure.
        quota.refund(user)
        budget.refund()
        raise

    return AskResponse(
        answer=answer,
        sources=[Source(file=c.source, page=c.page, snippet=c.text[:240]) for c in hits],
        usage=Usage(**quota.snapshot(user)),
    )


@app.delete("/api/session", status_code=204)
async def clear_session(request: Request, store: SessionStore = Depends(get_store)):
    if sid := request.cookies.get(SESSION_COOKIE):
        store.delete(sid)
    response = JSONResponse(None, status_code=204)
    response.delete_cookie(SESSION_COOKIE)
    return response


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
