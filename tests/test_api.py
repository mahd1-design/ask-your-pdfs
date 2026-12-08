from app.pdf import split_text
from tests.conftest import make_pdf


def upload(client, *docs):
    files = [("files", (name, data, "application/pdf")) for name, data in docs]
    return client.post("/api/upload", files=files)


def test_health_and_ui(client):
    assert client.get("/healthz").json() == {"status": "ok"}
    page = client.get("/")
    assert page.status_code == 200
    assert "Content-Security-Policy" in page.headers


def test_upload_then_ask(client, fake_llm):
    r = upload(client, ("cats.pdf", make_pdf("Cats sleep sixteen hours a day")))
    assert r.status_code == 200, r.text
    assert r.json()["files"][0] == {"name": "cats.pdf", "pages": 1, "chunks": 1}

    r = client.post("/api/ask", json={"question": "How long do cats sleep?"})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["answer"].startswith("Fake answer")
    assert body["sources"][0]["file"] == "cats.pdf"
    assert "Cats sleep" in fake_llm.calls[0][1]["content"]


def test_ask_without_upload(client):
    r = client.post("/api/ask", json={"question": "hello?"})
    assert r.status_code == 404


def test_rejects_too_many_files(client):
    pdf = make_pdf("x")
    r = upload(client, *[(f"{i}.pdf", pdf) for i in range(4)])
    assert r.status_code == 400


def test_rejects_non_pdf(client):
    r = upload(client, ("evil.pdf", b"MZ not a pdf"))
    assert r.status_code == 400
    assert "not a PDF" in r.json()["detail"]


def test_rejects_oversized_file(client):
    big = make_pdf("x") + b"0" * 60_000  # limit is 0.05 MB in tests
    r = upload(client, ("big.pdf", big))
    assert r.status_code == 413


def test_rejects_long_question(client):
    upload(client, ("a.pdf", make_pdf("hello world")))
    r = client.post("/api/ask", json={"question": "x" * 501})
    assert r.status_code == 422


def test_rate_limit(client):
    upload(client, ("a.pdf", make_pdf("hello world")))
    codes = [client.post("/api/ask", json={"question": "hi"}).status_code for _ in range(6)]
    assert codes[:5] == [200] * 5
    assert codes[5] == 429


def test_session_cleared(client):
    upload(client, ("a.pdf", make_pdf("hello world")))
    assert client.delete("/api/session").status_code == 204
    assert client.post("/api/ask", json={"question": "hi"}).status_code == 404


def test_split_text_respects_size():
    chunks = split_text("word " * 1000, size=200, overlap=20)
    assert all(len(c) <= 200 for c in chunks)
    assert len(chunks) > 1


def test_usage_counter_and_daily_quota(client):
    from app.store import UserQuota

    client.app.state.quota = UserQuota(2)
    assert client.get("/api/usage").json()["used"] == 0

    upload(client, ("a.pdf", make_pdf("hello world")))
    r1 = client.post("/api/ask", json={"question": "hi"}).json()
    assert r1["usage"] == {**r1["usage"], "used": 1, "remaining": 1, "limit": 2}
    client.post("/api/ask", json={"question": "hi"})

    r3 = client.post("/api/ask", json={"question": "hi"})
    assert r3.status_code == 429
    assert "all 2 questions" in r3.json()["detail"]
    assert client.get("/api/usage").json()["remaining"] == 0


def test_failed_answer_is_not_charged(client, fake_llm):
    from app.clients import UpstreamError

    async def boom(messages):
        raise UpstreamError("down")

    fake_llm.complete = boom
    upload(client, ("a.pdf", make_pdf("hello world")))
    assert client.post("/api/ask", json={"question": "hi"}).status_code == 502
    assert client.get("/api/usage").json()["used"] == 0


def test_cf_connecting_ip_separates_users_when_trusted(client, monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "trust_cf_connecting_ip", True)
    upload(client, ("a.pdf", make_pdf("hello world")))
    client.post("/api/ask", json={"question": "hi"}, headers={"CF-Connecting-IP": "1.1.1.1"})
    assert client.get("/api/usage", headers={"CF-Connecting-IP": "1.1.1.1"}).json()["used"] == 1
    assert client.get("/api/usage", headers={"CF-Connecting-IP": "2.2.2.2"}).json()["used"] == 0


def test_cf_connecting_ip_ignored_by_default(client):
    upload(client, ("a.pdf", make_pdf("hello world")))
    client.post("/api/ask", json={"question": "hi"}, headers={"CF-Connecting-IP": "1.1.1.1"})
    assert client.get("/api/usage", headers={"CF-Connecting-IP": "2.2.2.2"}).json()["used"] == 1


# ---------- browser storage: upload returns an index, restore rebuilds the session ----------


def test_upload_returns_index_and_restore_rebuilds_session(client):
    r = upload(client, ("cats.pdf", make_pdf("Cats sleep sixteen hours a day")))
    body = r.json()
    idx = body["index"]
    assert idx["dim"] == 26 and len(idx["chunks"]) == 1
    assert client.get("/api/session").json() == {"active": True, "files": ["cats.pdf"]}

    # Simulate the server going to sleep: the in-memory session is gone.
    client.app.state.store._data.clear()
    assert client.get("/api/session").json()["active"] is False
    assert client.post("/api/ask", json={"question": "cats?"}).status_code == 404

    r = client.post("/api/restore", json={"files": body["files"], "index": idx})
    assert r.status_code == 200, r.text
    assert r.json()["total_chunks"] == 1
    r = client.post("/api/ask", json={"question": "How long do cats sleep?"})
    assert r.status_code == 200
    assert r.json()["sources"][0]["file"] == "cats.pdf"


def test_restore_rejects_corrupted_vectors(client):
    body = upload(client, ("a.pdf", make_pdf("hello world"))).json()
    idx = {**body["index"], "vectors_b64": body["index"]["vectors_b64"][:-8]}
    assert client.post("/api/restore", json={"files": body["files"], "index": idx}).status_code == 422


def test_restore_rejects_chunks_from_unknown_files(client):
    body = upload(client, ("a.pdf", make_pdf("hello world"))).json()
    idx = body["index"]
    idx["chunks"][0]["source"] = "other.pdf"
    assert client.post("/api/restore", json={"files": body["files"], "index": idx}).status_code == 422


def test_restore_rejects_dimension_mismatch_on_ask(client):
    import base64

    import numpy as np

    vec = base64.b64encode(np.ones(8, dtype="<f4").tobytes()).decode()
    payload = {
        "files": [{"name": "a.pdf", "pages": 1, "chunks": 1}],
        "index": {"dim": 8, "vectors_b64": vec, "chunks": [{"source": "a.pdf", "page": 1, "text": "hi"}]},
    }
    assert client.post("/api/restore", json=payload).status_code == 200
    r = client.post("/api/ask", json={"question": "hi"})
    assert r.status_code == 409
    assert client.get("/api/usage").json()["used"] == 0
