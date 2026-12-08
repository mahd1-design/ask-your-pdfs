"use strict";

const $ = (id) => document.getElementById(id);
const limits = {
  max_files: 3, max_file_mb: 10, max_pages_per_file: 200,
  max_question_chars: 500, max_chunks_per_session: 1200,
};
const ENERGY = { idle: 1, drag: 2, thinking: 2.4, indexing: 3 };
const Lib = window.LocalLibrary;

const FILE_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M14 3v5h5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';
const X_ICON = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

const state = {
  files: [],        // chips: [{ name, size?, pages?, status: "indexing" | "ready" | "error" }]
  library: null,    // documents saved in this browser (see storage.js)
  synced: false,    // the server's in-memory session matches `library`
  ready: false,     // there are documents to ask about
  indexing: false,
  thinking: false,
  seq: 0,           // ignore stale responses
  chat: [],         // [{ q, a, sources }] saved in localStorage
};

// Daily question allowance (server is the source of truth).
const usage = { used: 0, limit: 50, remaining: 50, resetAt: 0 };
const RING_LENGTH = 2 * Math.PI * 27;

// ---------- helpers ----------

async function api(path, options = {}) {
  const res = await fetch(path, { credentials: "same-origin", ...options });
  if (res.status === 204) return null;
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    const detail = body && body.detail;
    const message = typeof detail === "string" ? detail
      : Array.isArray(detail) ? detail.map((d) => d.msg).join("; ")
      : `Request failed (${res.status})`;
    const err = new Error(message);
    err.status = res.status;
    throw err;
  }
  return body;
}

const postJson = (path, data) => api(path, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
});

const fmtSize = (b) => (b < 1048576 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1048576).toFixed(1)} MB`);
const isPdf = (f) => /\.pdf$/i.test(f.name) || f.type === "application/pdf";
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function setHint(text, kind = "") {
  const el = $("hint");
  el.textContent = text;
  el.className = `hint ${kind}`;
  if (kind === "error") showNotice(text);
}

// Prominent error banner inside the prompt box (the hint line is easy to miss).
function showNotice(text) {
  const el = $("notice");
  el.textContent = text;
  el.hidden = false;
}

function clearNotice() {
  $("notice").hidden = true;
}

function defaultHint() {
  return `Up to ${limits.max_files} PDFs · ${limits.max_file_mb} MB each`;
}

function readyHint(prefix = "Ready") {
  const lib = state.library;
  if (!lib) return defaultHint();
  const pages = lib.files.reduce((sum, f) => sum + (f.pages || 0), 0);
  return `${prefix} · ${pages} pages · ${lib.chunks.length} passages · saved in this browser`;
}

function updateEnergy() {
  const busy = state.indexing || state.thinking;
  document.body.classList.toggle("busy", busy);
  window.Space?.setEnergy(state.indexing ? ENERGY.indexing : state.thinking ? ENERGY.thinking : ENERGY.idle);
}

function updateComposer() {
  const q = $("question");
  const len = q.value.length;
  const over = len > limits.max_question_chars;
  $("counter").textContent = len ? `${len}/${limits.max_question_chars}` : "";
  $("counter").classList.toggle("over", over);
  const out = usage.remaining === 0;
  q.placeholder = out && state.ready
    ? `You've used today's ${usage.limit} questions. See you tomorrow!`
    : state.ready ? "Ask anything about your documents…"
    : state.indexing ? "Reading your documents…" : "Attach PDFs with + to begin…";
  $("send").disabled = !state.ready || state.indexing || state.thinking || !q.value.trim() || over || out;
  $("new-session").hidden = !state.ready && !document.body.classList.contains("chatting");
}

function autosize() {
  const q = $("question");
  q.style.height = "auto";
  q.style.height = `${Math.min(q.scrollHeight, 160)}px`;
}

function setBusy(indexing) {
  state.indexing = indexing;
  renderChips();
  updateComposer();
  updateEnergy();
}

// ---------- live usage counter ----------

function renderUsage(next, bump = false) {
  if (next) {
    if (typeof next.used === "number") usage.used = next.used;
    if (typeof next.limit === "number") usage.limit = next.limit;
    if (typeof next.remaining === "number") usage.remaining = next.remaining;
    if (typeof next.resets_in_seconds === "number") usage.resetAt = Date.now() + next.resets_in_seconds * 1000;
  }
  const level = usage.remaining === 0 ? "out" : usage.remaining <= 10 ? "low" : "";

  $("usage-used").textContent = usage.used;
  $("usage-limit").textContent = usage.limit;
  $("usage-left").textContent = usage.remaining === 0
    ? "Daily limit reached"
    : `${plural(usage.remaining, "question")} left today`;
  const frac = Math.min(1, usage.used / Math.max(1, usage.limit));
  $("ring-fill").style.strokeDashoffset = String(RING_LENGTH * (1 - frac));
  $("usage-panel").className = `panel usage ${level}`;
  $("usage-pill").className = `usage-pill ${level}`;
  $("usage-pill-text").textContent = `${usage.used}/${usage.limit} today`;

  if (bump) {
    const count = $("usage-used").parentElement;
    count.classList.remove("bump");
    void count.offsetWidth;
    count.classList.add("bump");
  }
  renderReset();
  updateComposer();
}

function renderReset() {
  if (!usage.resetAt) return;
  const ms = usage.resetAt - Date.now();
  if (ms <= 0) { fetchUsage(); return; }
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  $("usage-reset").textContent = `Resets in ${h ? `${h}h ` : ""}${m}m · midnight UTC`;
}

async function fetchUsage() {
  try { renderUsage(await api("/api/usage")); } catch { /* keep last known */ }
}

// ---------- attachments ----------

function renderChips() {
  const list = $("chips");
  list.replaceChildren();
  state.files.forEach((item) => {
    const li = document.createElement("li");
    li.className = `chip ${item.status}`;
    li.insertAdjacentHTML("afterbegin", FILE_ICON);

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = item.name;
    name.title = item.name;

    const stateEl = document.createElement("span");
    stateEl.className = "state";
    if (item.status === "indexing") {
      const spin = document.createElement("span");
      spin.className = "spin";
      spin.setAttribute("aria-label", "Working");
      stateEl.append(spin);
    } else if (item.status === "error") {
      stateEl.textContent = "failed";
    } else {
      stateEl.textContent = item.pages ? `${item.pages} p.` : item.size ? fmtSize(item.size) : "";
    }

    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "x";
    rm.setAttribute("aria-label", `Remove ${item.name}`);
    rm.insertAdjacentHTML("afterbegin", X_ICON);
    rm.disabled = state.indexing;
    rm.addEventListener("click", () => removeFile(item.name));

    li.append(name, stateEl, rm);
    list.append(li);
  });
}

function chipsFromLibrary() {
  state.files = state.library
    ? state.library.files.map((f) => ({ name: f.name, pages: f.pages, status: "ready" }))
    : [];
}

function addFiles(fileList) {
  if (state.indexing) { setHint("Please wait, still working on your documents…", "work"); return; }
  clearNotice();
  const problems = [];
  const fresh = [];
  const existing = new Set(state.library ? state.library.files.map((f) => f.name) : []);
  for (const f of fileList) {
    if (!isPdf(f)) { problems.push(`${f.name} is not a PDF`); continue; }
    if (f.size > limits.max_file_mb * 1048576) { problems.push(`${f.name} is over ${limits.max_file_mb} MB`); continue; }
    if (fresh.some((x) => x.name === f.name)) continue;
    const total = new Set([...existing, ...fresh.map((x) => x.name), f.name]).size;
    if (total > limits.max_files) { problems.push(`max ${limits.max_files} files — remove one first`); break; }
    fresh.push(f);
  }
  if (problems.length) setHint(problems.join(" · "), "error");
  if (fresh.length) uploadFiles(fresh, Boolean(problems.length));
}

// Upload new PDFs, merge them with the documents saved in this browser, and
// make sure the server holds the full set.
async function uploadFiles(files, keepHint = false) {
  const seq = ++state.seq;
  const names = new Set(files.map((f) => f.name));
  state.files = state.files.filter((x) => !names.has(x.name));
  files.forEach((f) => state.files.push({ name: f.name, size: f.size, status: "indexing" }));
  setBusy(true);
  if (!keepHint) setHint(`Reading ${plural(files.length, "document")}…`, "work");

  const form = new FormData();
  files.forEach((f) => form.append("files", f, f.name));

  try {
    const res = await api("/api/upload", { method: "POST", body: form });
    if (seq !== state.seq) return;
    const incoming = Lib.fromUpload(res);
    const merged = Lib.merge(state.library, incoming);

    if (merged.chunks.length > limits.max_chunks_per_session) {
      // Too much text in total: keep the old set and put it back on the server.
      throw Object.assign(new Error("Too much text in total. Remove a document before adding this one."), { resync: true });
    }

    const needsResync = merged !== incoming; // the upload replaced the server session with only the new files
    state.library = merged;
    state.synced = !needsResync;
    if (needsResync) await syncSession(seq);
    if (seq !== state.seq) return;

    chipsFromLibrary();
    state.ready = true;
    const saved = await Lib.save(merged);
    setHint(saved ? readyHint() : readyHint("Ready").replace(" · saved in this browser", ""), "ok");
    $("question").focus();
  } catch (err) {
    if (seq !== state.seq) return;
    state.files = state.files.filter((x) => !names.has(x.name));
    chipsFromLibrary();
    setHint(err.message, "error");
    if (err.resync && state.library) { state.synced = false; syncSession(seq).catch(() => {}); }
  } finally {
    if (seq === state.seq) setBusy(false);
  }
}

// Send the documents saved in this browser back to the server (after it slept,
// after a refresh, or after removing one). No re-reading or re-embedding needed.
async function syncSession(seq = state.seq) {
  if (!state.library) return;
  await postJson("/api/restore", Lib.toRestorePayload(state.library));
  if (seq === state.seq) state.synced = true;
}

async function removeFile(name) {
  if (state.indexing) return;
  clearNotice();
  const seq = ++state.seq;
  if (!state.library || state.library.files.length <= 1) {
    await clearDocuments();
    return;
  }
  state.library = Lib.without(state.library, name);
  state.synced = false;
  chipsFromLibrary();
  setBusy(true);
  setHint("Updating your documents…", "work");
  try {
    await Lib.save(state.library);
    await syncSession(seq);
    if (seq === state.seq) setHint(readyHint(), "ok");
  } catch (err) {
    if (seq === state.seq) setHint(err.message, "error");
  } finally {
    if (seq === state.seq) setBusy(false);
  }
}

async function clearDocuments() {
  state.seq++;
  state.library = null;
  state.synced = false;
  state.ready = false;
  state.files = [];
  await Lib.clear();
  api("/api/session", { method: "DELETE" }).catch(() => {});
  renderChips();
  setHint(defaultHint());
  updateComposer();
}

// ---------- conversation ----------

function scrollThread() {
  const t = $("thread");
  t.scrollTop = t.scrollHeight;
}

function renderSources(container, sources) {
  if (!sources || !sources.length) return;
  const row = document.createElement("div");
  row.className = "sources";
  const snippet = document.createElement("div");
  snippet.className = "snippet";
  snippet.hidden = true;

  const seen = new Set();
  sources.forEach((s) => {
    const key = `${s.file}#${s.page}`;
    if (seen.has(key)) return;
    seen.add(key);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "src";
    btn.textContent = `${s.file.replace(/\.pdf$/i, "")} · p. ${s.page}`;
    btn.setAttribute("aria-expanded", "false");
    btn.addEventListener("click", () => {
      const open = btn.getAttribute("aria-expanded") === "true";
      row.querySelectorAll(".src").forEach((b) => b.setAttribute("aria-expanded", "false"));
      if (open) { snippet.hidden = true; return; }
      btn.setAttribute("aria-expanded", "true");
      snippet.textContent = `${s.snippet.replace(/\s+/g, " ").trim()}…`;
      snippet.hidden = false;
    });
    row.append(btn);
  });
  container.append(row, snippet);
}

function addExchange(question, answer = null, sources = null) {
  document.body.classList.add("chatting");
  const qEl = document.createElement("div");
  qEl.className = "q";
  qEl.textContent = question;
  const aEl = document.createElement("div");
  if (answer === null) {
    aEl.className = "a thinking";
    aEl.textContent = "Searching your documents…";
  } else {
    aEl.className = "a";
    aEl.textContent = answer;
    renderSources(aEl, sources);
  }
  $("thread").append(qEl, aEl);
  scrollThread();
  return aEl;
}

async function askServer(question) {
  return postJson("/api/ask", { question });
}

async function ask(event) {
  event.preventDefault();
  const q = $("question");
  const question = q.value.trim();
  if (!state.ready) {
    $("attach").classList.remove("nudge");
    void $("attach").offsetWidth;
    $("attach").classList.add("nudge");
    setHint(state.indexing ? "Still reading your documents…" : "Attach at least one PDF first", state.indexing ? "work" : "error");
    return;
  }
  if (usage.remaining === 0) {
    setHint(`You've used all ${usage.limit} questions for today`, "error");
    return;
  }
  if (!question || $("send").disabled) return;

  // Count it right away so the counter feels live; the server's number wins afterwards.
  renderUsage({ used: usage.used + 1, remaining: Math.max(0, usage.remaining - 1) }, true);
  const aEl = addExchange(question);
  q.value = "";
  autosize();
  state.thinking = true;
  updateComposer();
  updateEnergy();

  try {
    if (!state.synced) await syncSession();
    let res;
    try {
      res = await askServer(question);
    } catch (err) {
      // The server forgot our documents (it slept or restarted): resend them and retry once.
      if (err.status !== 404 || !state.library) throw err;
      aEl.textContent = "Reconnecting your saved documents…";
      state.synced = false;
      await syncSession();
      aEl.textContent = "Searching your documents…";
      res = await askServer(question);
    }
    aEl.className = "a";
    aEl.textContent = res.answer;
    renderSources(aEl, res.sources);
    renderUsage(res.usage);
    state.chat.push({ q: question, a: res.answer, sources: res.sources });
    Lib.saveChat(state.chat);
  } catch (err) {
    aEl.className = "a error";
    aEl.textContent = err.message;
    fetchUsage(); // failed questions are refunded by the server
    if (err.status === 404 || err.status === 409) {
      setHint(err.status === 409 ? err.message : "Your documents expired. Attach them again.", "error");
      if (err.status === 409) await clearDocuments();
    }
  } finally {
    state.thinking = false;
    updateComposer();
    updateEnergy();
    scrollThread();
    q.focus();
  }
}

async function newSession() {
  await clearDocuments();
  state.chat = [];
  Lib.clearChat();
  state.thinking = false;
  $("thread").replaceChildren();
  clearNotice();
  document.body.classList.remove("chatting");
  updateComposer();
  updateEnergy();
}

// ---------- restore what this browser saved ----------

async function restoreFromBrowser() {
  state.chat = Lib.loadChat();
  state.chat.forEach((m) => addExchange(m.q, m.a, m.sources));

  const lib = await Lib.load();
  if (!lib) return;
  const seq = ++state.seq;
  state.library = lib;
  state.ready = true;
  chipsFromLibrary();
  updateComposer();
  setHint(readyHint(`Restored ${plural(lib.files.length, "document")}`), "ok");

  try {
    const s = await api("/api/session");
    const same = s.active && s.files.length === lib.files.length && lib.files.every((f) => s.files.includes(f.name));
    if (same) { state.synced = true; return; }
    setBusy(true);
    await syncSession(seq);
  } catch {
    // Not fatal: we'll try again when the user asks a question.
  } finally {
    if (seq === state.seq) setBusy(false);
  }
}

// ---------- drag & drop anywhere ----------

function setupDragAndDrop() {
  let depth = 0;
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
  const end = () => {
    depth = 0;
    document.body.classList.remove("dragging");
    updateEnergy();
  };
  window.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (depth++ === 0) {
      document.body.classList.add("dragging");
      window.Space?.setEnergy(ENERGY.drag);
    }
  });
  window.addEventListener("dragover", (e) => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener("dragleave", (e) => { if (hasFiles(e) && --depth <= 0) end(); });
  window.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    end();
    addFiles(e.dataTransfer.files);
  });
}

// ---------- init ----------

async function init() {
  try { Object.assign(limits, await api("/api/config")); } catch { /* defaults */ }
  $("lim-files").textContent = limits.max_files;
  $("question").maxLength = limits.max_question_chars + 50;
  setHint(defaultHint());
  $("limits-note").textContent =
    `Up to ${limits.max_files} PDFs · ${limits.max_file_mb} MB · ${limits.max_pages_per_file} pages each`;
  fetchUsage();
  setInterval(renderReset, 30000);

  $("attach").addEventListener("click", () => $("file-input").click());
  $("file-input").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
  $("prompt").addEventListener("submit", ask);
  $("new-session").addEventListener("click", newSession);
  $("question").addEventListener("input", () => { autosize(); updateComposer(); });
  $("question").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $("prompt").requestSubmit();
    }
  });
  setupDragAndDrop();
  updateComposer();
  await restoreFromBrowser();
  $("question").focus();
}

init();
