"use strict";

const $ = (id) => document.getElementById(id);
const limits = { max_files: 3, max_file_mb: 10, max_pages_per_file: 200, max_question_chars: 500 };
const ENERGY = { idle: 1, drag: 2, thinking: 2.4, indexing: 3 };

const FILE_ICON = '<svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M14 3v5h5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/></svg>';
const X_ICON = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';

const state = {
  files: [],        // [{ file, status: "indexing" | "ready" | "error" }]
  ready: false,     // server has an index for the current files
  indexing: false,
  thinking: false,
  uploadSeq: 0,     // ignore stale upload responses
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

const fmtSize = (b) => (b < 1048576 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1048576).toFixed(1)} MB`);
const isPdf = (f) => /\.pdf$/i.test(f.name) || f.type === "application/pdf";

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
  $("send").disabled = !state.ready || state.thinking || !q.value.trim() || over || out;
  $("new-session").hidden = !state.ready && !document.body.classList.contains("chatting");
}

function autosize() {
  const q = $("question");
  q.style.height = "auto";
  q.style.height = `${Math.min(q.scrollHeight, 160)}px`;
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
    : `${usage.remaining} question${usage.remaining === 1 ? "" : "s"} left today`;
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
  state.files.forEach((item, i) => {
    const li = document.createElement("li");
    li.className = `chip ${item.status}`;
    li.insertAdjacentHTML("afterbegin", FILE_ICON);

    const name = document.createElement("span");
    name.className = "name";
    name.textContent = item.file.name;
    name.title = item.file.name;

    const stateEl = document.createElement("span");
    stateEl.className = "state";
    if (item.status === "indexing") {
      const spin = document.createElement("span");
      spin.className = "spin";
      spin.setAttribute("aria-label", "Indexing");
      stateEl.append(spin);
    } else if (item.status === "error") {
      stateEl.textContent = "failed";
    } else {
      stateEl.textContent = item.pages ? `${item.pages} p.` : fmtSize(item.file.size);
    }

    const rm = document.createElement("button");
    rm.type = "button";
    rm.className = "x";
    rm.setAttribute("aria-label", `Remove ${item.file.name}`);
    rm.insertAdjacentHTML("afterbegin", X_ICON);
    rm.disabled = state.indexing;
    rm.addEventListener("click", () => removeFile(i));

    li.append(name, stateEl, rm);
    list.append(li);
  });
}

function addFiles(fileList) {
  clearNotice();
  const problems = [];
  for (const f of fileList) {
    if (!isPdf(f)) { problems.push(`${f.name} is not a PDF`); continue; }
    if (f.size > limits.max_file_mb * 1048576) { problems.push(`${f.name} is over ${limits.max_file_mb} MB`); continue; }
    if (state.files.some((x) => x.file.name === f.name && x.file.size === f.size)) continue;
    if (state.files.length >= limits.max_files) { problems.push(`max ${limits.max_files} files`); break; }
    state.files.push({ file: f, status: "indexing" });
  }
  if (problems.length) setHint(problems.join(" · "), "error");
  if (state.files.length) indexFiles(Boolean(problems.length));
  else { renderChips(); updateComposer(); }
}

function removeFile(index) {
  clearNotice();
  state.files.splice(index, 1);
  if (state.files.length) {
    indexFiles();
  } else {
    state.uploadSeq++;
    state.ready = false;
    api("/api/session", { method: "DELETE" }).catch(() => {});
    renderChips();
    setHint(defaultHint());
    updateComposer();
  }
}

async function indexFiles(keepHint = false) {
  const seq = ++state.uploadSeq;
  state.files.forEach((f) => { f.status = "indexing"; });
  state.ready = false;
  state.indexing = true;
  renderChips();
  updateComposer();
  updateEnergy();
  if (!keepHint) {
    const n = state.files.length;
    setHint(`Reading ${n} document${n > 1 ? "s" : ""}…`, "work");
  }

  const form = new FormData();
  state.files.forEach(({ file }) => form.append("files", file, file.name));

  try {
    const res = await api("/api/upload", { method: "POST", body: form });
    if (seq !== state.uploadSeq) return;
    state.files.forEach((item, i) => {
      item.status = "ready";
      item.pages = res.files[i] && res.files[i].pages;
    });
    state.ready = true;
    const pages = res.files.reduce((sum, f) => sum + f.pages, 0);
    setHint(`Ready · ${pages} pages · ${res.total_chunks} passages indexed`, "ok");
    $("question").focus();
  } catch (err) {
    if (seq !== state.uploadSeq) return;
    state.files.forEach((f) => { f.status = "error"; });
    setHint(err.message, "error");
  } finally {
    if (seq === state.uploadSeq) {
      state.indexing = false;
      renderChips();
      updateComposer();
      updateEnergy();
    }
  }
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

  document.body.classList.add("chatting");
  const thread = $("thread");
  const qEl = document.createElement("div");
  qEl.className = "q";
  qEl.textContent = question;
  const aEl = document.createElement("div");
  aEl.className = "a thinking";
  aEl.textContent = "Searching your documents…";
  thread.append(qEl, aEl);
  scrollThread();

  q.value = "";
  autosize();
  state.thinking = true;
  updateComposer();
  updateEnergy();

  try {
    const res = await api("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question }),
    });
    aEl.className = "a";
    aEl.textContent = res.answer;
    renderSources(aEl, res.sources);
    renderUsage(res.usage);
  } catch (err) {
    aEl.className = "a error";
    aEl.textContent = err.message;
    fetchUsage(); // failed questions are refunded by the server
    if (err.status === 404) {
      state.ready = false;
      state.files.forEach((f) => { f.status = "error"; });
      renderChips();
      setHint("Session expired. Re-attach your PDFs.", "error");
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
  state.uploadSeq++;
  try { await api("/api/session", { method: "DELETE" }); } catch { /* ignore */ }
  Object.assign(state, { files: [], ready: false, indexing: false, thinking: false });
  $("thread").replaceChildren();
  clearNotice();
  document.body.classList.remove("chatting");
  renderChips();
  setHint(defaultHint());
  updateComposer();
  updateEnergy();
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
  $("question").focus();
}

init();
