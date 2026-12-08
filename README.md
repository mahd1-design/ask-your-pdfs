# Ask Your PDFs: a RAG service on FastAPI

Upload 1–3 PDFs and ask questions about them. Every answer cites the file and page it came from.

This follows on from my earlier [RAG exercise](https://github.com/mahd1-design/rag_exercise), which was a notebook/script with a Gradio UI over a fixed set of PDFs. This version is a deployable web service.

| | RAG exercise (v1) | This service (v2) |
|---|---|---|
| Interface | Gradio | FastAPI + custom HTML/JS UI |
| Documents | Fixed folder | User uploads (max 3 × 10 MB) |
| Secrets | Hard-coded / `getpass` | `.env` / platform env vars |
| Abuse protection | None | Per-IP rate limits + global daily budget |
| Deployment | Local | Docker → Render (or Cloudflare Containers) |

**Stack:** FastAPI · Cloudflare Workers AI (`@cf/baai/bge-m3` embeddings) · OpenRouter (LLM) · NumPy cosine search · pypdf

## How it works

```
Browser ──upload──▶ /api/upload ─▶ validate (type, size, pages) ─▶ extract text ─▶ chunk
                                                                                    │
                                                         Cloudflare bge-m3 embeddings
                                                                                    ▼
                                                     in-memory session (HttpOnly cookie, 60 min TTL)
Browser ──question─▶ /api/ask ──▶ embed question ─▶ top-k cosine search ─▶ OpenRouter LLM ─▶ answer + sources
```

## Run locally

```bash
python -m venv venv && source venv/bin/activate
pip install -r requirements-dev.txt
cp .env.example .env        # then fill in your keys
uvicorn app.main:app --reload
```

Open http://127.0.0.1:8000. With `ENVIRONMENT=development`, API docs are at `/docs`.

Run the tests (they use fakes and never call the real APIs):

```bash
pytest -q
```

## Configuration

All settings come from environment variables (see `.env.example` and `app/config.py`).

| Variable | Default | Purpose |
|---|---|---|
| `CF_ACCOUNT_ID`, `CF_API_TOKEN` | required | Cloudflare Workers AI embeddings |
| `OPENROUTER_API_KEY` | required | LLM calls |
| `LLM_MODEL` | `nvidia/nemotron-3.5-lightning:free` | Any OpenRouter model id |
| `LLM_REASONING` | `off` | `off` / `low` / `medium` / `high` / `default`. Thinking models can burn the token budget and return empty answers |
| `MAX_FILES` / `MAX_FILE_MB` / `MAX_PAGES_PER_FILE` | 3 / 10 / 200 | Upload limits |
| `RATE_LIMIT_UPLOAD` | `5/hour` | Per IP |
| `RATE_LIMIT_ASK` | `10/minute` | Per-IP burst limit |
| `DAILY_QUESTIONS_PER_USER` | `50` | Per IP per UTC day, shown as a live counter in the UI |
| `TRUST_CF_CONNECTING_IP` | `false` | Set `true` on Cloudflare so limits use the visitor's real IP |
| `DAILY_QUESTION_BUDGET` | `1000` | Global cap across all users, so tokens can't be drained |

## Security & production practices

- **No secrets in code.** Keys are read from env vars, and `.env` is git- and docker-ignored.
- **Token protection.** Per-IP rate limits (slowapi), a global daily LLM budget, `max_tokens` on every completion, and a cap on question length and chunks per session.
- **Upload hardening.** The `Content-Length` check rejects oversized requests before the body is read. Each file also goes through a per-file byte limit, a `%PDF-` magic-byte check, page limits, a rejection of encrypted PDFs, and filename sanitising.
- **Privacy & persistence.** The server keeps documents only in RAM, never on disk, and sessions expire after 60 minutes. The browser saves the finished index (passages + embeddings) in **IndexedDB** and the chat in `localStorage`. If the server restarts or sleeps (e.g. Cloudflare Containers), the browser re-sends the index to `POST /api/restore`, which validates it (sizes, file names, vector length, finite values) and rebuilds the session without re-embedding. Saved data expires after 30 days, and "New session" deletes it. The daily question counter stays server-side, so clearing storage cannot reset it.
- **Web security.** A strict CSP (no inline scripts), HSTS, `X-Frame-Options`, `nosniff`, and session cookies set to HttpOnly + Secure + SameSite=Strict. The UI renders answers with `textContent`, so there is no XSS through model output.
- **Prompt-injection mitigation.** Document text is passed in a delimited block, and the model is told to ignore instructions inside it.
- **Operations.** Non-root Docker user, `/healthz` health check, structured request logs, and upstream errors logged server-side but never leaked to users. OpenAPI docs are disabled in production.

## Deploy

### Render (simplest)
1. Push this folder to GitHub.
2. In Render, go to **New → Blueprint** and pick the repo. Render reads `render.yaml`.
3. Set `CF_ACCOUNT_ID`, `CF_API_TOKEN`, and `OPENROUTER_API_KEY` in the dashboard.

### Cloudflare
The app ships as a standard Docker image, so it can run on [Cloudflare Containers](https://developers.cloudflare.com/containers/) (requires the Workers Paid plan). The embeddings already run on Cloudflare Workers AI. You can also put a Render deployment behind Cloudflare DNS/proxy to get its WAF and edge rate limiting.

## Scaling

Sessions and rate-limit counters are in memory, so the service runs as **one worker**. To scale out, set `RATE_LIMIT_STORAGE_URI=redis://...` and move sessions to Redis or a vector DB (e.g. Cloudflare Vectorize).
