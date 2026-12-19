const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
let skipTyping = false;
const elementTypingGen = new WeakMap();
let soundEnabled = localStorage.getItem("ln_key_sound") !== "false";
let pageFlipEnabled = localStorage.getItem("ln_flip_sound") !== "false";
let bookDropEnabled = localStorage.getItem("ln_drop_sound") !== "false";
let audioCtx = null;
let lastBookDropAt = 0;

const ALLOWED_EXTS = [".pdf", ".ppt", ".pptx", ".png", ".jpg", ".jpeg", ".webp", ".txt", ".md"];
const BOX_INTERVAL_DAYS = { 1: 1, 2: 2, 3: 4, 4: 7, 5: 14 };
const KNOWN_ACRONYMS = new Set([
  "CCE", "AI", "ML", "PDF", "PPT", "PPTX", "OCR", "URL", "API", "HTML", "SVG",
  "TTS", "UI", "MCQ", "QA", "DB", "OS", "CS", "IT", "SQL", "CPU", "GPU", "RAM",
  "LLM", "NLP", "CV", "HTTP", "JSON", "CLI",
]);

const STUDY_METHODS = [
  ["Active recall", "Close the guide, write everything you remember, then check.", "Pulling facts out strengthens memory far more than re-reading."],
  ["Spaced repetition", "Review at growing gaps (1, 3, 7, 14 days).", "You re-learn just before you forget."],
  ["Feynman technique", "Explain the topic out loud to an imaginary 5-year-old.", "Where you stumble is what you don't know yet."],
  ["Pomodoro", "25 min focus, 5 min break; after 4 rounds, a 20-min break.", "Keeps attention fresh."],
  ["Interleaving", "Mix topics in one session instead of one topic for hours.", "Trains you to pick the right idea, like in exams."],
  ["Teach-back viva", "Use the Viva tab daily, even 10 minutes.", "Practises speaking answers, not just recognising them."],
  ["Sleep + exercise", "Sleep after studying; short walk before.", "Memory is stored during sleep."],
];

const state = {
  data: { lectures: [], audio: [], progress: {}, exports: { pdf: false, html: false } },
  status: { ok: false, ollama: "checking", default_model: "", models: [], power: { on_battery: false } },
  confirmDeleteLectureId: null,
  browserBattery: null,
  selectedModel: localStorage.getItem("ln_model_v2") || "",
  typingMode: localStorage.getItem("sg_typing_mode") || "intro",
  activeTab: "guide",
  selectedLectureId: null,
  showFactCheck: false,
  showAllCards: false,
  cardFlipped: false,
  vivaSession: null,
  // Upload & Job state
  looseLectureName: `lecture_${new Date().toISOString().slice(0, 10)}`,
  uploadItems: [], // { id, file, relPath, status: "Waiting"|"Uploading"|"Uploaded"|"Failed", progress, error, httpStatus, savedAs }
  uploadPaused: false,
  uploadActive: false,
  autoProcessAfterUpload: localStorage.getItem("ln_auto_process") !== "false",
  procScope: localStorage.getItem("ln_proc_scope_v2") || "exam",
  uploadSkipped: [],
  uploadSummary: null, // { count, lectureId, filesCount, unitsCount }
  uploadErrorBanner: null,
  confirmDeletePath: null,
  activeJob: null,
  jobSource: null,
  // Quiz & Exam state
  quizSession: null,
  impStarredOnly: false,
  mockSession: null,
  mockInterval: null,
  conceptView: "tree",
  pomo: { mode: "Focus", secondsLeft: 25 * 60, running: false, beep: false, interval: null },
};

/* -------------------- DISPLAY HELPERS -------------------- */
function formatLectureTitle(rawName) {
  const spaced = String(rawName || "")
    .replaceAll("_", " ")
    .replace(/([a-zA-Z])(\d)/g, "$1 $2")
    .replace(/(\d)([a-zA-Z])/g, "$1 $2")
    .trim();
  if (!spaced) return "Lecture";
  return spaced
    .split(/\s+/)
    .map((word) => {
      const upper = word.toUpperCase();
      if (KNOWN_ACRONYMS.has(upper)) return upper;
      if (/^\d/.test(word)) return word;
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
}

function formatSrcTag(src, fallback = "") {
  return String(src || fallback || "").trim().replace(/^\[+|\]+$/g, "");
}

function getLectureTitle(lecOrId) {
  if (!lecOrId) return "";
  const id = typeof lecOrId === "string" ? lecOrId : lecOrId.id;
  return formatLectureTitle(id);
}

function formatDuration(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function formatJobStatus(status) {
  const map = { running: "Running", done: "Done", error: "Error", cancelled: "Cancelled", queued: "Queued" };
  return map[String(status || "").toLowerCase()] || "Running";
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const btn = document.getElementById("theme-toggle");
  if (btn) btn.textContent = theme === "dark" ? "Day Paper" : "Night Paper";
}

function initTheme() {
  const saved = localStorage.getItem("sg_theme");
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  applyTheme(saved || (prefersDark ? "dark" : "light"));
}

function updateTypingModeBtn() {
  const map = { intro: "Intro", full: "Full", off: "Off" };
  const btn = document.getElementById("typing-mode-toggle");
  if (btn) btn.textContent = `Typing: ${map[state.typingMode] || "Intro"}`;
}

function renderBatteryWarning() {
  const el = document.getElementById("battery-warning");
  if (!el) return;
  const serverBatt = state.status.power;
  const clientBatt = state.browserBattery;
  const onBattery = Boolean(serverBatt?.on_battery || (clientBatt && !clientBatt.charging));
  if (!onBattery) {
    el.classList.add("hidden");
    el.textContent = "";
    return;
  }
  const pct = serverBatt?.percent ?? (clientBatt ? Math.round(clientBatt.level * 100) : null);
  const pctText = pct !== null ? ` (${pct}%)` : "";
  el.textContent = `Warning: Laptop is on battery power${pctText}. Plug in your charger for faster, uninterrupted model runs.`;
  el.classList.remove("hidden");
}

function getAudioCtx() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    return audioCtx;
  } catch {
    return null;
  }
}

document.addEventListener("pointerdown", () => getAudioCtx(), { passive: true });
document.addEventListener("keydown", () => getAudioCtx(), { passive: true });

function playBeep(freq = 520, duration = 0.14, gainVal = 0.04) {
  try {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";
    osc.frequency.value = freq;
    gain.gain.value = gainVal;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + duration);
  } catch {
    // Ignore autoplay restrictions
  }
}

function playKeyClick() {
  if (!soundEnabled) return;
  playBeep(195 + Math.random() * 55, 0.015, 0.018);
}

function playPageFlip() {
  if (!pageFlipEnabled) return;
  try {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const len = Math.floor(ctx.sampleRate * 0.16);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) {
      const env = Math.sin((i / len) * Math.PI);
      data[i] = (Math.random() * 2 - 1) * env * 0.45;
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const filter = ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(1600, ctx.currentTime);
    filter.frequency.exponentialRampToValueAtTime(620, ctx.currentTime + 0.15);
    filter.Q.value = 1.4;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.11, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.004, ctx.currentTime + 0.16);
    src.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    src.start();
  } catch {
    // Ignore audio restrictions
  }
}

function playBookDrop() {
  if (!bookDropEnabled) return;
  try {
    const ctx = getAudioCtx();
    if (!ctx) return;
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(105, now);
    osc.frequency.exponentialRampToValueAtTime(42, now + 0.13);
    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.002, now + 0.15);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.16);

    const len = Math.floor(ctx.sampleRate * 0.09);
    const buf = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len) * 0.25;
    const noise = ctx.createBufferSource();
    noise.buffer = buf;
    const nGain = ctx.createGain();
    nGain.gain.setValueAtTime(0.05, now);
    noise.connect(nGain);
    nGain.connect(ctx.destination);
    noise.start(now);
  } catch {
    // Ignore audio restrictions
  }
}

function formatMMSS(sec) {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

function renderPomo() {
  const lbl = document.getElementById("pomo-label");
  const tog = document.getElementById("pomo-toggle");
  const beep = document.getElementById("pomo-beep");
  if (lbl) lbl.textContent = `${formatMMSS(state.pomo.secondsLeft)} ${state.pomo.mode}`;
  if (tog) tog.textContent = state.pomo.running ? "Pause" : "Start";
  if (beep) beep.textContent = `Beep: ${state.pomo.beep ? "On" : "Off"}`;
}

function togglePomo() {
  if (state.pomo.running) {
    clearInterval(state.pomo.interval);
    state.pomo.running = false;
  } else {
    state.pomo.running = true;
    state.pomo.interval = setInterval(() => {
      state.pomo.secondsLeft -= 1;
      if (state.pomo.secondsLeft <= 0) {
        if (state.pomo.beep) playBeep(660, 0.25, 0.06);
        if (state.pomo.mode === "Focus") {
          state.pomo.mode = "Break";
          state.pomo.secondsLeft = 5 * 60;
        } else {
          state.pomo.mode = "Focus";
          state.pomo.secondsLeft = 25 * 60;
        }
      }
      renderPomo();
    }, 1000);
  }
  renderPomo();
}

function resetPomo() {
  clearInterval(state.pomo.interval);
  state.pomo.running = false;
  state.pomo.mode = "Focus";
  state.pomo.secondsLeft = 25 * 60;
  renderPomo();
}

document.addEventListener("keydown", (e) => {
  if (e.code === "Space" && e.target === document.body) {
    e.preventDefault();
    skipTyping = true;
  }
});
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => e.preventDefault());
document.addEventListener("click", (e) => {
  if (e.target.id === "skip-btn") skipTyping = true;
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function typeInto(el, text, { speed = 18, introLimit = 420 } = {}) {
  if (!el) return;
  const myGen = (elementTypingGen.get(el) || 0) + 1;
  elementTypingGen.set(el, myGen);
  el.textContent = "";
  const cursor = document.createElement("span");
  cursor.className = "cursor";
  el.appendChild(cursor);
  skipTyping = false;

  if (reduceMotion || state.typingMode === "off") {
    el.textContent = text;
    return;
  }

  const node = document.createTextNode("");
  el.insertBefore(node, cursor);

  const effectiveLimit = state.typingMode === "full" ? text.length : introLimit;
  const head = text.slice(0, effectiveLimit);
  const tail = text.slice(effectiveLimit);

  for (const ch of head) {
    if (elementTypingGen.get(el) !== myGen || !el.isConnected) return;
    if (skipTyping) {
      node.textContent = text;
      cursor.remove();
      return;
    }
    node.textContent += ch;
    if (ch.trim()) playKeyClick();
    let d = speed + Math.random() * 14;
    if (".!?".includes(ch)) d += 210;
    else if (",;:".includes(ch)) d += 90;
    else if (ch === "\n") d += 140;
    await wait(d);
  }
  if (tail) node.textContent += tail;
  cursor.remove();
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatInlineMarkdown(text) {
  let safe = escapeHtml(text);
  safe = safe.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  safe = safe.replace(/(^|[\s(])\*([^*\n]+?)\*(?=[\s.,;:!?)]|$)/g, "$1<em>$2</em>");
  safe = safe.replace(/`([^`]+)`/g, "<code>$1</code>");
  safe = safe.replace(/(\[[^\]]+\])/g, '<span class="src-tag">$1</span>');
  return safe;
}

function renderSimpleMarkdown(md) {
  const lines = md.split("\n");
  const out = [];
  let inList = false;
  const closeList = () => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };
  for (const raw of lines) {
    const trimmed = raw.trimEnd().trim();
    if (trimmed.startsWith("### ")) {
      closeList();
      out.push(`<h3>${formatInlineMarkdown(trimmed.slice(4))}</h3>`);
    } else if (trimmed.startsWith("## ")) {
      closeList();
      out.push(`<h2>${formatInlineMarkdown(trimmed.slice(3))}</h2>`);
    } else if (trimmed.startsWith("# ")) {
      closeList();
      out.push(`<h1>${formatInlineMarkdown(trimmed.slice(2))}</h1>`);
    } else if (/^[-*]\s+/.test(trimmed)) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${formatInlineMarkdown(trimmed.replace(/^[-*]\s+/, ""))}</li>`);
    } else if (/^\d+\.\s+/.test(trimmed)) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${formatInlineMarkdown(trimmed)}</li>`);
    } else if (trimmed === "") {
      closeList();
    } else {
      closeList();
      out.push(`<p>${formatInlineMarkdown(trimmed)}</p>`);
    }
  }
  closeList();
  return out.join("");
}

function getLectures() {
  return state.data.lectures || [];
}

function getActiveLecture() {
  const lecs = getLectures();
  if (!lecs.length) return null;
  return lecs.find((l) => l.id === state.selectedLectureId) || lecs[0];
}

function activeModel() {
  return state.selectedModel || state.status.default_model || "";
}

function errorBlockHtml(message, retryId = "retry-btn") {
  return `<div class="error-line">${escapeHtml(message)} <button id="${retryId}" class="plain" type="button">Retry</button></div>`;
}

function closeMobileSidebar() {
  const sb = document.getElementById("sidebar");
  const toggle = document.getElementById("menu-toggle");
  if (sb) sb.classList.remove("open");
  if (toggle) toggle.setAttribute("aria-expanded", "false");
}

function renderSidebarLectures() {
  const list = document.getElementById("lecture-list");
  if (!list) return;
  const lecs = getLectures();
  if (!lecs.length) {
    list.innerHTML = `<li class="muted">(None yet)</li>`;
    return;
  }
  const active = getActiveLecture();
  list.innerHTML = lecs
    .map((l) => {
      const isCurrent = active && l.id === active.id;
      return `<li><button type="button" data-lecture="${escapeHtml(l.id)}" aria-current="${isCurrent}">${escapeHtml(getLectureTitle(l))}</button></li>`;
    })
    .join("");

  list.querySelectorAll("button[data-lecture]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.selectedLectureId = btn.dataset.lecture;
      state.cardFlipped = false;
      state.vivaSession = null;
      state.confirmDeletePath = null;
      if (state.activeTab === "upload") state.activeTab = "guide";
      playPageFlip();
      closeMobileSidebar();
      renderSidebarLectures();
      renderCurrentTab();
    });
  });
}

/* -------------------- PROGRESS / WEAK SPOTS SYNC -------------------- */
function loadLocalProgress() {
  try {
    return JSON.parse(localStorage.getItem("sg_progress") || "{}");
  } catch {
    return {};
  }
}

async function recordProgress(lectureId, kind, ok) {
  const prog = loadLocalProgress();
  if (!prog[lectureId]) prog[lectureId] = { quiz_right: 0, quiz_wrong: 0, card_right: 0, card_wrong: 0, viva_scores: [] };
  if (kind === "quiz") {
    if (ok) prog[lectureId].quiz_right += 1;
    else prog[lectureId].quiz_wrong += 1;
  } else if (kind === "card") {
    if (ok) prog[lectureId].card_right += 1;
    else prog[lectureId].card_wrong += 1;
  } else if (kind === "viva") {
    prog[lectureId].viva_scores.push(Number(ok) || 0);
  }
  localStorage.setItem("sg_progress", JSON.stringify(prog));
  try {
    await fetch("/progress", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(prog),
    });
  } catch {
    // Offline fallback stays in localStorage
  }
}

function getOnlyForScope(scopeVal) {
  if (scopeVal === "lesson") return ["lessons"];
  if (scopeVal === "exam") return ["quiz", "viva", "important_questions"];
  if (scopeVal === "standard") return ["lessons", "checklists", "cards", "quiz"];
  return null;
}

function recordProgressFallback(lectureId) {
  return lectureId;
}

async function deleteLectureById(lecId) {
  if (!lecId) return;
  const res = await fetch(`/api/lecture/${encodeURIComponent(lecId)}`, { method: "DELETE" });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new Error(data.detail || `HTTP ${res.status}`);
  }
  if (state.selectedLectureId === lecId) state.selectedLectureId = null;
  state.confirmDeleteLectureId = null;
  await loadData();
  renderCurrentTab();
}

function lectureDeleteControlHtml(lec) {
  if (!lec) return "";
  if (state.confirmDeleteLectureId === lec.id) {
    return `<span>Delete ${escapeHtml(getLectureTitle(lec))}? <button id="confirm-del-lec-btn" class="plain" type="button">Confirm Delete</button> <button id="cancel-del-lec-btn" class="plain" type="button">Cancel</button></span>`;
  }
  return `<button id="ask-del-lec-btn" class="plain" type="button">Delete Lecture</button>`;
}

function bindLectureDeleteControl(lec, rerender) {
  const ask = document.getElementById("ask-del-lec-btn");
  if (ask && lec) {
    ask.addEventListener("click", () => {
      state.confirmDeleteLectureId = lec.id;
      rerender();
    });
  }
  const cancel = document.getElementById("cancel-del-lec-btn");
  if (cancel) {
    cancel.addEventListener("click", () => {
      state.confirmDeleteLectureId = null;
      rerender();
    });
  }
  const confirm = document.getElementById("confirm-del-lec-btn");
  if (confirm && lec) {
    confirm.addEventListener("click", async () => {
      confirm.disabled = true;
      try {
        await deleteLectureById(lec.id);
      } catch (err) {
        state.uploadErrorBanner = `Delete failed: ${err.message}`;
        rerender();
      }
    });
  }
}
/* -------------------- BACKGROUND PROCESSING JOBS -------------------- */
async function startProcessingJob({ lectures = [], all = false, only = null, fast_auto = false } = {}) {
  const body = { lectures, all, model: activeModel() || null, only, fast_auto };
  try {
    const res = await fetch("/process", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${data.detail || "Failed to start job."}`);
    state.activeJob = {
      id: data.job_id,
      status: "running",
      percent: 0,
      step_name: data.queued ? "Queued next" : "Queued",
      chunk_label: data.queued ? `Queued ${lectures.join(", ")} behind active job...` : "Starting...",
      elapsed_s: 0,
      eta_s: null,
      log: [data.queued ? `Queued ${lectures.join(", ")} for background worker.` : "Job queued."],
      lectures: data.lectures,
      errors: {},
    };
    watchJob(data.job_id);
    renderCurrentTab();
  } catch (err) {
    state.activeJob = {
      id: null,
      status: "error",
      percent: 0,
      step_name: "Error",
      chunk_label: err.message,
      elapsed_s: 0,
      eta_s: null,
      log: [`Error: ${err.message}`],
      lectures,
      errors: {},
    };
    renderCurrentTab();
  }
}

let jobDismissTimer = null;
let jobDismissScheduledId = null;
let uploadClearTimer = null;

function dismissActiveJob() {
  if (jobDismissTimer) {
    clearTimeout(jobDismissTimer);
    jobDismissTimer = null;
  }
  jobDismissScheduledId = null;
  state.activeJob = null;
  updateJobUI();
}

function scheduleJobAutoDismiss(jobId) {
  if (!jobId || jobDismissScheduledId === jobId) return;
  jobDismissScheduledId = jobId;
  if (jobDismissTimer) clearTimeout(jobDismissTimer);
  jobDismissTimer = setTimeout(() => {
    jobDismissTimer = null;
    if (state.activeJob && state.activeJob.id === jobId && (state.activeJob.status === "done" || state.activeJob.status === "cancelled")) {
      state.activeJob = null;
      updateJobUI();
    }
  }, 3500);
}

function watchJob(jobId) {
  if (state.jobSource) {
    state.jobSource.close();
    state.jobSource = null;
  }

  let lastChunk = "";
  let lastTok = 0;
  const handleUpdate = async (job) => {
    if (state.activeJob && state.activeJob.id === job.id && state.activeJob.status === "cancelled" && job.status === "running") {
      return;
    }
    state.activeJob = job;
    updateJobUI();
    if (job.status === "running" && ((job.tokens_generated || 0) > lastTok || (job.chunk_label && job.chunk_label !== lastChunk))) {
      lastTok = job.tokens_generated || lastTok;
      playKeyClick();
    }
    if (job.status === "running" && job.chunk_label && job.chunk_label !== lastChunk) {
      lastChunk = job.chunk_label;
      try {
        const res = await fetch("/api/data");
        if (res.ok) {
          state.data = await res.json();
          renderSidebarLectures();
        }
      } catch {
        // Ignore transient refresh failure
      }
    }
    if (job.status === "done" || job.status === "error" || job.status === "cancelled") {
      if (state.jobSource) {
        state.jobSource.close();
        state.jobSource = null;
      }
      await loadData();
      if (job.status === "done" || job.status === "cancelled") {
        scheduleJobAutoDismiss(job.id);
      }
      renderCurrentTab();
      setTimeout(checkForBackgroundJobs, 3000);
    }
  };

  if (window.EventSource) {
    const es = new EventSource(`/job/${jobId}/stream`);
    state.jobSource = es;
    es.onmessage = (ev) => handleUpdate(JSON.parse(ev.data));
    es.onerror = () => {
      es.close();
      state.jobSource = null;
      pollJobFallback(jobId, handleUpdate);
    };
  } else {
    pollJobFallback(jobId, handleUpdate);
  }
}

async function pollJobFallback(jobId, onUpdate) {
  while (state.activeJob && state.activeJob.id === jobId && state.activeJob.status === "running") {
    await wait(1200);
    try {
      const res = await fetch(`/job/${jobId}`);
      if (!res.ok) break;
      const job = await res.json();
      await onUpdate(job);
      if (job.status !== "running") break;
    } catch {
      break;
    }
  }
}

function updateJobUI() {
  const box = document.getElementById("job-status-box");
  if (!box) return;
  if (!state.activeJob) {
    box.innerHTML = "";
    return;
  }
  const j = state.activeJob;
  const pct = j.percent ?? 0;
  const statusLabel = formatJobStatus(j.status);
  const cancelBtn = j.status === "running" && j.id
    ? `<button id="cancel-job-btn" class="plain" type="button">Cancel</button>`
    : `<button id="dismiss-job-btn" class="plain" type="button">Dismiss</button>`;
  const elapsedTxt = `Elapsed: ${formatDuration(j.elapsed_s || 0)}`;
  const tokTxt = j.tokens_generated && j.status === "running" ? ` · ${j.tokens_generated} tok (${j.live_tps || 0} tok/s)` : "";
  const etaTxt = j.eta_s != null && j.status === "running" ? ` · About ${formatDuration(j.eta_s)} left` : "";
  const stepTxt = j.chunk_label || j.step_name || "";
  const errSummary = Object.keys(j.errors || {}).length
    ? `<div class="error-line">Errors: ${Object.entries(j.errors).map(([k, v]) => `${escapeHtml(formatLectureTitle(k))}: ${escapeHtml(v)}`).join(" | ")}</div>`
    : "";

  box.innerHTML = `
    <div class="sub-block">
      <div class="actions-row" style="margin-top:0; align-items:baseline;">
        <span><strong>Job ${escapeHtml(j.id || "")}: ${escapeHtml(statusLabel)} (${pct}%)</strong></span>
        ${cancelBtn}
      </div>
      <div class="muted">${escapeHtml(stepTxt)} · ${escapeHtml(elapsedTxt)}${escapeHtml(tokTxt)}${escapeHtml(etaTxt)}</div>
      <div class="progress-track"><div class="progress-fill" style="width:${pct}%"></div></div>
      ${errSummary}
      <div class="log-box">${escapeHtml((j.log || []).join("\n"))}</div>
    </div>
  `;
  const cbtn = document.getElementById("cancel-job-btn");
  if (cbtn) {
    cbtn.addEventListener("click", async () => {
      cbtn.disabled = true;
      cbtn.textContent = "Cancelling...";
      if (state.jobSource) {
        state.jobSource.close();
        state.jobSource = null;
      }
      if (state.activeJob) {
        state.activeJob.status = "cancelled";
        state.activeJob.step_name = "Cancelled";
        state.activeJob.chunk_label = "Cancelled by user";
        state.activeJob.eta_s = 0;
        state.activeJob.log = [...(state.activeJob.log || []), "Cancelling job..."];
      }
      if (j.id) {
        try {
          await fetch(`/job/${j.id}/cancel`, { method: "POST" });
        } catch {
          // Ignore transient disconnect
        }
      }
      renderCurrentTab();
    });
  }
  const dbtn = document.getElementById("dismiss-job-btn");
  if (dbtn) {
    dbtn.addEventListener("click", () => dismissActiveJob());
  }
  const logEl = box.querySelector(".log-box");
  if (logEl) logEl.scrollTop = logEl.scrollHeight;
}

/* -------------------- UPLOADED FILES LIST WITH DELETE -------------------- */
function uploadedFilesBlockHtml(lec) {
  if (!lec || !lec.raw_files || !lec.raw_files.length) return "";
  const rows = lec.raw_files
    .map((f) => {
      const confirming = state.confirmDeletePath === f;
      const controls = confirming
        ? `<span>Delete ${escapeHtml(f)}? <button class="plain confirm-del-file" data-path="${escapeHtml(f)}" type="button">Confirm</button> <button class="plain cancel-del-file" type="button">Cancel</button></span>`
        : `<button class="plain ask-del-file" data-path="${escapeHtml(f)}" type="button">Delete</button>`;
      return `<div class="file-row"><span>${escapeHtml(f)}</span>${controls}</div>`;
    })
    .join("");

  return `
    <div class="sub-block">
      <div class="side-label">Uploaded Files (${lec.raw_files.length} files, ${lec.units.length} pages/units)</div>
      ${rows}
    </div>
  `;
}

function bindUploadedFilesActions(lec, rerender) {
  document.querySelectorAll(".ask-del-file").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.confirmDeletePath = btn.dataset.path;
      rerender();
    });
  });
  document.querySelectorAll(".cancel-del-file").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.confirmDeletePath = null;
      rerender();
    });
  });
  document.querySelectorAll(".confirm-del-file").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const targetPath = btn.dataset.path;
      state.confirmDeletePath = null;
      try {
        const res = await fetch(`/api/lecture/${encodeURIComponent(lec.id)}/file?path=${encodeURIComponent(targetPath)}`, {
          method: "DELETE",
        });
        const data = await res.json();
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${data.detail || "Delete failed."}`);
        await loadData();
        rerender();
      } catch (err) {
        state.uploadErrorBanner = err.message;
        rerender();
      }
    });
  });
}

/* -------------------- TAB: GUIDE -------------------- */
function renderGuide(panel) {
  const lec = getActiveLecture();
  if (!lec) {
    panel.innerHTML = `
      <div class="page-block">
        <div id="empty-typed" class="typed"></div>
        <div class="actions-row">
          <button id="go-upload-btn" class="plain" type="button">Go to Upload</button>
        </div>
      </div>
    `;
    typeInto(document.getElementById("empty-typed"), "No lectures yet.\nDrop a folder here.", { introLimit: 120 });
    document.getElementById("go-upload-btn").addEventListener("click", () => switchTab("upload", true));
    return;
  }

  const exportsRow = [];
  if (state.data.exports?.html) exportsRow.push(`<a href="/build/guide.html" target="_blank">guide.html</a>`);
  if (state.data.exports?.pdf) exportsRow.push(`<a href="/build/guide.pdf" target="_blank">guide.pdf</a>`);

  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>${escapeHtml(getLectureTitle(lec))}</strong></span>
      <span class="muted">${lec.raw_files.length} file(s), ${lec.units.length} page(s), ${lec.stats.lesson_words} words</span>
      <button id="toggle-check-btn" class="plain" type="button">${state.showFactCheck ? "View Lesson" : "Fact-Check"}</button>
      <button id="regen-lesson-btn" class="plain" type="button">Regenerate</button>
      <button id="guide-listen-btn" class="plain" type="button">Read Aloud</button>
      ${lectureDeleteControlHtml(lec)}
      ${exportsRow.join(" ")}
    </div>
    <div id="job-status-box"></div>
    <div class="page-block">
      <div id="guide-intro" class="typed"></div>
      <div id="guide-body" class="lesson-md"></div>
      ${uploadedFilesBlockHtml(lec)}
    </div>
  `;
  updateJobUI();
  bindLectureDeleteControl(lec, () => renderGuide(panel));
  bindUploadedFilesActions(lec, () => renderGuide(panel));

  document.getElementById("guide-listen-btn").addEventListener("click", () => switchTab("listen", true));

  document.getElementById("toggle-check-btn").addEventListener("click", () => {
    state.showFactCheck = !state.showFactCheck;
    renderGuide(panel);
  });
  document.getElementById("regen-lesson-btn").addEventListener("click", () => {
    startProcessingJob({ lectures: [lec.id], only: ["lessons"], fast_auto: true });
  });

  if (state.showFactCheck) {
    const chk = lec.check_report || "No fact-check report found yet.";
    typeInto(document.getElementById("guide-intro"), `Fact-Check: ${getLectureTitle(lec)}\n\n${chk}`, { introLimit: 500 });
    return;
  }

  const lesson = lec.lesson;
  if (!lesson) {
    typeInto(
      document.getElementById("guide-intro"),
      `Files ready in ${getLectureTitle(lec)} (${lec.raw_files.length} file(s), ${lec.units.length} page(s)/unit(s)).\nClick Regenerate above to generate the study guide.`
    );
    return;
  }

  if (state.typingMode === "full") {
    typeInto(document.getElementById("guide-intro"), lesson, { introLimit: lesson.length });
    return;
  }

  const firstSplit = lesson.search(/\n#{1,3}\s+2\./);
  const introSlice = firstSplit > 0 ? lesson.slice(0, firstSplit).trim() : lesson.slice(0, 420);
  const restSlice = firstSplit > 0 ? lesson.slice(firstSplit).trim() : lesson.slice(420);
  const plainIntro = introSlice.replace(/^#{1,3}\s+/gm, "").replace(/\*\*/g, "").replace(/^\*\s+/gm, "- ");
  const introEl = document.getElementById("guide-intro");
  if (restSlice) document.getElementById("guide-body").innerHTML = renderSimpleMarkdown(restSlice);
  typeInto(introEl, plainIntro, { introLimit: plainIntro.length }).then(() => {
    if (introEl && introEl.isConnected) {
      introEl.classList.remove("typed");
      introEl.classList.add("lesson-md");
      introEl.innerHTML = renderSimpleMarkdown(introSlice);
    }
  });
}

/* -------------------- TAB: UPLOAD (Auto-start + Pause + Retry + File Delete) -------------------- */
function isAllowedFile(name) {
  const lower = name.toLowerCase();
  const base = lower.split("/").pop() || "";
  if (base.startsWith(".")) return { ok: false, reason: "Hidden file." };
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot) : "";
  if (!ALLOWED_EXTS.includes(ext)) return { ok: false, reason: `Unsupported file type (${ext || "none"}).` };
  return { ok: true };
}

async function readAllDirectoryEntries(dirReader) {
  const all = [];
  while (true) {
    const batch = await new Promise((resolve, reject) => dirReader.readEntries(resolve, reject));
    if (!batch || batch.length === 0) break;
    all.push(...batch);
  }
  return all;
}

async function traverseEntry(entry, prefix = "") {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    return [{ file, relPath: prefix ? `${prefix}/${entry.name}` : entry.name }];
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    const entries = await readAllDirectoryEntries(reader);
    const out = [];
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    for (const child of entries) out.push(...(await traverseEntry(child, nextPrefix)));
    return out;
  }
  return [];
}

async function uploadSingleFile(item, looseLectureName) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/upload");
    const fd = new FormData();
    fd.append("lecture", looseLectureName);
    fd.append("auto_process", state.autoProcessAfterUpload ? "true" : "false");
    fd.append("files", item.file, item.file.name);
    fd.append("rel_paths", item.relPath);

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        item.progress = Math.round((ev.loaded / ev.total) * 100);
        if (state.activeTab === "upload") updateUploadRowsOnly();
      }
    };

    xhr.onload = () => {
      let body = null;
      try {
        body = JSON.parse(xhr.responseText);
      } catch {
        body = { detail: xhr.responseText || "Invalid server response." };
      }
      if (xhr.status >= 200 && xhr.status < 300 && body.saved?.length) {
        item.status = "Uploaded";
        item.progress = 100;
        item.error = null;
        item.httpStatus = xhr.status;
        item.savedAs = body.saved[0].saved_as;
        item.lectureId = body.saved[0].lecture;
        item.lectureStats = body.lecture_stats?.[0] || null;
        resolve(body);
      } else {
        const reason = body.skipped?.[0]?.reason || body.detail || "Upload failed.";
        item.status = "Failed";
        item.httpStatus = xhr.status;
        item.error = `HTTP ${xhr.status}: ${reason}`;
        state.uploadErrorBanner = item.error;
        resolve(null);
      }
    };

    xhr.onerror = () => {
      item.status = "Failed";
      item.httpStatus = 0;
      item.error = "Network error while uploading file.";
      state.uploadErrorBanner = item.error;
      resolve(null);
    };

    item.status = "Uploading";
    item.progress = 0;
    if (state.activeTab === "upload") updateUploadRowsOnly();
    xhr.send(fd);
  });
}

async function runUploadLoop() {
  if (state.uploadActive) return;
  state.uploadActive = true;
  const looseInput = document.getElementById("loose-lecture-name");
  if (looseInput && looseInput.value.trim()) state.looseLectureName = looseInput.value.trim();
  const rawTyped = (state.looseLectureName || "").trim();
  const isDefaultDateName = !rawTyped || /^lecture_\d{4}-\d{2}-\d{2}$/.test(rawTyped);

  let uploadedInRun = 0;
  let lastLectureId = null;
  let lastStats = null;
  const touchedLectures = new Set();

  while (true) {
    if (state.uploadPaused) break;
    const next = state.uploadItems.find((x) => x.status === "Waiting");
    if (!next) break;
    const targetLec = !next.relPath.includes("/") && isDefaultDateName
      ? next.relPath.replace(/\.[^.]+$/, "") || rawTyped || `lecture_${new Date().toISOString().slice(0, 10)}`
      : (rawTyped || `lecture_${new Date().toISOString().slice(0, 10)}`);
    const res = await uploadSingleFile(next, targetLec);
    if (res && next.status === "Uploaded") {
      uploadedInRun += 1;
      lastLectureId = next.lectureId;
      if (lastLectureId) touchedLectures.add(lastLectureId);
      lastStats = next.lectureStats;
    }
    if (state.activeTab === "upload") updateUploadRowsOnly();
  }

  state.uploadActive = false;

  if (uploadedInRun > 0 && lastLectureId) {
    await loadData();
    state.selectedLectureId = lastLectureId;
    const lecObj = getLectures().find((l) => l.id === lastLectureId);
    state.uploadSummary = {
      count: uploadedInRun,
      lectureId: lastLectureId,
      filesCount: lastStats?.files_count ?? lecObj?.raw_files?.length ?? uploadedInRun,
      unitsCount: lastStats?.units_count ?? lecObj?.units?.length ?? 0,
    };
    renderSidebarLectures();
    if (state.autoProcessAfterUpload && !state.uploadPaused) {
      const targetList = touchedLectures.size ? Array.from(touchedLectures) : [lastLectureId];
      startProcessingJob({
        lectures: targetList,
        only: getOnlyForScope(state.procScope),
        fast_auto: state.procScope === "exam",
      });
    }
    const allUploaded = state.uploadItems.length > 0 && state.uploadItems.every((x) => x.status === "Uploaded");
    if (allUploaded) {
      if (uploadClearTimer) clearTimeout(uploadClearTimer);
      uploadClearTimer = setTimeout(() => {
        uploadClearTimer = null;
        if (!state.uploadActive && state.uploadItems.every((x) => x.status === "Uploaded")) {
          state.uploadItems = [];
          if (state.activeTab === "upload") updateUploadRowsOnly();
          const qHdr = document.querySelector("#upload-queue-rows")?.previousElementSibling?.querySelector(".side-label");
          if (qHdr) qHdr.textContent = "Upload Queue (0)";
        }
      }, 3500);
    }
  }

  if (state.activeTab === "upload") {
    renderUpload(document.getElementById("panel"));
  }
}

function queueAndStartUpload(itemsWithPaths) {
  const looseInput = document.getElementById("loose-lecture-name");
  if (looseInput && looseInput.value.trim()) state.looseLectureName = looseInput.value.trim();
  state.uploadErrorBanner = null;
  state.uploadSummary = null;
  for (const { file, relPath } of itemsWithPaths) {
    const clean = relPath.replace(/^\/+/, "");
    const check = isAllowedFile(clean);
    if (!check.ok) {
      state.uploadSkipped.push({ path: clean, reason: check.reason });
    } else {
      state.uploadItems.push({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        file,
        relPath: clean,
        status: "Waiting",
        progress: 0,
        error: null,
        httpStatus: null,
        savedAs: null,
      });
    }
  }
  state.uploadPaused = false;
  if (state.activeTab === "upload") renderUpload(document.getElementById("panel"));
  runUploadLoop();
}

function updateUploadRowsOnly() {
  const listEl = document.getElementById("upload-queue-rows");
  if (!listEl) return;
  listEl.innerHTML = renderUploadRowsHtml();
  bindUploadRowButtons();
  const retryConn = document.getElementById("retry-connect-btn");
  if (retryConn) {
    retryConn.addEventListener("click", async () => {
      await loadData();
      renderCurrentTab();
    });
  }
}

function renderUploadRowsHtml() {
  if (!state.uploadItems.length) return `<p class="muted">No files in the current upload list.</p>`;
  return state.uploadItems
    .map((item) => {
      let statusText = item.status;
      if (item.status === "Uploading") statusText = `Uploading (${item.progress}%)`;
      else if (item.status === "Failed") statusText = `Failed (${item.error || "Unknown error"})`;

      const retryBtn =
        item.status === "Failed"
          ? `<button class="plain retry-file-btn" data-id="${escapeHtml(item.id)}" type="button">Retry</button>`
          : "";
      const rmBtn =
        item.status === "Waiting" || item.status === "Failed"
          ? `<button class="plain rm-upload-btn" data-id="${escapeHtml(item.id)}" type="button">Remove</button>`
          : "";

      return `
        <div class="file-row">
          <span>${escapeHtml(item.relPath)} <span class="muted">(${Math.max(1, Math.round(item.file.size / 1024))} KB)</span></span>
          <span>
            <span class="${item.status === "Failed" ? "src-tag" : "muted"}">${escapeHtml(statusText)}</span>
            ${retryBtn} ${rmBtn}
          </span>
        </div>`;
    })
    .join("");
}

function bindUploadRowButtons() {
  document.querySelectorAll(".retry-file-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = state.uploadItems.find((x) => x.id === btn.dataset.id);
      if (item) {
        item.status = "Waiting";
        item.error = null;
        state.uploadErrorBanner = null;
        state.uploadPaused = false;
        updateUploadRowsOnly();
        runUploadLoop();
      }
    });
  });
  document.querySelectorAll(".rm-upload-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.uploadItems = state.uploadItems.filter((x) => x.id !== btn.dataset.id);
      updateUploadRowsOnly();
    });
  });
}

function renderUpload(panel) {
  const defaultLec = state.looseLectureName || `lecture_${new Date().toISOString().slice(0, 10)}`;
  const activeLec = getActiveLecture();
  const targetLecId = state.uploadSummary?.lectureId || activeLec?.id || "";
  const targetTitle = targetLecId ? formatLectureTitle(targetLecId) : "";
  const isJobRunning = state.activeJob?.status === "running";

  const summaryHtml = state.uploadSummary
    ? `<div class="sub-block">
         <div><strong>Uploaded ${state.uploadSummary.count} ${state.uploadSummary.count === 1 ? "file" : "files"} to ${escapeHtml(formatLectureTitle(state.uploadSummary.lectureId))}.</strong></div>
         <div class="muted">${escapeHtml(formatLectureTitle(state.uploadSummary.lectureId))} now has ${state.uploadSummary.filesCount} file(s) and ${state.uploadSummary.unitsCount} page(s)/unit(s).</div>
       </div>`
    : "";

  const errHtml = state.uploadErrorBanner ? `<div class="error-line">${escapeHtml(state.uploadErrorBanner)}</div>` : "";

  const skippedHtml = state.uploadSkipped.length
    ? `<div class="sub-block"><div class="side-label">Skipped Files (${state.uploadSkipped.length})</div>${state.uploadSkipped
        .map((s) => `<div class="muted">${escapeHtml(s.path)} — ${escapeHtml(s.reason)}</div>`)
        .join("")}</div>`
    : "";

  const staticBanner =
    state.status?.ollama === "server_offline"
      ? `<div class="battery-warn" style="margin-top:0;">Local Server Stopped: Saved notes remain viewable offline. Start LearnNest via <code>Start_LearnNest.command</code> or <code>uvicorn server:app --host 127.0.0.1 --port 8000</code> and click <button id="retry-connect-btn" class="plain" type="button">Reconnect</button>.</div>`
      : "";

  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>Upload Files or Folders</strong></span>
      <span class="muted">Allowed: ${ALLOWED_EXTS.join(" ")}</span>
    </div>
    <div class="page-block">
      ${staticBanner}
      <div id="upload-intro" class="typed"></div>

      <div class="guide-steps">
        <div class="guide-step-card"><strong>Step 1: Place Book / PDF</strong><div class="muted">Drop your PDF or lecture folder onto the desk below.</div></div>
        <div class="guide-step-card"><strong>Step 2: Fast AI Build</strong><div class="muted">Fast Qwen creates Quiz, Viva, and Questions right away.</div></div>
        <div class="guide-step-card"><strong>Step 3: Start Studying</strong><div class="muted">Pick Quiz, Flashcards, or Study Guide from the left menu.</div></div>
      </div>

      <div id="dropzone" class="dropzone ${Date.now() - lastBookDropAt < 2500 ? "book-dropped" : ""}" tabindex="0" role="button" aria-label="Drop lecture files or folders here">
        <strong>${Date.now() - lastBookDropAt < 2500 ? "Book placed on desk — preparing pages..." : "Drop a PDF book or lecture folder here."}</strong><br />
        <span class="muted">Uploads and AI study pack generation start automatically.</span>
      </div>

      <div class="actions-row" style="align-items:center;">
        <label>Loose-file lecture: <input type="text" id="loose-lecture-name" value="${escapeHtml(defaultLec)}" /></label>
        <button id="choose-files-btn" class="plain" type="button">Choose Files</button>
        <button id="choose-folder-btn" class="plain" type="button">Choose Folder</button>
        <input id="input-files" type="file" multiple accept="${ALLOWED_EXTS.join(",")}" class="hidden" />
        <input id="input-folder" type="file" webkitdirectory multiple class="hidden" />
      </div>

      <div style="margin-top:10px;">
        <label style="cursor:pointer;">
          <input id="auto-proc-cb" type="checkbox" ${state.autoProcessAfterUpload ? "checked" : ""} />
          Process automatically after upload (Fast Exam Pack: first 2 chunks immediately, rest in background).
        </label>
        <div class="muted" style="margin-top:4px;">
          Folder Watcher (raw/): <strong>${state.status?.auto_worker?.enabled !== false ? "Active" : "Paused"}</strong>
          <button id="toggle-watcher-btn" class="plain" type="button">${state.status?.auto_worker?.enabled !== false ? "Pause Watcher" : "Resume Watcher"}</button>
        </div>
      </div>

      ${errHtml}
      ${summaryHtml}

      <div class="sub-block">
        <div class="actions-row" style="margin-top:0; justify-content:space-between;">
          <span class="side-label" style="border:none;">Upload Queue (${state.uploadItems.length})</span>
          <span>
            <button id="pause-upload-btn" class="plain" type="button">${state.uploadPaused ? "Resume" : "Pause"}</button>
            <button id="clear-queue-btn" class="plain" type="button">Clear</button>
          </span>
        </div>
        <div id="upload-queue-rows">${renderUploadRowsHtml()}</div>
      </div>

      ${skippedHtml}

      <div class="sub-block">
        <div class="actions-row" style="margin-top:0; align-items:center;">
          <label>Scope:
            <select id="proc-scope">
              <option value="exam" ${state.procScope === "exam" ? "selected" : ""}>Exam Pack (Quiz, Viva, Important Questions) — Fast Auto</option>
              <option value="full" ${state.procScope === "full" ? "selected" : ""}>Full Pack (All 8 Features)</option>
              <option value="standard" ${state.procScope === "standard" ? "selected" : ""}>Standard (Lesson, Checklist, Cards, Quiz)</option>
              <option value="lesson" ${state.procScope === "lesson" ? "selected" : ""}>Lesson Only (Fastest)</option>
            </select>
          </label>
          ${targetLecId ? `<button id="proc-one-btn" class="plain" type="button" ${isJobRunning ? "disabled" : ""}>Process This Lecture: ${escapeHtml(targetTitle)}</button>` : ""}
          <button id="proc-all-btn" class="plain" type="button" ${isJobRunning ? "disabled" : ""}>Process All</button>
          ${activeLec ? lectureDeleteControlHtml(activeLec) : ""}
        </div>
        <div id="job-status-box"></div>
      </div>

      ${activeLec ? uploadedFilesBlockHtml(activeLec) : ""}
    </div>
  `;

  typeInto(document.getElementById("upload-intro"), "Drop a lecture folder or select PDFs, slides, and images to upload immediately.", {
    introLimit: 140,
  });
  updateJobUI();
  bindUploadRowButtons();
  const retryConn = document.getElementById("retry-connect-btn");
  if (retryConn) {
    retryConn.addEventListener("click", async () => {
      await loadData();
      renderCurrentTab();
    });
  }
  if (activeLec) {
    bindLectureDeleteControl(activeLec, () => renderUpload(panel));
    bindUploadedFilesActions(activeLec, () => renderUpload(panel));
  }

  document.getElementById("loose-lecture-name").addEventListener("input", (e) => {
    state.looseLectureName = e.target.value;
  });

  document.getElementById("auto-proc-cb").addEventListener("change", (e) => {
    state.autoProcessAfterUpload = e.target.checked;
    localStorage.setItem("ln_auto_process", String(state.autoProcessAfterUpload));
  });

  const watcherBtn = document.getElementById("toggle-watcher-btn");
  if (watcherBtn) {
    watcherBtn.addEventListener("click", async () => {
      const next = !(state.status?.auto_worker?.enabled !== false);
      try {
        await fetch("/api/auto-worker", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: next }),
        });
        await loadData();
        renderUpload(panel);
      } catch {
        // Ignore
      }
    });
  }

  document.getElementById("proc-scope").addEventListener("change", (e) => {
    state.procScope = e.target.value || "exam";
    localStorage.setItem("ln_proc_scope_v2", state.procScope);
  });

  const dz = document.getElementById("dropzone");
  const triggerBookDrop = (items) => {
    if (!items || !items.length) return;
    lastBookDropAt = Date.now();
    playBookDrop();
    dz.classList.add("book-dropped");
    queueAndStartUpload(items);
  };
  dz.addEventListener("dragover", (e) => {
    e.preventDefault();
    dz.classList.add("dragover");
  });
  dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
  dz.addEventListener("drop", async (e) => {
    e.preventDefault();
    dz.classList.remove("dragover");
    const items = Array.from(e.dataTransfer.items || []);
    const entries = items.map((it) => it.webkitGetAsEntry && it.webkitGetAsEntry()).filter(Boolean);
    if (entries.length) {
      const collected = [];
      for (const ent of entries) collected.push(...(await traverseEntry(ent)));
      triggerBookDrop(collected);
    } else {
      const files = Array.from(e.dataTransfer.files || []).map((f) => ({
        file: f,
        relPath: f.webkitRelativePath || f.name,
      }));
      triggerBookDrop(files);
    }
  });

  const inFiles = document.getElementById("input-files");
  const inFolder = document.getElementById("input-folder");
  document.getElementById("choose-files-btn").addEventListener("click", () => inFiles.click());
  document.getElementById("choose-folder-btn").addEventListener("click", () => inFolder.click());
  dz.addEventListener("click", () => inFiles.click());

  inFiles.addEventListener("change", () => {
    triggerBookDrop(Array.from(inFiles.files || []).map((f) => ({ file: f, relPath: f.name })));
  });
  inFolder.addEventListener("change", () => {
    triggerBookDrop(Array.from(inFolder.files || []).map((f) => ({ file: f, relPath: f.webkitRelativePath || f.name })));
  });

  document.getElementById("pause-upload-btn").addEventListener("click", () => {
    state.uploadPaused = !state.uploadPaused;
    if (!state.uploadPaused) runUploadLoop();
    renderUpload(panel);
  });

  document.getElementById("clear-queue-btn").addEventListener("click", () => {
    state.uploadItems = [];
    state.uploadSkipped = [];
    state.uploadSummary = null;
    state.uploadErrorBanner = null;
    renderUpload(panel);
  });

  const getScopeOnly = () => getOnlyForScope(document.getElementById("proc-scope")?.value || state.procScope || "exam");

  const procOne = document.getElementById("proc-one-btn");
  if (procOne) {
    procOne.addEventListener("click", () => {
      const sc = document.getElementById("proc-scope")?.value || state.procScope;
      startProcessingJob({ lectures: [targetLecId], only: getScopeOnly(), fast_auto: sc === "exam" });
    });
  }
  document.getElementById("proc-all-btn").addEventListener("click", () => {
    const sc = document.getElementById("proc-scope")?.value || state.procScope;
    startProcessingJob({ all: true, only: getScopeOnly(), fast_auto: sc === "exam" });
  });
}

/* -------------------- TAB: CHECKLIST -------------------- */
function renderChecklist(panel) {
  const lec = getActiveLecture();
  if (!lec) {
    panel.innerHTML = `<div class="page-block"><div class="typed" id="chk-empty"></div></div>`;
    typeInto(document.getElementById("chk-empty"), "No checklists yet. Process a lecture first.");
    return;
  }

  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>${escapeHtml(getLectureTitle(lec))}</strong></span>
      <button id="reset-chk-btn" class="plain" type="button">Reset Checkboxes</button>
      <button id="regen-chk-btn" class="plain" type="button">Regenerate</button>
    </div>
    <div id="job-status-box"></div>
    <div class="page-block">
      <div id="chk-header" class="typed"></div>
      <div id="chk-items" style="margin-top:14px;"></div>
    </div>
  `;
  updateJobUI();
  document.getElementById("regen-chk-btn").addEventListener("click", () => {
    startProcessingJob({ lectures: [lec.id], only: ["checklists"], fast_auto: true });
  });
  typeInto(document.getElementById("chk-header"), `Last-Minute Checklist: ${getLectureTitle(lec)}`, { introLimit: 120 });

  const md = lec.checklist;
  if (!md) {
    document.getElementById("chk-items").innerHTML = `<p class="muted">No checklist yet for ${escapeHtml(getLectureTitle(lec))}.</p>`;
    return;
  }

  const container = document.getElementById("chk-items");
  let boxIdx = 0;
  for (const raw of md.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("## ") || line.startsWith("# ")) {
      const h = document.createElement("div");
      h.className = "section-heading";
      h.textContent = formatLectureTitle(line.replace(/^#+\s*/, ""));
      container.appendChild(h);
    } else if (/^(?:-\s*)?\[[ xX]\]\s+/.test(line)) {
      const idx = boxIdx++;
      const key = `sg_chk_${lec.id}_${idx}`;
      const checked = localStorage.getItem(key) === "1";
      const labelText = line.replace(/^(?:-\s*)?\[[ xX]\]\s+/, "");

      const row = document.createElement("label");
      row.className = `checklist-row${checked ? " checked" : ""}`;
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = checked;
      cb.addEventListener("change", () => {
        localStorage.setItem(key, cb.checked ? "1" : "0");
        row.classList.toggle("checked", cb.checked);
      });
      const span = document.createElement("span");
      span.innerHTML = formatInlineMarkdown(labelText);
      row.append(cb, span);
      container.appendChild(row);
    } else {
      const p = document.createElement("p");
      p.innerHTML = formatInlineMarkdown(line.replace(/^[-*]\s+/, "• "));
      container.appendChild(p);
    }
  }

  document.getElementById("reset-chk-btn").addEventListener("click", () => {
    for (let i = 0; i < boxIdx; i++) localStorage.removeItem(`sg_chk_${lec.id}_${i}`);
    renderChecklist(panel);
  });
}

/* -------------------- TAB: CARDS -------------------- */
function getCardState(lectureId, idx) {
  const raw = localStorage.getItem(`sg_card_${lectureId}_${idx}`);
  if (!raw) return { box: 1, due: 0 };
  try {
    return JSON.parse(raw);
  } catch {
    return { box: 1, due: 0 };
  }
}

function saveCardState(lectureId, idx, cardState) {
  localStorage.setItem(`sg_card_${lectureId}_${idx}`, JSON.stringify(cardState));
}

function renderCards(panel) {
  const lec = getActiveLecture();
  if (!lec) {
    panel.innerHTML = `<div class="page-block"><div class="typed" id="cards-empty"></div></div>`;
    typeInto(document.getElementById("cards-empty"), "No lectures yet. Upload a lecture first.");
    return;
  }

  const now = Date.now();
  const indexed = (lec.cards || []).map((c, idx) => ({ card: c, idx, meta: getCardState(lec.id, idx) }));
  const dueCards = indexed.filter((item) => item.meta.due <= now);
  const pool = state.showAllCards ? indexed : dueCards;

  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>${escapeHtml(getLectureTitle(lec))}</strong></span>
      <span class="muted">Due: ${dueCards.length} / ${indexed.length}</span>
      <button id="toggle-all-cards" class="plain" type="button">${state.showAllCards ? "Due Only" : "Show All"}</button>
      <button id="regen-cards-btn" class="plain" type="button">${indexed.length ? "Regenerate" : "Generate Flashcards"}</button>
    </div>
    <div id="job-status-box"></div>
    <div id="card-stage"></div>
  `;
  updateJobUI();
  document.getElementById("regen-cards-btn").addEventListener("click", () => {
    startProcessingJob({ lectures: [lec.id], only: ["cards"], fast_auto: true });
  });
  document.getElementById("toggle-all-cards").addEventListener("click", () => {
    state.showAllCards = !state.showAllCards;
    state.cardFlipped = false;
    renderCards(panel);
  });

  const stage = document.getElementById("card-stage");
  if (!indexed.length) {
    stage.innerHTML = `<div class="page-block"><div class="typed" id="cards-empty"></div></div>`;
    typeInto(document.getElementById("cards-empty"), "No flashcards yet for this lecture. Click Generate Flashcards above.");
    return;
  }
  if (!pool.length) {
    stage.innerHTML = `<div class="page-block"><div class="typed" id="cards-done"></div></div>`;
    typeInto(document.getElementById("cards-done"), "All due cards reviewed for today.\nClick Show All above to practice ahead.");
    return;
  }

  const { card, idx, meta } = pool[0];
  stage.innerHTML = `
    <div class="page-block">
      <div class="muted" style="margin-bottom:8px;">
        Box ${meta.box}/5 · Level ${escapeHtml(card.level || 1)} · <span class="src-tag">${escapeHtml(formatSrcTag(card.src, lec.id))}</span>
      </div>
      <div id="card-front" class="typed q-text"></div>
      <div id="card-back-wrap" class="sub-block ${state.cardFlipped ? "" : "hidden"}">
        <div id="card-back" class="typed a-text"></div>
      </div>
      <div class="actions-row">
        <button id="flip-btn" class="plain" type="button">${state.cardFlipped ? "Hide Answer" : "Flip Card"}</button>
        <button id="knew-btn" class="plain" type="button">Knew It</button>
        <button id="missed-btn" class="plain" type="button">Missed It</button>
      </div>
    </div>
  `;

  const frontEl = document.getElementById("card-front");
  if (state.cardFlipped) {
    frontEl.textContent = card.front;
    typeInto(document.getElementById("card-back"), card.back, { introLimit: 300 });
  } else {
    typeInto(frontEl, card.front, { introLimit: 300 });
  }

  document.getElementById("flip-btn").addEventListener("click", () => {
    state.cardFlipped = !state.cardFlipped;
    const wrap = document.getElementById("card-back-wrap");
    const flipBtn = document.getElementById("flip-btn");
    frontEl.textContent = card.front;
    if (state.cardFlipped) {
      wrap.classList.remove("hidden");
      flipBtn.textContent = "Hide Answer";
      typeInto(document.getElementById("card-back"), card.back, { introLimit: 300 });
    } else {
      wrap.classList.add("hidden");
      flipBtn.textContent = "Flip Card";
    }
  });

  document.getElementById("knew-btn").addEventListener("click", async () => {
    const nextBox = Math.min(5, meta.box + 1);
    const days = BOX_INTERVAL_DAYS[nextBox] || 14;
    saveCardState(lec.id, idx, { box: nextBox, due: Date.now() + days * 86400000 });
    await recordProgress(lec.id, "card", true);
    state.cardFlipped = false;
    renderCards(panel);
  });

  document.getElementById("missed-btn").addEventListener("click", async () => {
    saveCardState(lec.id, idx, { box: 1, due: Date.now() + 86400000 });
    await recordProgress(lec.id, "card", false);
    state.cardFlipped = false;
    renderCards(panel);
  });
}

/* -------------------- TAB: VIVA -------------------- */
function renderViva(panel) {
  const lec = getActiveLecture();
  if (!lec) {
    panel.innerHTML = `<div class="page-block"><div class="typed" id="viva-empty"></div></div>`;
    typeInto(document.getElementById("viva-empty"), "No lectures yet. Upload a lecture first.");
    return;
  }

  if (!state.vivaSession || state.vivaSession.lectureId !== lec.id) {
    state.vivaSession = { lectureId: lec.id, index: 0, results: [], lastGrade: null, followupMode: false, finished: false };
  }

  const vivaList = lec.viva || [];
  const sess = state.vivaSession;
  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>${escapeHtml(getLectureTitle(lec))}</strong></span>
      <span class="muted">Question ${vivaList.length ? Math.min(sess.index + 1, vivaList.length) : 0} of ${vivaList.length}</span>
      ${vivaList.length ? `<button id="viva-finish-btn" class="plain" type="button">Score Card</button>` : ""}
      ${vivaList.length ? `<button id="viva-restart-btn" class="plain" type="button">Restart</button>` : ""}
      <button id="regen-viva-btn" class="plain" type="button">${vivaList.length ? "Regenerate" : "Generate Viva"}</button>
    </div>
    <div id="job-status-box"></div>
    <div id="viva-stage"></div>
  `;
  updateJobUI();
  document.getElementById("regen-viva-btn").addEventListener("click", () => {
    startProcessingJob({ lectures: [lec.id], only: ["viva"], fast_auto: true });
  });

  const stage = document.getElementById("viva-stage");
  if (!vivaList.length) {
    stage.innerHTML = `<div class="page-block"><div class="typed" id="viva-empty"></div></div>`;
    typeInto(document.getElementById("viva-empty"), "No viva questions yet for this lecture. Click Generate Viva above.");
    return;
  }

  document.getElementById("viva-finish-btn").addEventListener("click", () => {
    sess.finished = true;
    renderViva(panel);
  });
  document.getElementById("viva-restart-btn").addEventListener("click", () => {
    state.vivaSession = null;
    renderViva(panel);
  });
  if (sess.finished || sess.index >= lec.viva.length) {
    const scores = sess.results.map((r) => r.score);
    const avg = scores.length ? (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1) : "0";
    const weak = sess.results.filter((r) => r.score < 7);
    const lines = [
      `Viva Score Card: ${getLectureTitle(lec)}`,
      `Answered: ${sess.results.length} / ${lec.viva.length}`,
      `Average score: ${avg} / 10`,
      "",
      weak.length ? "Weak topics to revisit (< 7/10):" : "All answered topics >= 7/10.",
      ...weak.map((w) => `- (${w.score}/10) ${w.q} (${formatSrcTag(w.src, lec.id)})`),
    ];
    stage.innerHTML = `<div class="page-block"><div id="viva-summary" class="typed"></div></div>`;
    typeInto(document.getElementById("viva-summary"), lines.join("\n"), { introLimit: 600 });
    return;
  }

  const qItem = lec.viva[sess.index];
  const promptText =
    sess.followupMode && sess.lastGrade?.one_followup
      ? `Follow-up: ${sess.lastGrade.one_followup}`
      : `Question ${sess.index + 1} (Level ${qItem.level || 1}, ${formatSrcTag(qItem.src, lec.id)}):\n${qItem.q}`;

  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;

  stage.innerHTML = `
    <div class="page-block">
      <div id="viva-q" class="typed q-text"></div>
      <div style="margin-top:14px;">
        <textarea id="viva-answer" class="a-text" placeholder="Type your oral exam answer here."></textarea>
      </div>
      <div class="actions-row">
        <button id="viva-submit" class="plain" type="button">Submit Answer</button>
        ${SpeechRec ? `<button id="viva-voice" class="plain" type="button">Voice Input</button>` : ""}
        <button id="viva-next" class="plain" type="button">Next Question</button>
      </div>
      <div id="viva-grade-box" class="sub-block ${sess.lastGrade ? "" : "hidden"}">
        <div id="viva-grade-text" class="typed a-text"></div>
      </div>
    </div>
  `;

  typeInto(document.getElementById("viva-q"), promptText, { introLimit: 320 });

  if (sess.lastGrade) {
    const g = sess.lastGrade;
    const reveal = g.score >= 8 ? `\nModel answer: ${qItem.model_answer}` : "";
    typeInto(
      document.getElementById("viva-grade-text"),
      `Score: ${g.score}/10\nGot right: ${g.got_right}\nMissed: ${g.missed}\nFollow-up: ${g.one_followup}${reveal}`,
      { introLimit: 400 }
    );
  }

  if (SpeechRec) {
    document.getElementById("viva-voice").addEventListener("click", () => {
      const rec = new SpeechRec();
      rec.lang = "en-US";
      rec.onresult = (ev) => {
        const ta = document.getElementById("viva-answer");
        ta.value = `${ta.value} ${ev.results[0][0].transcript}`.trim();
      };
      rec.start();
    });
  }

  const submitAnswer = async () => {
    const ans = document.getElementById("viva-answer").value.trim();
    if (!ans) return;
    const btn = document.getElementById("viva-submit");
    btn.disabled = true;
    btn.textContent = "Grading...";
    try {
      const res = await fetch("/api/viva/grade", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lecture: lec.id,
          question: sess.followupMode && sess.lastGrade?.one_followup ? sess.lastGrade.one_followup : qItem.q,
          model_answer: qItem.model_answer,
          student_answer: ans,
          src: qItem.src || "",
          model: activeModel(),
        }),
      });
      const grade = await res.json();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${grade.detail || "Grading error."}`);
      sess.lastGrade = grade;
      if (!sess.followupMode) {
        const s = Number(grade.score) || 0;
        sess.results.push({ q: qItem.q, src: qItem.src, score: s });
        await recordProgress(lec.id, "viva", s);
      }
      sess.followupMode = Boolean(grade.one_followup) && !sess.followupMode;
      renderViva(panel);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = "Submit Answer";
      const box = document.getElementById("viva-grade-box");
      box.classList.remove("hidden");
      box.innerHTML = errorBlockHtml(`Grading failed: ${err.message}`, "retry-viva-grade");
      document.getElementById("retry-viva-grade").addEventListener("click", submitAnswer);
    }
  };

  document.getElementById("viva-submit").addEventListener("click", submitAnswer);
  document.getElementById("viva-next").addEventListener("click", () => {
    sess.index += 1;
    sess.lastGrade = null;
    sess.followupMode = false;
    renderViva(panel);
  });
}

/* -------------------- TAB: QUIZ -------------------- */
function buildQuizPool(lectureIds, mode, difficulty, count) {
  const pool = [];
  for (const l of getLectures()) {
    if (!lectureIds.includes(l.id)) continue;
    for (const q of l.quiz || []) {
      if (mode !== "all" && q.type !== mode) continue;
      if (difficulty !== "all" && q.difficulty !== difficulty) continue;
      pool.push({ ...q, lectureId: l.id, lectureTitle: getLectureTitle(l) });
    }
  }
  return pool.slice(0, count);
}

function renderQuiz(panel) {
  const lecs = getLectures();
  const active = getActiveLecture();
  if (!lecs.length) {
    panel.innerHTML = `<div class="page-block"><div class="typed" id="quiz-empty"></div></div>`;
    typeInto(document.getElementById("quiz-empty"), "No lectures yet. Upload and process a lecture first.");
    return;
  }

  if (!state.quizSession) {
    const lecChecks = lecs
      .map(
        (l) =>
          `<label style="margin-right:12px;"><input type="checkbox" class="quiz-lec-cb" value="${escapeHtml(l.id)}" ${
            active && l.id === active.id ? "checked" : ""
          } /> ${escapeHtml(getLectureTitle(l))} (${l.quiz?.length || 0})</label>`
      )
      .join("");

    panel.innerHTML = `
      <div class="toolbar">
        <span><strong>Quiz</strong></span>
        ${active ? `<button id="regen-quiz-btn" class="plain" type="button">Regenerate Quiz</button>` : ""}
      </div>
      <div id="job-status-box"></div>
      <div class="page-block">
        <div id="quiz-setup-typed" class="typed"></div>
        <div class="sub-block">
          <div style="margin-bottom:10px;">${lecChecks}</div>
          <div class="actions-row" style="align-items:baseline;">
            <label>Mode:
              <select id="quiz-mode">
                <option value="all">All (MCQ, True/False, Fill)</option>
                <option value="mcq">Multiple Choice (4 options)</option>
                <option value="tf">True / False</option>
                <option value="fill">Fill in the Blank</option>
              </select>
            </label>
            <label>Difficulty:
              <select id="quiz-diff">
                <option value="all">All</option>
                <option value="easy">Easy</option>
                <option value="medium">Medium</option>
                <option value="hard">Hard</option>
              </select>
            </label>
            <label>Count: <input id="quiz-count" type="number" min="1" max="50" value="10" style="width:65px;" /></label>
          </div>
          <div class="actions-row">
            <button id="start-quiz-btn" class="plain" type="button">Start Quiz</button>
          </div>
          <div id="quiz-err"></div>
        </div>
      </div>
    `;
    updateJobUI();
    typeInto(document.getElementById("quiz-setup-typed"), "Choose lectures, question mode, and difficulty.", { introLimit: 120 });

    const regen = document.getElementById("regen-quiz-btn");
    if (regen && active) {
      regen.addEventListener("click", () => startProcessingJob({ lectures: [active.id], only: ["quiz"], fast_auto: true }));
    }

    document.getElementById("start-quiz-btn").addEventListener("click", () => {
      const selectedIds = Array.from(document.querySelectorAll(".quiz-lec-cb:checked")).map((c) => c.value);
      const mode = document.getElementById("quiz-mode").value;
      const diff = document.getElementById("quiz-diff").value;
      const count = Number(document.getElementById("quiz-count").value || 10);
      const questions = buildQuizPool(selectedIds, mode, diff, count);
      if (!questions.length) {
        document.getElementById("quiz-err").innerHTML = `<p class="error-line">No quiz questions match this selection yet. Click Regenerate Quiz above.</p>`;
        return;
      }
      state.quizSession = { questions, idx: 0, answers: [], showHint: false, checkedCurrent: false };
      renderQuiz(panel);
    });
    return;
  }

  const qs = state.quizSession;
  if (qs.idx >= qs.questions.length) {
    const correctCount = qs.answers.filter((a) => a.ok).length;
    const wrong = qs.answers.filter((a) => !a.ok);
    const wrongHtml = wrong.length
      ? wrong
          .map(
            (w) => `
          <div class="sub-block">
            <div class="q-text">${escapeHtml(w.q.question)} <span class="src-tag">${escapeHtml(formatSrcTag(w.q.src, w.q.lectureId))}</span></div>
            <div class="error-line a-text">Your answer: ${escapeHtml(w.userAnswer || "(Blank)")}</div>
            <div class="a-text">Correct: ${escapeHtml(w.q.answer)}</div>
            <div class="muted a-text">${escapeHtml(w.q.explanation || "")}</div>
          </div>`
          )
          .join("")
      : `<p class="muted">Zero wrong answers.</p>`;

    panel.innerHTML = `
      <div class="toolbar">
        <span><strong>Quiz Results</strong></span>
        <button id="quiz-new-btn" class="plain" type="button">New Quiz</button>
        ${wrong.length ? `<button id="quiz-retry-wrong-btn" class="plain" type="button">Retry Wrong Only (${wrong.length})</button>` : ""}
      </div>
      <div class="page-block">
        <div id="quiz-score-typed" class="typed"></div>
        ${wrongHtml}
      </div>
    `;
    typeInto(
      document.getElementById("quiz-score-typed"),
      `Final Score: ${correctCount} / ${qs.questions.length} (${Math.round((correctCount / qs.questions.length) * 100)}%).`,
      { introLimit: 120 }
    );
    document.getElementById("quiz-new-btn").addEventListener("click", () => {
      state.quizSession = null;
      renderQuiz(panel);
    });
    const retryWrong = document.getElementById("quiz-retry-wrong-btn");
    if (retryWrong) {
      retryWrong.addEventListener("click", () => {
        state.quizSession = { questions: wrong.map((w) => w.q), idx: 0, answers: [], showHint: false, checkedCurrent: false };
        renderQuiz(panel);
      });
    }
    return;
  }

  const q = qs.questions[qs.idx];
  const lastAns = qs.checkedCurrent ? qs.answers[qs.answers.length - 1] : null;
  let inputArea = "";
  if (q.type === "fill") {
    inputArea = `<input type="text" id="quiz-fill-input" placeholder="Type the missing word or phrase." style="width:100%;" ${qs.checkedCurrent ? "disabled" : ""} value="${escapeHtml(lastAns?.userAnswer || "")}" />
      ${qs.checkedCurrent ? "" : `<div class="actions-row"><button id="quiz-check-fill" class="plain" type="button">Check Answer</button></div>`}`;
  } else {
    const opts = q.type === "tf" && (!q.options || !q.options.length) ? ["True", "False"] : q.options || [];
    inputArea = opts
      .map(
        (opt, i) => `
        <button type="button" class="quiz-opt ${lastAns?.userAnswer === opt ? "selected" : ""}" data-opt="${escapeHtml(opt)}" ${qs.checkedCurrent ? "disabled" : ""}>
          ${String.fromCharCode(65 + i)}) ${escapeHtml(opt)}
        </button>`
      )
      .join("");
  }

  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>${escapeHtml(q.lectureTitle)}</strong></span>
      <span class="muted">Question ${qs.idx + 1} of ${qs.questions.length} · ${escapeHtml(q.type.toUpperCase())} · ${escapeHtml(formatLectureTitle(q.difficulty || "medium"))}</span>
      <button id="quiz-quit-btn" class="plain" type="button">Quit</button>
    </div>
    <div class="page-block">
      <div class="muted"><span class="src-tag">${escapeHtml(formatSrcTag(q.src, q.lectureId))}</span></div>
      <div id="quiz-q-typed" class="typed q-text" style="margin-top:6px;"></div>
      <div class="a-text" style="margin-top:14px;">${inputArea}</div>
      <div class="actions-row">
        ${q.hint ? `<button id="quiz-hint-btn" class="plain" type="button">${qs.showHint ? "Hide Hint" : "Hint"}</button>` : ""}
        ${qs.checkedCurrent ? `<button id="quiz-next-btn" class="plain" type="button">Next</button>` : ""}
      </div>
      ${qs.showHint && q.hint ? `<p class="muted a-text" style="margin-top:8px;">Hint: ${escapeHtml(q.hint)}</p>` : ""}
      ${
        lastAns
          ? `<div class="sub-block a-text">
               <div><strong>${lastAns.ok ? "Correct." : "Incorrect."}</strong> Answer: ${escapeHtml(q.answer)}</div>
               <div class="muted a-text">${escapeHtml(q.explanation || "")}</div>
             </div>`
          : ""
      }
    </div>
  `;

  typeInto(document.getElementById("quiz-q-typed"), q.question, { introLimit: 320 });
  document.getElementById("quiz-quit-btn").addEventListener("click", () => {
    state.quizSession = null;
    renderQuiz(panel);
  });

  const hintBtn = document.getElementById("quiz-hint-btn");
  if (hintBtn) {
    hintBtn.addEventListener("click", () => {
      qs.showHint = !qs.showHint;
      renderQuiz(panel);
    });
  }

  const submitChoice = async (userAnswer) => {
    const ok = userAnswer.trim().toLowerCase() === String(q.answer || "").trim().toLowerCase();
    qs.answers.push({ q, userAnswer, ok });
    qs.checkedCurrent = true;
    await recordProgress(q.lectureId, "quiz", ok);
    renderQuiz(panel);
  };

  document.querySelectorAll(".quiz-opt").forEach((btn) => {
    btn.addEventListener("click", () => submitChoice(btn.dataset.opt));
  });
  const checkFill = document.getElementById("quiz-check-fill");
  if (checkFill) {
    checkFill.addEventListener("click", () => submitChoice(document.getElementById("quiz-fill-input").value));
  }
  const nextBtn = document.getElementById("quiz-next-btn");
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      qs.idx += 1;
      qs.showHint = false;
      qs.checkedCurrent = false;
      renderQuiz(panel);
    });
  }
}

/* -------------------- TAB: IMPORTANT QUESTIONS -------------------- */
function getStarredSet() {
  try {
    return new Set(JSON.parse(localStorage.getItem("sg_starred_imp") || "[]"));
  } catch {
    return new Set();
  }
}

function toggleStarred(key) {
  const s = getStarredSet();
  if (s.has(key)) s.delete(key);
  else s.add(key);
  localStorage.setItem("sg_starred_imp", JSON.stringify(Array.from(s)));
}

function renderImportant(panel) {
  const lec = getActiveLecture();
  if (!lec) {
    panel.innerHTML = `<div class="page-block"><div class="typed" id="imp-empty"></div></div>`;
    typeInto(document.getElementById("imp-empty"), "No lectures yet.");
    return;
  }

  const starred = getStarredSet();
  const items = (lec.important_questions || []).map((q, idx) => ({ q, idx, key: `${lec.id}:${idx}` }));
  const filtered = state.impStarredOnly ? items.filter((x) => starred.has(x.key)) : items;

  const tiers = [
    ["short", "Short Questions (2-3 Marks)"],
    ["medium", "Medium Questions (5 Marks)"],
    ["long", "Long Questions (10 Marks)"],
  ];

  const tierHtml = filtered.length
    ? tiers
        .map(([tierKey, heading]) => {
          const group = filtered.filter((x) => String(x.q.tier || "").toLowerCase() === tierKey);
          if (!group.length) return "";
          const rows = group
            .map(({ q, key }) => {
              const isStar = starred.has(key);
              const pts = (q.marking_points || []).map((p) => `<li>${escapeHtml(p)}</li>`).join("");
              return `
                <div class="sub-block">
                  <div style="display:flex; justify-content:space-between; gap:10px; align-items:baseline;">
                    <span class="q-text">(${escapeHtml(q.marks || "")} marks) ${escapeHtml(q.question)}</span>
                    <button class="plain star-btn" data-key="${escapeHtml(key)}" type="button">${isStar ? "Starred" : "Star"}</button>
                  </div>
                  <div class="muted a-text"><span class="src-tag">${escapeHtml(formatSrcTag(q.src, lec.id))}</span> · Why likely: ${escapeHtml(q.why_likely || "")}</div>
                  <details style="margin-top:6px;">
                    <summary class="plain" style="cursor:pointer;">Model Answer and Marking Points</summary>
                    <div class="a-text">
                      <p>${escapeHtml(q.model_answer || "")}</p>
                      ${pts ? `<ul>${pts}</ul>` : ""}
                    </div>
                  </details>
                </div>`;
            })
            .join("");
          return `<div class="section-heading">${heading}</div>${rows}`;
        })
        .join("")
    : `<p class="muted">${items.length ? "No starred questions yet." : "No important questions yet. Click Regenerate above."}</p>`;

  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>${escapeHtml(getLectureTitle(lec))}</strong></span>
      <button id="imp-star-filter" class="plain" type="button">${state.impStarredOnly ? "Show All" : "Starred Only"}</button>
      <button id="imp-regen-btn" class="plain" type="button">Regenerate</button>
      <button id="imp-print-btn" class="plain" type="button">Print / PDF</button>
      <span id="imp-export-msg" class="muted"></span>
    </div>
    <div id="job-status-box"></div>
    <div class="page-block">
      <div id="imp-intro" class="typed"></div>
      ${tierHtml}
    </div>
  `;
  updateJobUI();
  typeInto(document.getElementById("imp-intro"), `Important Questions: ${getLectureTitle(lec)} (${items.length} items)`, {
    introLimit: 120,
  });

  document.getElementById("imp-star-filter").addEventListener("click", () => {
    state.impStarredOnly = !state.impStarredOnly;
    renderImportant(panel);
  });
  document.getElementById("imp-regen-btn").addEventListener("click", () => {
    startProcessingJob({ lectures: [lec.id], only: ["important_questions"], fast_auto: true });
  });
  document.getElementById("imp-print-btn").addEventListener("click", async () => {
    const msg = document.getElementById("imp-export-msg");
    msg.textContent = "Building PDF...";
    try {
      const res = await fetch("/api/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ important_only: true }),
      });
      const data = await res.json();
      msg.innerHTML = data.pdf
        ? `<a href="${escapeHtml(data.pdf)}" target="_blank">Open PDF</a>`
        : `<a href="${escapeHtml(data.html)}" target="_blank">Open HTML</a>`;
    } catch (err) {
      msg.textContent = `Error: ${err.message}`;
    }
  });
  document.querySelectorAll(".star-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      toggleStarred(btn.dataset.key);
      renderImportant(panel);
    });
  });
}

/* -------------------- TAB: MOCK EXAM -------------------- */
function buildMockPaper(lectureIds, targetMarks) {
  const candidates = [];
  for (const l of getLectures()) {
    if (!lectureIds.includes(l.id)) continue;
    for (const q of l.important_questions || []) {
      candidates.push({
        question: q.question,
        model_answer: q.model_answer,
        marking_points: q.marking_points || [],
        max_marks: Number(q.marks) || 5,
        src: q.src || l.id,
      });
    }
    if (!candidates.length) {
      for (const v of l.viva || []) {
        candidates.push({
          question: v.q,
          model_answer: v.model_answer,
          marking_points: [],
          max_marks: 5,
          src: v.src || l.id,
        });
      }
    }
  }
  const picked = [];
  let sum = 0;
  for (const c of candidates) {
    if (sum + c.max_marks <= targetMarks || !picked.length) {
      picked.push(c);
      sum += c.max_marks;
    }
    if (sum >= targetMarks) break;
  }
  return { paper: picked, totalMarks: sum };
}

function renderMock(panel) {
  const lecs = getLectures();
  const active = getActiveLecture();
  if (!lecs.length) {
    panel.innerHTML = `<div class="page-block"><div class="typed" id="mock-empty"></div></div>`;
    typeInto(document.getElementById("mock-empty"), "No lectures yet.");
    return;
  }

  const exportPaperRequest = async (paper, totalMarks, mins, includeAnswers, msgEl, title) => {
    msgEl.textContent = "Building PDF paper...";
    try {
      const res = await fetch("/api/export/paper", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title,
          questions: paper,
          total_marks: totalMarks,
          minutes: mins,
          include_answers: includeAnswers,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${data.detail || "Paper export failed."}`);
      msgEl.innerHTML = data.pdf
        ? `<a href="${escapeHtml(data.pdf)}" target="_blank">Open Exam Paper PDF</a> <a href="${escapeHtml(data.html)}" target="_blank">Open HTML</a>`
        : `<a href="${escapeHtml(data.html)}" target="_blank">Open Paper HTML</a>`;
    } catch (err) {
      msgEl.textContent = `Error: ${err.message}`;
    }
  };

  if (!state.mockSession) {
    const checks = lecs
      .map(
        (l) =>
          `<label style="margin-right:12px;"><input type="checkbox" class="mock-lec-cb" value="${escapeHtml(l.id)}" ${
            active && l.id === active.id ? "checked" : ""
          } /> ${escapeHtml(getLectureTitle(l))}</label>`
      )
      .join("");
    panel.innerHTML = `
      <div class="toolbar"><span><strong>Mock Exam</strong></span></div>
      <div class="page-block">
        <div id="mock-intro" class="typed"></div>
        <div class="sub-block">
          <div style="margin-bottom:10px;">${checks}</div>
          <div class="actions-row">
            <label>Total marks: <input id="mock-marks" type="number" min="5" max="100" value="20" style="width:70px;" /></label>
            <label>Minutes: <input id="mock-mins" type="number" min="1" max="180" value="20" style="width:70px;" /></label>
            <label style="cursor:pointer;"><input id="mock-include-ans" type="checkbox" /> Include answer key page in PDF</label>
          </div>
          <div class="actions-row">
            <button id="mock-start-btn" class="plain" type="button">Start Mock Exam</button>
            <button id="mock-print-setup-btn" class="plain" type="button">Print Question Paper PDF</button>
            <span id="mock-pdf-msg" class="muted"></span>
          </div>
          <div id="mock-err"></div>
        </div>
      </div>
    `;
    typeInto(document.getElementById("mock-intro"), "Timed exam paper built from saved important questions and viva prompts.", { introLimit: 140 });

    const gatherPaper = () => {
      const ids = Array.from(document.querySelectorAll(".mock-lec-cb:checked")).map((c) => c.value);
      const targetMarks = Number(document.getElementById("mock-marks").value || 20);
      const mins = Number(document.getElementById("mock-mins").value || 20);
      const includeAns = Boolean(document.getElementById("mock-include-ans")?.checked);
      const { paper, totalMarks } = buildMockPaper(ids, targetMarks);
      const title = ids.map((id) => formatLectureTitle(id)).join(", ") || "Examination Paper";
      return { paper, totalMarks, mins, includeAns, title };
    };

    document.getElementById("mock-print-setup-btn").addEventListener("click", () => {
      const { paper, totalMarks, mins, includeAns, title } = gatherPaper();
      if (!paper.length) {
        document.getElementById("mock-err").innerHTML = `<p class="error-line">No saved questions yet. Process a lecture first.</p>`;
        return;
      }
      exportPaperRequest(paper, totalMarks, mins, includeAns, document.getElementById("mock-pdf-msg"), title);
    });

    document.getElementById("mock-start-btn").addEventListener("click", () => {
      const { paper, totalMarks, mins, title } = gatherPaper();
      if (!paper.length) {
        document.getElementById("mock-err").innerHTML = `<p class="error-line">No saved questions yet. Process a lecture first.</p>`;
        return;
      }
      clearInterval(state.mockInterval);
      state.mockSession = { paper, totalMarks, mins, title, secondsLeft: mins * 60, answers: paper.map(() => ""), graded: null };
      state.mockInterval = setInterval(() => {
        if (!state.mockSession || state.mockSession.graded) return;
        state.mockSession.secondsLeft -= 1;
        const timerEl = document.getElementById("mock-timer");
        if (timerEl) timerEl.textContent = formatMMSS(Math.max(0, state.mockSession.secondsLeft));
        if (state.mockSession.secondsLeft <= 0) {
          clearInterval(state.mockInterval);
          const sub = document.getElementById("mock-submit-btn");
          if (sub && !sub.disabled) sub.click();
        }
      }, 1000);
      renderMock(panel);
    });
    return;
  }

  const ms = state.mockSession;
  if (ms.graded) {
    const g = ms.graded;
    const rows = g.results
      .map(
        (r, i) => `
        <div class="sub-block">
          <div class="q-text">Q${i + 1} (${r.marks_awarded} / ${r.max_marks} marks): ${escapeHtml(r.question)} <span class="src-tag">${escapeHtml(formatSrcTag(r.src))}</span></div>
          <div class="a-text">Feedback: ${escapeHtml(r.feedback)}</div>
          <div class="muted a-text">Missed: ${escapeHtml(r.missed || "None.")}</div>
        </div>`
      )
      .join("");
    panel.innerHTML = `
      <div class="toolbar">
        <span><strong>Mock Exam Results</strong></span>
        <button id="mock-new-btn" class="plain" type="button">New Mock Exam</button>
      </div>
      <div class="page-block">
        <div id="mock-score-typed" class="typed"></div>
        ${rows}
      </div>
    `;
    typeInto(document.getElementById("mock-score-typed"), `Total Score: ${g.total_awarded} / ${g.total_possible}.`, { introLimit: 100 });
    document.getElementById("mock-new-btn").addEventListener("click", () => {
      clearInterval(state.mockInterval);
      state.mockSession = null;
      renderMock(panel);
    });
    return;
  }

  const qHtml = ms.paper
    .map(
      (q, i) => `
      <div class="sub-block">
        <div class="q-text">Q${i + 1} (${q.max_marks} marks): ${escapeHtml(q.question)} <span class="src-tag">${escapeHtml(formatSrcTag(q.src))}</span></div>
        <textarea class="mock-ans-box a-text" data-idx="${i}" placeholder="Write your exam answer here.">${escapeHtml(ms.answers[i] || "")}</textarea>
      </div>`
    )
    .join("");

  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>Mock Exam (${ms.totalMarks} marks)</strong></span>
      <span>Time left: <strong id="mock-timer" class="src-tag">${formatMMSS(Math.max(0, ms.secondsLeft))}</strong></span>
      <button id="mock-print-live-btn" class="plain" type="button">Print / PDF Paper</button>
      <button id="mock-quit-btn" class="plain" type="button">Abort</button>
      <span id="mock-live-pdf-msg" class="muted"></span>
    </div>
    <div class="page-block">
      ${qHtml}
      <div class="actions-row">
        <button id="mock-submit-btn" class="plain" type="button">Submit and Grade Paper</button>
      </div>
      <div id="mock-grade-err"></div>
    </div>
  `;

  document.getElementById("mock-print-live-btn").addEventListener("click", () => {
    exportPaperRequest(ms.paper, ms.totalMarks, ms.mins || 20, false, document.getElementById("mock-live-pdf-msg"), ms.title || "Mock Examination Paper");
  });

  document.querySelectorAll(".mock-ans-box").forEach((ta) => {
    ta.addEventListener("input", () => {
      ms.answers[Number(ta.dataset.idx)] = ta.value;
    });
  });

  document.getElementById("mock-quit-btn").addEventListener("click", () => {
    clearInterval(state.mockInterval);
    state.mockSession = null;
    renderMock(panel);
  });

  const submitPaper = async () => {
    const btn = document.getElementById("mock-submit-btn");
    btn.disabled = true;
    btn.textContent = `Grading with ${activeModel()}...`;
    try {
      const payload = {
        model: activeModel(),
        answers: ms.paper.map((q, i) => ({
          question: q.question,
          model_answer: q.model_answer,
          marking_points: q.marking_points,
          max_marks: q.max_marks,
          student_answer: ms.answers[i] || "",
          src: q.src,
        })),
      };
      const res = await fetch("/api/mock/grade", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${data.detail || "Grading failed."}`);
      clearInterval(state.mockInterval);
      ms.graded = data;
      renderMock(panel);
    } catch (err) {
      btn.disabled = false;
      btn.textContent = "Submit and Grade Paper";
      document.getElementById("mock-grade-err").innerHTML = errorBlockHtml(`Mock grading failed: ${err.message}`, "retry-mock");
      document.getElementById("retry-mock").addEventListener("click", submitPaper);
    }
  };
  document.getElementById("mock-submit-btn").addEventListener("click", submitPaper);
}

/* -------------------- TAB: WEAK SPOTS -------------------- */
function renderWeakSpots(panel) {
  const serverProg = state.data.progress || {};
  const localProg = loadLocalProgress();
  const merged = { ...serverProg, ...localProg };

  const rows = getLectures().map((l) => {
    const p = merged[l.id] || { quiz_right: 0, quiz_wrong: 0, card_right: 0, card_wrong: 0, viva_scores: [] };
    const totalAttempts = p.quiz_right + p.quiz_wrong + p.card_right + p.card_wrong;
    const misses = p.quiz_wrong + p.card_wrong;
    const missRate = totalAttempts ? misses / totalAttempts : 0;
    const vivaAvg = p.viva_scores?.length ? p.viva_scores.reduce((a, b) => a + b, 0) / p.viva_scores.length : null;
    const weakness = Math.round(missRate * 70 + (vivaAvg !== null ? Math.max(0, 10 - vivaAvg) * 3 : 15));
    return { lec: l, p, weakness, vivaAvg };
  });

  rows.sort((a, b) => b.weakness - a.weakness);
  const weakest = rows[0]?.lec;

  const tableRows = rows.length
    ? rows
        .map(
          (r) => `
          <tr>
            <td><strong>${escapeHtml(getLectureTitle(r.lec))}</strong></td>
            <td>Quiz ${r.p.quiz_right}/${r.p.quiz_right + r.p.quiz_wrong} · Cards ${r.p.card_right}/${r.p.card_right + r.p.card_wrong}</td>
            <td>${r.vivaAvg !== null ? `${r.vivaAvg.toFixed(1)}/10` : "—"}</td>
            <td class="src-tag">${r.weakness}</td>
          </tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="muted">No progress recorded yet. Try Quiz, Cards, or Viva first.</td></tr>`;

  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>Weak Spots</strong></span>
      ${weakest ? `<button id="study-weakest-btn" class="plain" type="button">Study These First (${escapeHtml(getLectureTitle(weakest))})</button>` : ""}
    </div>
    <div class="page-block">
      <div id="weak-intro" class="typed"></div>
      <table>
        <thead><tr><th>Lecture</th><th>Quiz and Cards</th><th>Viva Average</th><th>Weakness Index</th></tr></thead>
        <tbody>${tableRows}</tbody>
      </table>
    </div>
  `;
  typeInto(document.getElementById("weak-intro"), "Topics ranked from weakest to strongest based on quiz, card, and viva history.", {
    introLimit: 140,
  });

  const btn = document.getElementById("study-weakest-btn");
  if (btn && weakest) {
    btn.addEventListener("click", () => {
      state.selectedLectureId = weakest.id;
      const targetTab = weakest.quiz?.length ? "quiz" : weakest.cards?.length ? "cards" : "guide";
      renderSidebarLectures();
      switchTab(targetTab, true);
    });
  }
}

/* -------------------- TAB: GLOSSARY -------------------- */
function renderGlossary(panel) {
  const lec = getActiveLecture();
  if (!lec) {
    panel.innerHTML = `<div class="page-block"><div class="typed" id="gloss-empty"></div></div>`;
    typeInto(document.getElementById("gloss-empty"), "No lectures yet.");
    return;
  }

  const g = lec.glossary || { terms: [], formulas: [] };
  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>${escapeHtml(getLectureTitle(lec))}</strong></span>
      <input id="gloss-filter" type="text" placeholder="Filter terms or formulas..." />
      <button id="regen-gloss-btn" class="plain" type="button">Regenerate</button>
    </div>
    <div id="job-status-box"></div>
    <div class="page-block">
      <div class="section-heading" style="margin-top:0;">One-Page Formula and Rule Sheet</div>
      <div id="gloss-formulas"></div>
      <div class="section-heading">Glossary Terms</div>
      <div id="gloss-terms"></div>
    </div>
  `;
  updateJobUI();
  document.getElementById("regen-gloss-btn").addEventListener("click", () => {
    startProcessingJob({ lectures: [lec.id], only: ["glossary"] });
  });

  const renderFiltered = (q) => {
    const needle = q.trim().toLowerCase();
    const formulas = (g.formulas || []).filter(
      (f) => !needle || `${f.name} ${f.formula} ${f.meaning}`.toLowerCase().includes(needle)
    );
    const terms = (g.terms || []).filter((t) => !needle || `${t.term} ${t.meaning}`.toLowerCase().includes(needle));

    document.getElementById("gloss-formulas").innerHTML = formulas.length
      ? formulas
          .map(
            (f) =>
              `<p><strong>${escapeHtml(f.name)}:</strong> <code>${escapeHtml(f.formula)}</code> — ${escapeHtml(f.meaning)} <span class="src-tag">${escapeHtml(formatSrcTag(f.src))}</span></p>`
          )
          .join("")
      : `<p class="muted">No formulas found yet.</p>`;

    document.getElementById("gloss-terms").innerHTML = terms.length
      ? `<table><thead><tr><th>Term</th><th>Plain Meaning</th><th>Source</th></tr></thead><tbody>${terms
          .map(
            (t) =>
              `<tr><td><strong>${escapeHtml(t.term)}</strong></td><td>${escapeHtml(t.meaning)}</td><td class="src-tag">${escapeHtml(t.src)}</td></tr>`
          )
          .join("")}</tbody></table>`
      : `<p class="muted">No glossary terms found yet.</p>`;
  };

  renderFiltered("");
  document.getElementById("gloss-filter").addEventListener("input", (e) => renderFiltered(e.target.value));
}

/* -------------------- TAB: CONCEPT MAP -------------------- */
function renderConceptTreeList(node) {
  if (!node) return "";
  const rel = node.relation ? `<span class="muted">(${escapeHtml(node.relation)})</span> ` : "";
  const children = (node.children || []).map((c) => renderConceptTreeList(c)).join("");
  return `<li>${rel}<strong>${escapeHtml(node.topic)}</strong> <span class="src-tag">${escapeHtml(formatSrcTag(node.src))}</span>${
    children ? `<ul>${children}</ul>` : ""
  }</li>`;
}

function renderConceptSvg(root) {
  const flat = [];
  function walk(node, depth, parentIdx) {
    const idx = flat.length;
    flat.push({ topic: node.topic || "", src: node.src || "", depth, parentIdx });
    for (const c of node.children || []) walk(c, depth + 1, idx);
  }
  walk(root, 0, -1);

  const rowH = 34;
  const height = Math.max(120, flat.length * rowH + 24);
  const width = 620;
  const elems = [];

  flat.forEach((n, idx) => {
    const x = 16 + n.depth * 36;
    const y = 24 + idx * rowH;
    if (n.parentIdx >= 0) {
      const px = 16 + flat[n.parentIdx].depth * 36 + 6;
      const py = 24 + n.parentIdx * rowH + 6;
      elems.push(`<polyline points="${px},${py} ${px},${y} ${x - 6},${y}" fill="none" stroke="var(--rule)" stroke-width="1"/>`);
    }
    elems.push(`<rect x="${x - 4}" y="${y - 12}" width="8" height="8" fill="var(--accent)"/>`);
    elems.push(
      `<text x="${x + 12}" y="${y - 4}" fill="var(--ink)" font-family="JMH, monospace" font-size="13">${escapeHtml(n.topic)} ${n.src ? `(${escapeHtml(formatSrcTag(n.src))})` : ""}</text>`
    );
  });

  return `<div class="concept-svg"><svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Concept map">${elems.join("")}</svg></div>`;
}

function renderConcept(panel) {
  const lec = getActiveLecture();
  if (!lec) {
    panel.innerHTML = `<div class="page-block"><div class="typed" id="cmap-empty"></div></div>`;
    typeInto(document.getElementById("cmap-empty"), "No lectures yet.");
    return;
  }

  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>${escapeHtml(getLectureTitle(lec))}</strong></span>
      <button id="cmap-toggle-view" class="plain" type="button">${state.conceptView === "tree" ? "SVG Map" : "Tree List"}</button>
      <button id="regen-cmap-btn" class="plain" type="button">Regenerate</button>
    </div>
    <div id="job-status-box"></div>
    <div class="page-block" id="cmap-stage"></div>
  `;
  updateJobUI();
  document.getElementById("cmap-toggle-view").addEventListener("click", () => {
    state.conceptView = state.conceptView === "tree" ? "svg" : "tree";
    renderConcept(panel);
  });
  document.getElementById("regen-cmap-btn").addEventListener("click", () => {
    startProcessingJob({ lectures: [lec.id], only: ["concept_map"] });
  });

  const stage = document.getElementById("cmap-stage");
  if (!lec.concept_map) {
    stage.innerHTML = `<p class="muted">No concept map generated yet. Click Regenerate above.</p>`;
    return;
  }
  stage.innerHTML =
    state.conceptView === "svg"
      ? renderConceptSvg(lec.concept_map)
      : `<div class="concept-tree"><ul>${renderConceptTreeList(lec.concept_map)}</ul></div>`;
}

/* -------------------- TAB: EXPLAIN, LISTEN, PLAN -------------------- */
function renderExplain(panel) {
  const lec = getActiveLecture();
  if (!lec) {
    panel.innerHTML = `<div class="page-block"><div class="typed" id="exp-empty"></div></div>`;
    typeInto(document.getElementById("exp-empty"), "No lectures yet. Drop a folder in Upload.");
    return;
  }
  const chunkCount = Math.max(1, Math.ceil((lec.units?.length || 1) / 4));
  const chunkOpts = Array.from({ length: chunkCount }, (_, i) => `<option value="${i}">Part ${i + 1}</option>`).join("");

  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>${escapeHtml(getLectureTitle(lec))}</strong></span>
      <label>Slice: <select id="explain-chunk">${chunkOpts}</select></label>
      <label>Topic: <input id="explain-topic" type="text" placeholder="Optional focus..." /></label>
      <button id="explain-run" class="plain" type="button">Deconstruct and Rebuild</button>
    </div>
    <div class="page-block"><div id="explain-out" class="typed"></div></div>
  `;
  typeInto(
    document.getElementById("explain-out"),
    "Ready.\nClick Deconstruct and Rebuild to walk through:\n1. Smash it.\n2. Explain each piece.\n3. Rebuild.\n4. Test me (3 questions).",
    { introLimit: 300 }
  );

  const runExplain = async () => {
    const out = document.getElementById("explain-out");
    const btn = document.getElementById("explain-run");
    btn.disabled = true;
    typeInto(out, `Thinking with ${activeModel()}...`, { introLimit: 60 });
    try {
      const res = await fetch("/api/explain", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lecture: lec.id,
          chunk_index: Number(document.getElementById("explain-chunk").value || 0),
          topic: document.getElementById("explain-topic").value.trim() || null,
          model: activeModel(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${data.detail || "Request failed."}`);
      typeInto(out, data.text, { introLimit: 450 });
    } catch (err) {
      out.innerHTML = errorBlockHtml(`Explain failed: ${err.message}`, "retry-explain");
      document.getElementById("retry-explain").addEventListener("click", runExplain);
    } finally {
      btn.disabled = false;
    }
  };
  document.getElementById("explain-run").addEventListener("click", runExplain);
}

function getNotebookLinks() {
  try {
    return JSON.parse(localStorage.getItem("sg_notebook_links") || "[]");
  } catch {
    return [];
  }
}

function saveNotebookLinks(links) {
  localStorage.setItem("sg_notebook_links", JSON.stringify(links));
}

function renderListen(panel) {
  const audioList = state.data.audio || [];
  const links = getNotebookLinks();
  const lec = getActiveLecture();
  const ttsSupported = "speechSynthesis" in window;

  if (!state.tts) {
    state.tts = { source: "pdf", pageIdx: 0, rate: 1, speaking: false, paused: false, voiceIdx: 0 };
  }
  const ts = state.tts;

  const getSpeakChunks = () => {
    if (!lec) return [];
    if (ts.source === "lesson") {
      if (!lec.lesson) return [];
      return lec.lesson
        .split(/\n#{1,3}\s+/)
        .map((s) => s.replace(/[#*`_>\[\]]+/g, " ").replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .map((text, i) => ({ label: `Section ${i + 1}`, text }));
    }
    return (lec.units || [])
      .filter((u) => String(u.text || "").trim())
      .map((u, i) => ({ label: u.src || `Page ${i + 1}`, text: String(u.text).replace(/\s+/g, " ").trim() }));
  };

  const chunks = getSpeakChunks();
  if (ts.pageIdx >= chunks.length) ts.pageIdx = 0;
  const currentChunk = chunks[ts.pageIdx] || null;
  const voices = ttsSupported ? window.speechSynthesis.getVoices() : [];

  const audioHtml = audioList.length
    ? audioList
        .map((a) => `<div class="sub-block" style="margin-top:0.5rem; padding-top:0.75rem;"><strong>${escapeHtml(a.name)}</strong><br><audio controls src="${escapeHtml(a.url)}" style="width:100%; margin-top:0.4rem;"></audio></div>`)
        .join("")
    : `<p class="muted">No saved audio files yet. Click Save Offline Audio (.m4a) below to create one.</p>`;

  const linksHtml = links.length
    ? links
        .map(
          (item, i) =>
            `<div style="margin:0.5rem 0;"><a href="${escapeHtml(item.url)}" target="_blank">Open: ${escapeHtml(item.label)}</a> <button class="plain del-nb" data-idx="${i}" type="button">Remove</button></div>`
        )
        .join("")
    : `<p class="muted">No Gemini Notebook links saved yet.</p>`;

  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>Read PDF &amp; Notes Aloud (Lightweight TTS)</strong></span>
      ${lec ? `<span class="muted">${escapeHtml(getLectureTitle(lec))}</span>` : ""}
    </div>
    <div class="page-block">
      <div class="section-heading" style="margin-top:0;">Instant Read Aloud (Works Offline on Laptop &amp; Phone)</div>
      ${
        lec
          ? `
        <div class="actions-row" style="align-items:center; margin-top:0.5rem;">
          <label>Read From:
            <select id="tts-source">
              <option value="pdf" ${ts.source === "pdf" ? "selected" : ""}>Uploaded PDF Pages (${(lec.units || []).length})</option>
              <option value="lesson" ${ts.source === "lesson" ? "selected" : ""}>Study Guide Summary</option>
            </select>
          </label>
          <label>Speed:
            <select id="tts-rate">
              <option value="0.85" ${ts.rate === 0.85 ? "selected" : ""}>0.85x Slow</option>
              <option value="1" ${ts.rate === 1 ? "selected" : ""}>1.0x Normal</option>
              <option value="1.25" ${ts.rate === 1.25 ? "selected" : ""}>1.25x Fast</option>
              <option value="1.5" ${ts.rate === 1.5 ? "selected" : ""}>1.5x Very Fast</option>
            </select>
          </label>
          ${
            voices.length
              ? `<label>Voice:
                   <select id="tts-voice" style="max-width:210px;">
                     ${voices.map((v, i) => `<option value="${i}" ${i === ts.voiceIdx ? "selected" : ""}>${escapeHtml(v.name)} (${escapeHtml(v.lang)})</option>`).join("")}
                   </select>
                 </label>`
              : ""
          }
        </div>
        ${
          currentChunk
            ? `
          <div class="actions-row">
            <button id="tts-play-btn" class="plain" type="button" ${!ttsSupported ? "disabled" : ""}>${ts.speaking && !ts.paused ? "Pause Reading" : ts.paused ? "Resume Reading" : "Read PDF Aloud"}</button>
            <button id="tts-stop-btn" class="plain" type="button" ${!ttsSupported ? "disabled" : ""}>Stop</button>
            <button id="tts-prev-btn" class="plain" type="button">Previous Page</button>
            <button id="tts-next-btn" class="plain" type="button">Next Page</button>
            <button id="tts-export-btn" class="plain" type="button">Save Offline Audio (.m4a)</button>
          </div>
          <div id="tts-status" class="muted" style="margin-top:0.6rem;">Ready · ${escapeHtml(currentChunk.label)} (${ts.pageIdx + 1} of ${chunks.length})</div>
          <div id="tts-preview" class="sub-block" style="max-height:220px; overflow-y:auto;">${escapeHtml(currentChunk.text)}</div>
          `
            : `<p class="muted" style="margin-top:0.75rem;">Nothing extracted yet for this lecture. Upload a PDF first.</p>`
        }
      `
          : `<p class="muted">Select or upload a lecture PDF first.</p>`
      }

      <div class="section-heading">Offline Saved Audio Files</div>
      ${audioHtml}

      <div class="section-heading">Gemini Notebook Links</div>
      <p class="muted">Optional: drop lessons or <code>guide.pdf</code> into Gemini Notebook for audio overviews, then save links here.</p>
      ${lec && lec.lesson ? `<div style="margin-bottom:0.75rem;"><button id="copy-lesson-btn" class="plain" type="button">Copy ${escapeHtml(getLectureTitle(lec))} Lesson</button> <span id="copy-msg" class="muted"></span></div>` : ""}
      <div id="nb-links">${linksHtml}</div>
      <form id="nb-form" style="margin-top:0.9rem; display:flex; flex-wrap:wrap; gap:0.65rem;">
        <input type="text" id="nb-label" placeholder="Lecture 1 Notebook" required />
        <input type="url" id="nb-url" placeholder="https://notebooklm.google.com/..." required style="flex:1; min-width:200px;" />
        <button type="submit" class="plain">Add Link</button>
      </form>
    </div>
  `;

  if (lec && currentChunk) {
    const speakPage = (idx) => {
      if (!ttsSupported) return;
      window.speechSynthesis.cancel();
      ts.pageIdx = Math.max(0, Math.min(chunks.length - 1, idx));
      const ch = chunks[ts.pageIdx];
      if (!ch) return;
      const utt = new SpeechSynthesisUtterance(ch.text);
      utt.rate = ts.rate || 1;
      const vList = window.speechSynthesis.getVoices();
      if (vList[ts.voiceIdx]) utt.voice = vList[ts.voiceIdx];
      ts.speaking = true;
      ts.paused = false;
      utt.onend = () => {
        if (!ts.speaking) return;
        if (ts.pageIdx + 1 < chunks.length) {
          speakPage(ts.pageIdx + 1);
          if (state.activeTab === "listen") renderListen(panel);
        } else {
          ts.speaking = false;
          ts.paused = false;
          if (state.activeTab === "listen") renderListen(panel);
        }
      };
      utt.onerror = () => {
        ts.speaking = false;
        ts.paused = false;
      };
      window.speechSynthesis.speak(utt);
    };

    document.getElementById("tts-source").addEventListener("change", (e) => {
      if (ttsSupported) window.speechSynthesis.cancel();
      ts.source = e.target.value || "pdf";
      ts.pageIdx = 0;
      ts.speaking = false;
      ts.paused = false;
      renderListen(panel);
    });
    document.getElementById("tts-rate").addEventListener("change", (e) => {
      ts.rate = Number(e.target.value || 1);
      if (ts.speaking && !ts.paused) speakPage(ts.pageIdx);
    });
    const voiceSel = document.getElementById("tts-voice");
    if (voiceSel) {
      voiceSel.addEventListener("change", (e) => {
        ts.voiceIdx = Number(e.target.value || 0);
        if (ts.speaking && !ts.paused) speakPage(ts.pageIdx);
      });
    }
    document.getElementById("tts-play-btn").addEventListener("click", () => {
      if (!ttsSupported) return;
      if (ts.speaking && !ts.paused) {
        window.speechSynthesis.pause();
        ts.paused = true;
        renderListen(panel);
      } else if (ts.paused) {
        window.speechSynthesis.resume();
        ts.paused = false;
        renderListen(panel);
      } else {
        speakPage(ts.pageIdx);
        renderListen(panel);
      }
    });
    document.getElementById("tts-stop-btn").addEventListener("click", () => {
      ts.speaking = false;
      ts.paused = false;
      if (ttsSupported) window.speechSynthesis.cancel();
      renderListen(panel);
    });
    document.getElementById("tts-prev-btn").addEventListener("click", () => {
      const nextIdx = Math.max(0, ts.pageIdx - 1);
      if (ts.speaking) speakPage(nextIdx);
      else ts.pageIdx = nextIdx;
      renderListen(panel);
    });
    document.getElementById("tts-next-btn").addEventListener("click", () => {
      const nextIdx = Math.min(chunks.length - 1, ts.pageIdx + 1);
      if (ts.speaking) speakPage(nextIdx);
      else ts.pageIdx = nextIdx;
      renderListen(panel);
    });
    document.getElementById("tts-export-btn").addEventListener("click", async () => {
      const st = document.getElementById("tts-status");
      const btn = document.getElementById("tts-export-btn");
      btn.disabled = true;
      st.textContent = "Generating lightweight offline .m4a audio...";
      try {
        const res = await fetch("/api/tts", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ lecture: lec.id, source: ts.source, rate: Math.round((ts.rate || 1) * 175) }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
        await loadData();
        renderListen(panel);
      } catch (err) {
        btn.disabled = false;
        st.textContent = `Audio export note: ${err.message}`;
      }
    });
  }

  document.querySelectorAll(".del-nb").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = getNotebookLinks();
      next.splice(Number(btn.dataset.idx), 1);
      saveNotebookLinks(next);
      renderListen(panel);
    });
  });

  const copyBtn = document.getElementById("copy-lesson-btn");
  if (copyBtn && lec?.lesson) {
    copyBtn.addEventListener("click", async () => {
      await navigator.clipboard.writeText(lec.lesson);
      document.getElementById("copy-msg").textContent = "Copied.";
    });
  }

  document.getElementById("nb-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const label = document.getElementById("nb-label").value.trim();
    const url = document.getElementById("nb-url").value.trim();
    if (!label || !url) return;
    const next = getNotebookLinks();
    next.push({ label, url });
    saveNotebookLinks(next);
    renderListen(panel);
  });
}

function getTopicDiff(id) {
  return localStorage.getItem(`sg_diff_${id}`) || "1";
}

function computeTopicMinutes(lec) {
  const words = lec.stats?.lesson_words || 0;
  const cards = lec.stats?.cards_count || 0;
  const viva = lec.stats?.viva_count || 0;
  const mult = Number(getTopicDiff(lec.id)) || 1;
  const reading = words / 160;
  const cardsMin = cards * 0.75;
  const vivaMin = viva * 3;
  const practice = (reading + cardsMin) * 0.5;
  const total = Math.round((reading + cardsMin + vivaMin + practice) * mult);
  const review = Math.max(10, Math.round((cardsMin + practice * 0.5) * mult));
  return { total, review, mult };
}

function buildSchedule(lecs, examDateStr, hoursPerDay) {
  if (!lecs.length || !examDateStr) return [];
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const exam = new Date(`${examDateStr}T00:00:00`);
  const daysLeft = Math.max(1, Math.round((exam - today) / 86400000));
  const dailyMin = Math.max(30, hoursPerDay * 60);
  const ordered = [...lecs].sort((a, b) => computeTopicMinutes(b).mult - computeTopicMinutes(a).mult);
  const studyDays = Math.max(1, daysLeft - 2);
  const plan = Array.from({ length: daysLeft }, (_, d) => {
    const dt = new Date(today.getTime() + d * 86400000);
    return { day: d + 1, date: dt.toISOString().slice(0, 10), items: [], mins: 0 };
  });

  let dayCursor = 0;
  for (const lec of ordered) {
    const { total, review } = computeTopicMinutes(lec);
    while (dayCursor < studyDays - 1 && plan[dayCursor].mins > 0 && plan[dayCursor].mins + total > dailyMin) dayCursor++;
    plan[dayCursor].items.push(`First pass · ${getLectureTitle(lec)} (~${total} min)`);
    plan[dayCursor].mins += total;
    for (const gap of [1, 3, 7, 14]) {
      const rDay = dayCursor + gap;
      if (rDay < studyDays) {
        plan[rDay].items.push(`Review (Day +${gap}) · ${getLectureTitle(lec)} (~${review} min)`);
        plan[rDay].mins += review;
      }
    }
  }
  for (let d = studyDays; d < daysLeft; d++) plan[d].items.push("Final sprint: Checklists, viva, and weak cards only.");
  return plan;
}

function renderPlan(panel) {
  const lecs = getLectures();
  const savedDate = localStorage.getItem("sg_exam_date") || new Date(Date.now() + 14 * 86400000).toISOString().slice(0, 10);
  const savedHours = localStorage.getItem("sg_hours_day") || "2";

  const topicRows = lecs.length
    ? lecs
        .map((l) => {
          const { total, review, mult } = computeTopicMinutes(l);
          return `<tr><td><strong>${escapeHtml(getLectureTitle(l))}</strong><br><span class="muted">${l.stats.lesson_words}w · ${l.stats.cards_count} cards · ${l.stats.viva_count} viva</span></td>
            <td><select class="diff-select" data-id="${escapeHtml(l.id)}"><option value="0.8" ${mult === 0.8 ? "selected" : ""}>Easy (x0.8)</option><option value="1" ${mult === 1 ? "selected" : ""}>Normal (x1.0)</option><option value="1.5" ${mult === 1.5 ? "selected" : ""}>Hard (x1.5)</option></select></td>
            <td>About ${total} min first pass, ${review} min review on day 3.</td></tr>`;
        })
        .join("")
    : `<tr><td colspan="3" class="muted">No lectures yet.</td></tr>`;

  const schedule = buildSchedule(lecs, savedDate, Number(savedHours));
  const schedRows = schedule.length
    ? schedule.filter((d) => d.items.length).map((d) => `<tr><td><strong>Day ${d.day}</strong><br><span class="muted">${d.date}</span></td><td>${d.items.map(escapeHtml).join("<br>")}</td></tr>`).join("")
    : `<tr><td colspan="2" class="muted">No schedule items yet.</td></tr>`;

  const methodsRows = STUDY_METHODS.map(([n, t, w]) => `<tr><td><strong>${escapeHtml(n)}</strong></td><td>${escapeHtml(t)}</td><td>${escapeHtml(w)}</td></tr>`).join("");

  panel.innerHTML = `
    <div class="page-block">
      <div class="section-heading" style="margin-top:0;">Time Estimate per Topic</div>
      <table><thead><tr><th>Topic</th><th>Difficulty</th><th>Estimate</th></tr></thead><tbody>${topicRows}</tbody></table>
      <div class="section-heading">Study Schedule</div>
      <div class="toolbar">
        <label>Exam date: <input type="date" id="exam-date" value="${escapeHtml(savedDate)}" /></label>
        <label>Hours per day: <input type="number" id="hours-day" min="0.5" max="14" step="0.5" value="${escapeHtml(savedHours)}" style="width:75px;" /></label>
      </div>
      <table><thead><tr><th>Day</th><th>Plan</th></tr></thead><tbody>${schedRows}</tbody></table>
      <div class="section-heading">Study Methods That Work</div>
      <table><thead><tr><th>Method</th><th>What to do</th><th>Why it works</th></tr></thead><tbody>${methodsRows}</tbody></table>
      <div class="section-heading">How to Finish Faster</div>
      <ol>
        <li>Spend the first pass understanding (Guide and Explain). Do not memorise yet.</li>
        <li>Do Cards the same day for 10 minutes.</li>
        <li>Skip topics you can already explain in Viva with a score of 8 or higher.</li>
        <li>Spend saved time on topics scoring below 6.</li>
      </ol>
    </div>
  `;

  document.querySelectorAll(".diff-select").forEach((sel) => {
    sel.addEventListener("change", () => {
      localStorage.setItem(`sg_diff_${sel.dataset.id}`, sel.value);
      renderPlan(panel);
    });
  });
  document.getElementById("exam-date").addEventListener("change", (e) => {
    localStorage.setItem("sg_exam_date", e.target.value);
    renderPlan(panel);
  });
  document.getElementById("hours-day").addEventListener("change", (e) => {
    localStorage.setItem("sg_hours_day", e.target.value);
    renderPlan(panel);
  });
}

/* -------------------- TAB: SEARCH -------------------- */
function renderSearch(panel) {
  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>Search All Materials</strong></span>
      <input id="global-search" type="text" placeholder="Search lessons, glossary, and questions..." style="flex:1; min-width:220px;" />
    </div>
    <div id="search-results" class="page-block"><p class="muted">Type a keyword to search across lessons, glossary terms, formulas, quiz, viva, and important questions.</p></div>
  `;

  const runSearch = (query) => {
    const q = query.trim().toLowerCase();
    const out = document.getElementById("search-results");
    if (!q) {
      out.innerHTML = `<p class="muted">Type a keyword above.</p>`;
      return;
    }
    const hits = [];
    for (const l of getLectures()) {
      for (const line of (l.lesson || "").split("\n")) {
        if (line.toLowerCase().includes(q)) hits.push({ lec: l, tab: "guide", kind: "Lesson", text: line.trim() });
      }
      for (const t of l.glossary?.terms || []) {
        if (`${t.term} ${t.meaning}`.toLowerCase().includes(q)) {
          hits.push({ lec: l, tab: "glossary", kind: "Glossary", text: `${t.term}: ${t.meaning} [${t.src}]` });
        }
      }
      for (const f of l.glossary?.formulas || []) {
        if (`${f.name} ${f.formula} ${f.meaning}`.toLowerCase().includes(q)) {
          hits.push({ lec: l, tab: "glossary", kind: "Formula", text: `${f.name}: ${f.formula} — ${f.meaning} [${f.src}]` });
        }
      }
      for (const iq of l.important_questions || []) {
        if (`${iq.question} ${iq.model_answer}`.toLowerCase().includes(q)) {
          hits.push({ lec: l, tab: "important", kind: "Important Question", text: `${iq.question} [${iq.src}]` });
        }
      }
      for (const qq of l.quiz || []) {
        if (`${qq.question} ${qq.answer}`.toLowerCase().includes(q)) {
          hits.push({ lec: l, tab: "quiz", kind: "Quiz", text: `${qq.question} (${qq.answer}) [${qq.src}]` });
        }
      }
      for (const v of l.viva || []) {
        if (`${v.q} ${v.model_answer}`.toLowerCase().includes(q)) {
          hits.push({ lec: l, tab: "viva", kind: "Viva", text: `${v.q} [${v.src}]` });
        }
      }
    }

    out.innerHTML = hits.length
      ? hits
          .slice(0, 60)
          .map(
            (h) => `
          <div class="sub-block" style="margin-top:8px; padding-top:8px;">
            <div class="muted"><strong>${escapeHtml(getLectureTitle(h.lec))}</strong> · ${escapeHtml(h.kind)} <button class="plain jump-hit" data-lec="${escapeHtml(h.lec.id)}" data-tab="${escapeHtml(h.tab)}" type="button">Open</button></div>
            <div class="${["important", "quiz", "viva"].includes(h.tab) ? "q-text" : "a-text"}">${escapeHtml(h.text.slice(0, 260))}</div>
          </div>`
          )
          .join("")
      : `<p class="muted">No matches for "${escapeHtml(query)}".</p>`;

    document.querySelectorAll(".jump-hit").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.selectedLectureId = btn.dataset.lec;
        renderSidebarLectures();
        switchTab(btn.dataset.tab, true);
      });
    });
  };

  document.getElementById("global-search").addEventListener("input", (e) => runSearch(e.target.value));
}

/* -------------------- TAB: EXPORT -------------------- */
function renderExport(panel) {
  const ex = state.data.exports || {};
  panel.innerHTML = `
    <div class="toolbar"><span><strong>Export Full Study Book</strong></span></div>
    <div class="page-block">
      <div id="export-intro" class="typed"></div>
      <div class="actions-row">
        <button id="export-full-btn" class="plain" type="button">Build Full Study Guide PDF</button>
      </div>
      <div id="export-links" class="sub-block">
        ${ex.pdf ? `<div><a href="/build/guide.pdf" target="_blank">Open guide.pdf</a></div>` : ""}
        ${ex.html ? `<div><a href="/build/guide.html" target="_blank">Open guide.html</a></div>` : ""}
      </div>
    </div>
  `;
  typeInto(
    document.getElementById("export-intro"),
    "Combines all lessons, checklists, glossary, formulas, important questions, quiz bank, flashcards, and viva questions into one printable book.",
    { introLimit: 160 }
  );

  document.getElementById("export-full-btn").addEventListener("click", async () => {
    const btn = document.getElementById("export-full-btn");
    btn.disabled = true;
    btn.textContent = "Building...";
    try {
      const res = await fetch("/api/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ important_only: false }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${data.detail || "Export failed."}`);
      await loadData();
      renderExport(panel);
    } catch (err) {
      document.getElementById("export-links").innerHTML = errorBlockHtml(`Export failed: ${err.message}`, "retry-export");
      document.getElementById("retry-export").addEventListener("click", () => renderExport(panel));
    } finally {
      btn.disabled = false;
    }
  });
}

/* -------------------- TAB: SETTINGS -------------------- */
function renderSettings(panel) {
  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  const models = state.status.models || [];
  const modelOpts = models.length
    ? models
        .map((m) => `<option value="${escapeHtml(m)}" ${m === state.selectedModel ? "selected" : ""}>${escapeHtml(m)}</option>`)
        .join("")
    : `<option value="">Offline</option>`;
  const watcherActive = state.status?.auto_worker?.enabled !== false;
  const hideWelcome = localStorage.getItem("ln_hide_welcome") === "true";

  panel.innerHTML = `
    <div class="toolbar">
      <span><strong>Settings</strong></span>
      <span class="muted">Audio, appearance, and AI preferences</span>
    </div>
    <div class="page-block">
      <div class="section-heading" style="margin-top:0;">Sound Effects (All On by Default)</div>
      <div class="setting-row">
        <div>
          <strong>Typing Audio</strong>
          <div class="muted">Play soft typewriter key clicks while typing and compiling.</div>
        </div>
        <button id="set-key-sound" class="plain" type="button">${soundEnabled ? "On" : "Off"}</button>
      </div>
      <div class="setting-row">
        <div>
          <strong>Page Flip Sound</strong>
          <div class="muted">Play a page-turning sound when switching tabs.</div>
        </div>
        <button id="set-flip-sound" class="plain" type="button">${pageFlipEnabled ? "On" : "Off"}</button>
      </div>
      <div class="setting-row">
        <div>
          <strong>Book Drop Sound</strong>
          <div class="muted">Play a gentle book-drop sound when dropping a PDF to upload.</div>
        </div>
        <button id="set-drop-sound" class="plain" type="button">${bookDropEnabled ? "On" : "Off"}</button>
      </div>
      <div class="setting-row">
        <div>
          <strong>Study Timer Beep</strong>
          <div class="muted">Play an alert beep when Focus or Break timer finishes.</div>
        </div>
        <button id="set-pomo-beep" class="plain" type="button">${state.pomo.beep ? "On" : "Off"}</button>
      </div>

      <div class="section-heading">Reading &amp; Theme</div>
      <div class="setting-row">
        <div>
          <strong>Paper Theme</strong>
          <div class="muted">Switch between warm daytime paper and Night Paper dark mode.</div>
        </div>
        <button id="set-theme-btn" class="plain" type="button">${isDark ? "Night Paper" : "Warm Paper"}</button>
      </div>
      <div class="setting-row">
        <div>
          <strong>Typing Animation Speed</strong>
          <div class="muted">Choose whether lessons type out the intro, full text, or appear instantly.</div>
        </div>
        <div class="actions-row" style="margin-top:0;">
          <select id="set-typing-mode">
            <option value="intro" ${state.typingMode === "intro" ? "selected" : ""}>Intro Only</option>
            <option value="full" ${state.typingMode === "full" ? "selected" : ""}>Full Text</option>
            <option value="off" ${state.typingMode === "off" ? "selected" : ""}>Instant (Off)</option>
          </select>
          <button id="set-skip-typing" class="plain" type="button">Skip Active Typing</button>
        </div>
      </div>

      <div class="section-heading">AI Model &amp; Automation</div>
      <div class="setting-row">
        <div>
          <strong>Local AI Model</strong>
          <div class="muted">Fast Qwen (0.5B) compiles in seconds; 9B is slower and detailed.</div>
        </div>
        <select id="model-select" aria-label="Select AI model">${modelOpts}</select>
      </div>
      <div class="setting-row">
        <div>
          <strong>Auto-Process Uploads</strong>
          <div class="muted">Automatically compile Quiz, Viva, and Questions after uploading files.</div>
        </div>
        <button id="set-auto-proc" class="plain" type="button">${state.autoProcessAfterUpload ? "On" : "Off"}</button>
      </div>
      <div class="setting-row">
        <div>
          <strong>Folder Watcher (raw/)</strong>
          <div class="muted">Automatically watch raw/ folder for newly added files.</div>
        </div>
        <button id="set-watcher-btn" class="plain" type="button">${watcherActive ? "Active" : "Paused"}</button>
      </div>

      <div class="section-heading">Beginner Help Guide</div>
      <div class="setting-row">
        <div>
          <strong>Welcome Pop-Up</strong>
          <div class="muted">Status: ${hideWelcome ? "Hidden on startup" : "Shows on startup"}</div>
        </div>
        <div class="actions-row" style="margin-top:0;">
          <button id="set-open-welcome" class="plain" type="button">Open Welcome Guide</button>
          ${hideWelcome ? `<button id="set-reset-welcome" class="plain" type="button">Show on Next Visit</button>` : ""}
        </div>
      </div>
    </div>
  `;

  document.getElementById("set-key-sound").addEventListener("click", () => {
    soundEnabled = !soundEnabled;
    localStorage.setItem("ln_key_sound", String(soundEnabled));
    if (soundEnabled) playKeyClick();
    renderSettings(panel);
  });
  document.getElementById("set-flip-sound").addEventListener("click", () => {
    pageFlipEnabled = !pageFlipEnabled;
    localStorage.setItem("ln_flip_sound", String(pageFlipEnabled));
    if (pageFlipEnabled) playPageFlip();
    renderSettings(panel);
  });
  document.getElementById("set-drop-sound").addEventListener("click", () => {
    bookDropEnabled = !bookDropEnabled;
    localStorage.setItem("ln_drop_sound", String(bookDropEnabled));
    if (bookDropEnabled) playBookDrop();
    renderSettings(panel);
  });
  document.getElementById("set-pomo-beep").addEventListener("click", () => {
    state.pomo.beep = !state.pomo.beep;
    if (state.pomo.beep) playBeep(520, 0.08, 0.03);
    renderSettings(panel);
  });
  document.getElementById("set-theme-btn").addEventListener("click", () => {
    const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
    localStorage.setItem("sg_theme", next);
    applyTheme(next);
    renderSettings(panel);
  });
  document.getElementById("set-typing-mode").addEventListener("change", (e) => {
    state.typingMode = e.target.value || "intro";
    localStorage.setItem("sg_typing_mode", state.typingMode);
    updateTypingModeBtn();
  });
  document.getElementById("set-skip-typing").addEventListener("click", () => {
    skipTyping = true;
  });
  const modelSelEl = document.getElementById("model-select");
  if (modelSelEl) {
    modelSelEl.addEventListener("change", (e) => {
      state.selectedModel = e.target.value;
      localStorage.setItem("ln_model_v2", state.selectedModel);
      const stEl = document.getElementById("ollama-status");
      if (stEl) stEl.textContent = `Engine: Ready (${state.selectedModel || "Qwen"})`;
    });
  }
  const autoProcBtn = document.getElementById("set-auto-proc");
  if (autoProcBtn) {
    autoProcBtn.addEventListener("click", () => {
      state.autoProcessAfterUpload = !state.autoProcessAfterUpload;
      localStorage.setItem("ln_auto_process", String(state.autoProcessAfterUpload));
      renderSettings(panel);
    });
  }
  const watcherSetBtn = document.getElementById("set-watcher-btn");
  if (watcherSetBtn) {
    watcherSetBtn.addEventListener("click", async () => {
      const next = !(state.status?.auto_worker?.enabled !== false);
      try {
        await fetch("/api/auto-worker", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ enabled: next }),
        });
        await loadData();
        renderSettings(panel);
      } catch {
        // Ignore
      }
    });
  }
  document.getElementById("set-open-welcome").addEventListener("click", () => openWelcomeModal(true));
  const resetWelcome = document.getElementById("set-reset-welcome");
  if (resetWelcome) {
    resetWelcome.addEventListener("click", () => {
      localStorage.removeItem("ln_hide_welcome");
      renderSettings(panel);
    });
  }
}

/* -------------------- WELCOME POP-UP & NAVIGATION -------------------- */
function openWelcomeModal(forceShow = false) {
  if (!forceShow && localStorage.getItem("ln_hide_welcome") === "true") return;
  const modal = document.getElementById("welcome-modal");
  const cb = document.getElementById("welcome-dont-show");
  if (!modal) return;
  if (cb) cb.checked = localStorage.getItem("ln_hide_welcome") === "true";
  modal.classList.remove("hidden");
}

function closeWelcomeModal(targetTab = null) {
  const modal = document.getElementById("welcome-modal");
  const cb = document.getElementById("welcome-dont-show");
  if (cb) {
    if (cb.checked) localStorage.setItem("ln_hide_welcome", "true");
    else localStorage.removeItem("ln_hide_welcome");
  }
  if (modal) modal.classList.add("hidden");
  if (targetTab) switchTab(targetTab);
}

/* -------------------- BOOTSTRAP -------------------- */
function switchTab(nextTab, playSound = true) {
  const changed = state.activeTab !== nextTab;
  if (changed && state.activeJob && (state.activeJob.status === "done" || state.activeJob.status === "cancelled")) {
    state.activeJob = null;
    if (jobDismissTimer) {
      clearTimeout(jobDismissTimer);
      jobDismissTimer = null;
    }
    jobDismissScheduledId = null;
  }
  state.activeTab = nextTab;
  closeMobileSidebar();
  if (changed && playSound) playPageFlip();
  renderCurrentTab();
}

function renderCurrentTab() {
  document.querySelectorAll('nav button[role="tab"]').forEach((btn) => {
    btn.setAttribute("aria-selected", String(btn.dataset.tab === state.activeTab));
  });
  const panel = document.getElementById("panel");
  const map = {
    guide: renderGuide,
    upload: renderUpload,
    checklist: renderChecklist,
    cards: renderCards,
    viva: renderViva,
    quiz: renderQuiz,
    important: renderImportant,
    mock: renderMock,
    weak: renderWeakSpots,
    glossary: renderGlossary,
    concept: renderConcept,
    explain: renderExplain,
    listen: renderListen,
    plan: renderPlan,
    search: renderSearch,
    export: renderExport,
    settings: renderSettings,
  };
  (map[state.activeTab] || renderGuide)(panel);
}

async function loadData() {
  try {
    const [dataRes, statusRes, jobsRes] = await Promise.allSettled([fetch("/api/data"), fetch("/health"), fetch("/jobs")]);
    if (dataRes.status !== "fulfilled" || !dataRes.value.ok) throw new Error("Not local server");
    const ctype = dataRes.value.headers.get("content-type") || "";
    if (!ctype.includes("json")) throw new Error("Not local server");
    const parsedData = await dataRes.value.json();
    if (!parsedData || !Array.isArray(parsedData.lectures)) throw new Error("Invalid local payload");
    state.data = parsedData;
    state.status =
      statusRes.status === "fulfilled" && statusRes.value.ok
        ? await statusRes.value.json()
        : { ok: false, ollama: "unavailable", models: [], power: { on_battery: false } };
    try {
      if (jobsRes.status === "fulfilled" && jobsRes.value.ok) {
        const jobsPayload = await jobsRes.value.json();
        const running = (jobsPayload.jobs || []).find((j) => j.status === "running");
        if (running && (!state.activeJob || state.activeJob.id !== running.id)) {
          state.activeJob = running;
          watchJob(running.id);
        }
      }
    } catch {
      // Ignore
    }
  } catch {
    state.data = { lectures: [], audio: [], progress: loadLocalProgress(), exports: { pdf: false, html: false } };
    state.status = { ok: false, ollama: "server_offline", default_model: "", models: [], power: { on_battery: false }, auto_worker: { enabled: false } };
  }

  const statusEl = document.getElementById("ollama-status");
  const modelSel = document.getElementById("model-select");
  if (state.status?.ollama === "running") {
    const models = state.status.models || [];
    if (!state.selectedModel || !models.includes(state.selectedModel)) {
      state.selectedModel = state.status.default_model || models[0] || "";
    }
    if (statusEl) {
      statusEl.textContent = `Engine: Ready (${state.selectedModel || "Qwen"})`;
      statusEl.className = "meta status-ready";
    }
    if (modelSel) {
      modelSel.innerHTML = models.length
        ? models.map((m) => `<option value="${escapeHtml(m)}" ${m === state.selectedModel ? "selected" : ""}>${escapeHtml(m)}</option>`).join("")
        : `<option value="">(None)</option>`;
    }
  } else if (state.status?.ollama === "server_offline") {
    if (statusEl) {
      statusEl.textContent = "Server Stopped (Offline View)";
      statusEl.className = "meta status-offline";
    }
    if (modelSel) modelSel.innerHTML = `<option value="">Server Stopped</option>`;
  } else {
    if (statusEl) {
      statusEl.textContent = "Engine: Offline";
      statusEl.className = "meta status-offline";
    }
    if (modelSel) modelSel.innerHTML = `<option value="">Offline</option>`;
  }

  if (!state.selectedLectureId && Array.isArray(state.data?.lectures) && state.data.lectures.length) {
    state.selectedLectureId = state.data.lectures[0].id;
  }
  renderBatteryWarning();
  renderSidebarLectures();
}

const tabButtons = Array.from(document.querySelectorAll('nav button[role="tab"]'));
tabButtons.forEach((btn, idx) => {
  btn.addEventListener("click", () => switchTab(btn.dataset.tab, true));
  btn.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      tabButtons[(idx + 1) % tabButtons.length].focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      tabButtons[(idx - 1 + tabButtons.length) % tabButtons.length].focus();
    }
  });
});

document.getElementById("menu-toggle").addEventListener("click", (e) => {
  const isOpen = document.getElementById("sidebar").classList.toggle("open");
  e.target.setAttribute("aria-expanded", String(isOpen));
});
document.getElementById("pomo-toggle").addEventListener("click", togglePomo);
document.getElementById("pomo-reset").addEventListener("click", resetPomo);
document.getElementById("open-welcome-btn").addEventListener("click", () => openWelcomeModal(true));

let deferredInstallPrompt = null;
const installAppBtn = document.getElementById("install-app-btn");
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  if (installAppBtn) installAppBtn.classList.remove("hidden");
});
window.addEventListener("appinstalled", () => {
  deferredInstallPrompt = null;
  if (installAppBtn) installAppBtn.classList.add("hidden");
});
if (installAppBtn) {
  installAppBtn.addEventListener("click", async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice.catch(() => {});
    deferredInstallPrompt = null;
    installAppBtn.classList.add("hidden");
  });
}
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
document.getElementById("open-settings-btn").addEventListener("click", () => switchTab("settings", true));
document.getElementById("welcome-x-btn").addEventListener("click", () => closeWelcomeModal());
document.getElementById("welcome-close-btn").addEventListener("click", () => closeWelcomeModal());
document.getElementById("welcome-upload-btn").addEventListener("click", () => closeWelcomeModal("upload"));

if (navigator.getBattery) {
  navigator.getBattery().then((batt) => {
    state.browserBattery = batt;
    renderBatteryWarning();
    batt.addEventListener("chargingchange", renderBatteryWarning);
    batt.addEventListener("levelchange", renderBatteryWarning);
  }).catch(() => {});
}

async function checkForBackgroundJobs() {
  if (state.activeJob && state.activeJob.status === "running") return;
  try {
    const res = await fetch("/jobs");
    if (!res.ok) return;
    if (state.status?.ollama === "server_offline") {
      await loadData();
      renderCurrentTab();
      return;
    }
    const data = await res.json();
    const running = (data.jobs || []).find((j) => j.status === "running");
    if (running && (!state.activeJob || state.activeJob.id !== running.id)) {
      state.activeJob = running;
      watchJob(running.id);
      if (state.activeTab === "upload") updateJobUI();
    }
  } catch {
    // Ignore
  }
}

(async () => {
  initTheme();
  updateTypingModeBtn();
  renderPomo();
  try {
    await loadData();
  } catch {
    state.data = state.data || { lectures: [], audio: [], progress: {}, exports: { pdf: false, html: false } };
  }
  if (!Array.isArray(state.data?.lectures) || !state.data.lectures.length) state.activeTab = "upload";
  renderCurrentTab();
  openWelcomeModal(false);
  setInterval(checkForBackgroundJobs, 4000);
})();
