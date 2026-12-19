"""Local FastAPI server for Study Guide Builder (offline, Ollama-backed)."""

import asyncio
from collections import deque
from contextlib import asynccontextmanager
import json
import pathlib
import re
import shutil
import subprocess
import threading
import time
import traceback
import uuid
from typing import Optional

from fastapi import FastAPI, File, Form, HTTPException, Query, Response, UploadFile
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from build_pdf import build as build_export, build_exam_paper
from ingest import ingest_lecture
from teach import (
    ALL_FEATURES,
    _parse_json_dict,
    ask as ollama_ask,
    ask_json as ollama_ask_json,
    generate_for_lecture,
    get_installed_models,
    resolve_model,
)

BASE_DIR = pathlib.Path(__file__).resolve().parent
RAW_DIR = BASE_DIR / "raw"
WORK_DIR = BASE_DIR / "work"
TEXT_DIR = WORK_DIR / "text"
LESSONS_DIR = WORK_DIR / "lessons"
CHECKLISTS_DIR = WORK_DIR / "checklists"
CARDS_DIR = WORK_DIR / "cards"
VIVA_DIR = WORK_DIR / "viva"
QUIZ_DIR = WORK_DIR / "quiz"
IMPORTANT_DIR = WORK_DIR / "important_questions"
GLOSSARY_DIR = WORK_DIR / "glossary"
CONCEPT_DIR = WORK_DIR / "concept_map"
PROGRESS_FILE = WORK_DIR / "progress.json"
APP_DIR = BASE_DIR / "app"
AUDIO_DIR = APP_DIR / "audio"
BUILD_DIR = BASE_DIR / "build"

ALLOWED_EXTENSIONS = {".pdf", ".ppt", ".pptx", ".png", ".jpg", ".jpeg", ".webp", ".txt", ".md"}

DECONSTRUCT_PROMPT = """Teach this topic in 4 stages. Use only the source.

STAGE 1, SMASH IT: break the topic into its smallest pieces. List each piece.
STAGE 2, EXPLAIN EACH PIECE: one piece at a time, plain words, one example each.
STAGE 3, REBUILD: put the pieces back together one at a time. After each
         addition, say what the topic can do now that it could not before.
STAGE 4, TEST ME: ask me 3 questions. Wait. Do not give answers yet.

SOURCE:
{chunk_text}"""

VIVA_GRADE_PROMPT = """You are a fair, friendly examiner. Compare the student's answer with the model
answer and source. Reply ONLY with JSON:
{{"score":0,"got_right":"","missed":"","one_followup":""}}
Be specific. score must be an integer 0-10. Never reveal the full model answer unless score >= 8.

QUESTION: {question}
MODEL ANSWER: {model_answer}
SOURCE: {source_text}
STUDENT ANSWER: {student_answer}"""

MOCK_GRADE_PROMPT = """You are a strict, fair exam grader. Grade the student's answer against the model answer and marking points.
Reply ONLY with JSON:
{{"marks_awarded":0,"max_marks":{max_marks},"feedback":"","missed":""}}
marks_awarded must be a number between 0 and {max_marks}.

QUESTION ({max_marks} marks): {question}
MODEL ANSWER: {model_answer}
MARKING POINTS: {marking_points}
STUDENT ANSWER: {student_answer}"""

AUTO_STATE_FILE = WORK_DIR / ".auto_state.json"
EXAM_PACK_FEATURES = ["quiz", "viva", "important_questions"]
FAST_AUTO_CHUNKS = 2

JOBS: dict[str, dict] = {}
JOB_EVENTS: dict[str, threading.Event] = {}
JOB_ABORTS: dict[str, object] = {}
JOBS_LOCK = threading.Lock()
AUTO_QUEUE: deque[dict] = deque()
AUTO_WORKER = {"enabled": True, "watching": False, "last_scan": None}
_WATCHER_STOP = threading.Event()


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    """Start the offline raw/ folder watcher and background AI queue worker."""
    _seed_initial_auto_state()
    _WATCHER_STOP.clear()
    AUTO_WORKER["watching"] = True
    threading.Thread(target=_auto_worker_loop, daemon=True).start()
    try:
        yield
    finally:
        _WATCHER_STOP.set()
        AUTO_WORKER["watching"] = False


app = FastAPI(title="LearnNest", lifespan=_lifespan)


def _get_power_status() -> dict:
    """Check macOS AC vs Battery power using pmset -g batt."""
    if not shutil.which("pmset"):
        return {"on_battery": False, "percent": None, "source": "unknown"}
    try:
        out = subprocess.check_output(["pmset", "-g", "batt"], text=True, timeout=2)
        on_battery = "Battery Power" in out
        m = re.search(r"(\d+)%", out)
        pct = int(m.group(1)) if m else None
        return {
            "on_battery": on_battery,
            "percent": pct,
            "source": "Battery Power" if on_battery else "AC Power",
        }
    except Exception:
        return {"on_battery": False, "percent": None, "source": "unknown"}


class AskBody(BaseModel):
    prompt: str
    json_mode: bool = False
    model: Optional[str] = None
    think: bool = False


class ExplainBody(BaseModel):
    lecture: str
    chunk_index: int = 0
    topic: Optional[str] = None
    model: Optional[str] = None


class VivaGradeBody(BaseModel):
    lecture: str
    question: str
    model_answer: str
    student_answer: str
    src: str = ""
    model: Optional[str] = None


class MockAnswerItem(BaseModel):
    question: str
    model_answer: str
    marking_points: list[str] = []
    max_marks: int = 5
    student_answer: str = ""
    src: str = ""


class MockGradeBody(BaseModel):
    answers: list[MockAnswerItem]
    model: Optional[str] = None


class ProcessBody(BaseModel):
    lectures: list[str] = []
    all: bool = False
    model: Optional[str] = None
    only: Optional[list[str]] = None
    skip_check: bool = False
    fast_auto: bool = False
    max_chunks: Optional[int] = None
    chunk_start: int = 1
    append: bool = False
    continue_rest: Optional[bool] = None


class AutoWorkerBody(BaseModel):
    enabled: bool


class TtsExportBody(BaseModel):
    lecture: str
    source: str = "pdf"
    rate: int = 175


class ExportBody(BaseModel):
    important_only: bool = False


class PaperQuestionItem(BaseModel):
    question: str
    model_answer: str = ""
    marking_points: list[str] = []
    max_marks: int = 5
    src: str = ""


class ExportPaperBody(BaseModel):
    title: str = "Mock Examination Paper"
    questions: list[PaperQuestionItem]
    total_marks: int = 20
    minutes: int = 20
    include_answers: bool = False


def _sanitize_segment(seg: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "_", seg.strip()).strip(".")
    return cleaned or "item"


def _sanitize_lecture_name(name: str, fallback: str = "lecture") -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "_", name.strip()).strip(".")
    return cleaned or fallback


def _sanitize_rel_path(raw_path: str) -> Optional[list[str]]:
    """Normalize a client-supplied relative path; reject traversal, absolute paths, and hidden segments."""
    norm = raw_path.replace("\\", "/").strip()
    if not norm or norm.startswith("/") or re.match(r"^[a-zA-Z]:", norm):
        return None
    parts = [p for p in norm.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." or p.startswith(".") for p in parts):
        return None
    return parts


def _unique_dest(path: pathlib.Path) -> pathlib.Path:
    """Never overwrite silently: append _1, _2 before suffix when file exists."""
    if not path.exists():
        return path
    stem = path.stem
    suffix = path.suffix
    parent = path.parent
    counter = 1
    while True:
        candidate = parent / f"{stem}_{counter}{suffix}"
        if not candidate.exists():
            return candidate
        counter += 1


def _append_job_log(job_id: str, msg: str, percent: Optional[int] = None) -> None:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return
        job["log"].append(msg)
        job["log"] = job["log"][-150:]
        job["elapsed_s"] = round(time.perf_counter() - job.get("started_at", time.perf_counter()), 1)
        if percent is not None and job.get("status") == "running":
            job["percent"] = max(0, min(100, percent))


def _update_job_progress(job_id: str, idx: int, total: int, info: dict) -> None:
    base_pct = int((idx / total) * 90)
    span = max(1, int(90 / total) - 8)
    done_steps = info.get("done_steps", 0)
    total_steps = max(1, info.get("total_steps", 1))
    pct = min(92, base_pct + 5 + int((done_steps / total_steps) * span))
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job or job.get("status") != "running":
            return
        job["step_name"] = info.get("step_name", job.get("step_name", ""))
        job["chunk_label"] = info.get("chunk_label", job.get("chunk_label", ""))
        job["tokens_generated"] = info.get("tokens_generated", 0)
        job["live_tps"] = info.get("live_tps", 0.0)
        job["eta_s"] = info.get("eta_seconds")
        job["elapsed_s"] = round(time.perf_counter() - job.get("started_at", time.perf_counter()), 1)
        job["percent"] = max(job.get("percent", 0), pct)


def _lecture_raw_sig(lec_dir: pathlib.Path) -> list[list]:
    """Return sorted file metadata signature for non-hidden supported files in raw/<lecture>/."""
    if not lec_dir.is_dir():
        return []
    sig = []
    for p in sorted(lec_dir.rglob("*")):
        if not p.is_file() or p.name.startswith("."):
            continue
        if p.suffix.lower() not in ALLOWED_EXTENSIONS:
            continue
        try:
            st = p.stat()
            sig.append([p.relative_to(lec_dir).as_posix(), st.st_size, int(st.st_mtime)])
        except OSError:
            continue
    return sig


def _load_auto_state() -> dict:
    if not AUTO_STATE_FILE.exists():
        return {}
    try:
        data = json.loads(AUTO_STATE_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_auto_state(state: dict) -> None:
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    AUTO_STATE_FILE.write_text(json.dumps(state, indent=2, ensure_ascii=False), encoding="utf-8")


def _record_lecture_signatures(lectures: list[str]) -> None:
    with JOBS_LOCK:
        state = _load_auto_state()
        for lec in lectures:
            sig = _lecture_raw_sig(RAW_DIR / lec)
            if sig:
                state[lec] = {"signature": sig, "updated_at": round(time.time(), 1)}
        _save_auto_state(state)


def _has_exam_pack(lec: str) -> bool:
    for d in (QUIZ_DIR, VIVA_DIR, IMPORTANT_DIR):
        p = d / f"{lec}.json"
        if not p.exists() or p.stat().st_size < 10:
            return False
    return True


def _seed_initial_auto_state() -> None:
    """Record already-populated lectures at boot so only new/changed raw files auto-trigger."""
    if not RAW_DIR.is_dir():
        return
    with JOBS_LOCK:
        state = _load_auto_state()
        changed = False
        for lec_dir in sorted(RAW_DIR.iterdir()):
            if not lec_dir.is_dir() or lec_dir.name.startswith((".", "_")):
                continue
            lec = lec_dir.name
            if lec in state:
                continue
            sig = _lecture_raw_sig(lec_dir)
            if sig and _has_exam_pack(lec):
                state[lec] = {"signature": sig, "updated_at": round(time.time(), 1)}
                changed = True
        if changed:
            _save_auto_state(state)


def _enqueue_auto_task_locked(task: dict) -> bool:
    """Append a task to AUTO_QUEUE if not already running or queued with same parameters."""
    lecs = tuple(task.get("lectures") or [])
    cstart = task.get("chunk_start", 1)
    only_key = tuple(sorted(task.get("only") or []))
    for q in AUTO_QUEUE:
        if tuple(q.get("lectures") or []) == lecs and q.get("chunk_start", 1) == cstart and tuple(sorted(q.get("only") or [])) == only_key:
            return False
    for job in JOBS.values():
        if job.get("status") == "running" and tuple(job.get("lectures") or []) == lecs and job.get("chunk_start", 1) == cstart:
            return False
    AUTO_QUEUE.append(task)
    return True


def _launch_job_locked(
    lectures: list[str],
    model: Optional[str] = None,
    only: Optional[list[str]] = None,
    skip_check: bool = False,
    max_chunks: Optional[int] = None,
    chunk_start: int = 1,
    append: bool = False,
    continue_rest: bool = False,
    auto_triggered: bool = False,
) -> str:
    job_id = uuid.uuid4().hex[:8]
    cancel_ev = threading.Event()
    JOB_EVENTS[job_id] = cancel_ev
    JOBS[job_id] = {
        "id": job_id,
        "lectures": lectures,
        "only": only,
        "chunk_start": chunk_start,
        "max_chunks": max_chunks,
        "auto": auto_triggered,
        "status": "running",
        "percent": 0,
        "step_name": "Queued",
        "chunk_label": "Auto-preparing..." if auto_triggered else "Preparing job...",
        "started_at": time.perf_counter(),
        "elapsed_s": 0.0,
        "eta_s": None,
        "log": [],
        "errors": {},
    }
    thread = threading.Thread(
        target=_run_batch_job,
        args=(job_id, lectures, model, only, skip_check, max_chunks, chunk_start, append, continue_rest, auto_triggered),
        daemon=True,
    )
    thread.start()
    return job_id


def _auto_worker_loop() -> None:
    """Poll raw/ for new or updated files and drain AUTO_QUEUE one job at a time."""
    while not _WATCHER_STOP.wait(2.5):
        try:
            AUTO_WORKER["last_scan"] = round(time.time(), 1)
            if AUTO_WORKER["enabled"] and RAW_DIR.is_dir():
                with JOBS_LOCK:
                    state = _load_auto_state()
                    state_changed = False
                    for lec_dir in sorted(RAW_DIR.iterdir()):
                        if not lec_dir.is_dir() or lec_dir.name.startswith((".", "_")):
                            continue
                        lec = lec_dir.name
                        sig = _lecture_raw_sig(lec_dir)
                        if not sig:
                            continue
                        prev_sig = state.get(lec, {}).get("signature")
                        if sig != prev_sig:
                            state[lec] = {"signature": sig, "updated_at": round(time.time(), 1)}
                            state_changed = True
                            _enqueue_auto_task_locked(
                                {
                                    "lectures": [lec],
                                    "model": None,
                                    "only": list(EXAM_PACK_FEATURES),
                                    "skip_check": False,
                                    "max_chunks": FAST_AUTO_CHUNKS,
                                    "chunk_start": 1,
                                    "append": False,
                                    "continue_rest": True,
                                    "auto_triggered": True,
                                }
                            )
                    if state_changed:
                        _save_auto_state(state)

            with JOBS_LOCK:
                any_running = any(j.get("status") == "running" for j in JOBS.values())
                if not any_running and AUTO_QUEUE:
                    next_task = AUTO_QUEUE.popleft()
                    _launch_job_locked(**next_task)
        except Exception:
            traceback.print_exc()


def _run_batch_job(
    job_id: str,
    lectures: list[str],
    model: Optional[str],
    only: Optional[list[str]],
    skip_check: bool,
    max_chunks: Optional[int] = None,
    chunk_start: int = 1,
    append: bool = False,
    continue_rest: bool = False,
    auto_triggered: bool = False,
) -> None:
    cancel_ev = JOB_EVENTS[job_id]
    chosen_model = resolve_model(model)
    total = max(1, len(lectures))
    errors: dict[str, str] = {}
    _record_lecture_signatures(lectures)

    mode_tag = "auto-worker" if auto_triggered else "manual"
    slice_tag = f" (fast first {max_chunks} chunk(s))" if max_chunks else (f" (continuing from part {chunk_start})" if chunk_start > 1 else "")
    _append_job_log(job_id, f"Starting {mode_tag} job {job_id} for {len(lectures)} lecture(s) using {chosen_model}{slice_tag}.", 2)
    t_job = time.perf_counter()

    for idx, lec in enumerate(lectures):
        if cancel_ev.is_set():
            with JOBS_LOCK:
                JOBS[job_id]["status"] = "cancelled"
                JOBS[job_id]["step_name"] = "Cancelled"
            _append_job_log(job_id, "Job cancelled by user.")
            return

        base_pct = int((idx / total) * 90)
        raw_dir = RAW_DIR / lec
        json_path = TEXT_DIR / f"{lec}.json"

        try:
            if raw_dir.is_dir() and chunk_start == 1:
                with JOBS_LOCK:
                    JOBS[job_id]["step_name"] = "Ingesting files"
                    JOBS[job_id]["chunk_label"] = f"Reading files in {lec}"
                _append_job_log(job_id, f"[{lec}] Step 1/3: Ingesting files...", base_pct + 3)
                units = ingest_lecture(raw_dir)
                _append_job_log(job_id, f"[{lec}] Extracted {len(units)} unit(s).")
            if not json_path.exists():
                raise FileNotFoundError(f"No extracted text found for {lec}.")

            if cancel_ev.is_set():
                with JOBS_LOCK:
                    JOBS[job_id]["status"] = "cancelled"
                    JOBS[job_id]["step_name"] = "Cancelled"
                _append_job_log(job_id, "Job cancelled by user.")
                return

            _append_job_log(job_id, f"[{lec}] Step 2/3: Generating study materials...", base_pct + 8)
            only_set = set(only) if only else set(ALL_FEATURES)
            gen_info = generate_for_lecture(
                json_path,
                lesson_model=chosen_model,
                extras_model=chosen_model,
                run_check=not skip_check,
                only=only_set,
                log_fn=lambda m: _append_job_log(job_id, m),
                cancel_check=cancel_ev.is_set,
                progress_fn=lambda info, i=idx: _update_job_progress(job_id, i, total, info),
                max_chunks=max_chunks,
                chunk_start=chunk_start,
                append=append,
                register_abort=lambda fn, jid=job_id: JOB_ABORTS.__setitem__(jid, fn),
            )
            if continue_rest and gen_info.get("remaining_chunks", 0) > 0 and not cancel_ev.is_set():
                next_start = gen_info["processed_end"] + 1
                with JOBS_LOCK:
                    _enqueue_auto_task_locked(
                        {
                            "lectures": [lec],
                            "model": model,
                            "only": list(only) if only else list(ALL_FEATURES),
                            "skip_check": skip_check,
                            "max_chunks": None,
                            "chunk_start": next_start,
                            "append": True,
                            "continue_rest": False,
                            "auto_triggered": True,
                        }
                    )
                _append_job_log(
                    job_id,
                    f"[{lec}] Fast pack ready (parts {gen_info['processed_start']}-{gen_info['processed_end']}/{gen_info['total_chunks']}). Queued remaining {gen_info['remaining_chunks']} part(s) in background.",
                )
        except Exception as exc:
            traceback.print_exc()
            errors[lec] = str(exc)
            _append_job_log(job_id, f"[{lec}] Error (continuing remaining lectures): {exc}")
            continue

        _append_job_log(job_id, f"[{lec}] Completed.", int(((idx + 1) / total) * 90))

    if cancel_ev.is_set():
        with JOBS_LOCK:
            JOBS[job_id]["status"] = "cancelled"
            JOBS[job_id]["step_name"] = "Cancelled"
        _append_job_log(job_id, "Job cancelled before PDF export.")
        return

    try:
        with JOBS_LOCK:
            JOBS[job_id]["step_name"] = "Building PDF"
            JOBS[job_id]["chunk_label"] = "Exporting guide.html and guide.pdf"
        _append_job_log(job_id, "Step 3/3: Building printable guide.html and guide.pdf...", 94)
        build_export(important_only=False)
    except Exception as exc:
        traceback.print_exc()
        _append_job_log(job_id, f"[pdf] Warning: {exc}")

    elapsed = round(time.perf_counter() - t_job, 1)
    with JOBS_LOCK:
        JOB_ABORTS.pop(job_id, None)
        if JOBS[job_id].get("status") == "cancelled":
            return
        JOBS[job_id]["errors"] = errors
        JOBS[job_id]["percent"] = 100
        JOBS[job_id]["elapsed_s"] = elapsed
        JOBS[job_id]["eta_s"] = 0
        JOBS[job_id]["step_name"] = "Done"
        JOBS[job_id]["chunk_label"] = "Finished"
        JOBS[job_id]["status"] = "done" if not errors or len(errors) < len(lectures) else "error"
    _append_job_log(job_id, f"Finished in {elapsed:.1f}s ({len(lectures) - len(errors)}/{len(lectures)} succeeded).", 100)


@app.get("/favicon.ico", include_in_schema=False)
def favicon_ico():
    """Return 204 so browsers requesting /favicon.ico never log a 404."""
    return Response(status_code=204)


@app.get("/health")
@app.get("/api/status")
def status():
    """Return Ollama connection state, dynamically discovered models, battery power, and auto-worker info."""
    power = _get_power_status()
    auto_info = {"enabled": AUTO_WORKER["enabled"], "watching": AUTO_WORKER["watching"], "queued_count": len(AUTO_QUEUE)}
    models = get_installed_models()
    if models:
        return {"ok": True, "ollama": "running", "default_model": resolve_model(), "models": models, "power": power, "auto_worker": auto_info}
    try:
        import ollama

        ollama.list()
        return {"ok": True, "ollama": "running", "default_model": "", "models": [], "power": power, "auto_worker": auto_info}
    except Exception as exc:
        return {"ok": False, "ollama": "unavailable", "default_model": "", "models": [], "power": power, "auto_worker": auto_info, "error": str(exc)}


@app.get("/api/auto-worker")
def get_auto_worker():
    """Return folder-watcher / background AI queue state."""
    with JOBS_LOCK:
        return {
            "enabled": AUTO_WORKER["enabled"],
            "watching": AUTO_WORKER["watching"],
            "last_scan": AUTO_WORKER["last_scan"],
            "queued": [{"lectures": q.get("lectures"), "only": q.get("only"), "chunk_start": q.get("chunk_start", 1)} for q in AUTO_QUEUE],
        }


@app.post("/api/auto-worker")
def set_auto_worker(body: AutoWorkerBody):
    """Enable or pause automatic raw/ folder watching and background queuing."""
    AUTO_WORKER["enabled"] = bool(body.enabled)
    return {"enabled": AUTO_WORKER["enabled"], "watching": AUTO_WORKER["watching"]}


@app.get("/api/data")
def get_data():
    """Return all lectures (including raw-only uploads) and generated study features."""
    for d in (
        RAW_DIR,
        TEXT_DIR,
        LESSONS_DIR,
        CHECKLISTS_DIR,
        CARDS_DIR,
        VIVA_DIR,
        QUIZ_DIR,
        IMPORTANT_DIR,
        GLOSSARY_DIR,
        CONCEPT_DIR,
        AUDIO_DIR,
        BUILD_DIR,
    ):
        d.mkdir(parents=True, exist_ok=True)

    stems: set[str] = {p.name for p in RAW_DIR.iterdir() if p.is_dir() and not p.name.startswith(".")}
    for d in (TEXT_DIR, LESSONS_DIR, CHECKLISTS_DIR, CARDS_DIR, VIVA_DIR, QUIZ_DIR, IMPORTANT_DIR, GLOSSARY_DIR, CONCEPT_DIR):
        for p in d.iterdir():
            if not p.is_file() or p.name.startswith(".") or p.name.endswith(".check.md"):
                continue
            stems.add(p.stem)

    lectures = []
    for stem in sorted(stems):
        units = json.loads((TEXT_DIR / f"{stem}.json").read_text(encoding="utf-8")) if (TEXT_DIR / f"{stem}.json").exists() else []
        lesson_md = (LESSONS_DIR / f"{stem}.md").read_text(encoding="utf-8") if (LESSONS_DIR / f"{stem}.md").exists() else ""
        check_md = (LESSONS_DIR / f"{stem}.check.md").read_text(encoding="utf-8") if (LESSONS_DIR / f"{stem}.check.md").exists() else ""
        checklist_md = (CHECKLISTS_DIR / f"{stem}.md").read_text(encoding="utf-8") if (CHECKLISTS_DIR / f"{stem}.md").exists() else ""
        cards = json.loads((CARDS_DIR / f"{stem}.json").read_text(encoding="utf-8")).get("cards", []) if (CARDS_DIR / f"{stem}.json").exists() else []
        viva = json.loads((VIVA_DIR / f"{stem}.json").read_text(encoding="utf-8")).get("viva", []) if (VIVA_DIR / f"{stem}.json").exists() else []
        quiz = json.loads((QUIZ_DIR / f"{stem}.json").read_text(encoding="utf-8")).get("questions", []) if (QUIZ_DIR / f"{stem}.json").exists() else []
        important_questions = (
            json.loads((IMPORTANT_DIR / f"{stem}.json").read_text(encoding="utf-8")).get("questions", [])
            if (IMPORTANT_DIR / f"{stem}.json").exists()
            else []
        )
        glossary = (
            json.loads((GLOSSARY_DIR / f"{stem}.json").read_text(encoding="utf-8"))
            if (GLOSSARY_DIR / f"{stem}.json").exists()
            else {"terms": [], "formulas": []}
        )
        concept_map = (
            json.loads((CONCEPT_DIR / f"{stem}.json").read_text(encoding="utf-8")).get("root")
            if (CONCEPT_DIR / f"{stem}.json").exists()
            else None
        )
        raw_files = (
            [p.relative_to(RAW_DIR / stem).as_posix() for p in sorted((RAW_DIR / stem).rglob("*")) if p.is_file() and not p.name.startswith(".")]
            if (RAW_DIR / stem).is_dir()
            else []
        )

        lectures.append(
            {
                "id": stem,
                "title": stem.replace("_", " ").title(),
                "raw_files": raw_files,
                "units": units,
                "lesson": lesson_md,
                "check_report": check_md,
                "checklist": checklist_md,
                "cards": cards,
                "viva": viva,
                "quiz": quiz,
                "important_questions": important_questions,
                "glossary": glossary,
                "concept_map": concept_map,
                "stats": {
                    "lesson_words": len(lesson_md.split()),
                    "cards_count": len(cards),
                    "viva_count": len(viva),
                    "quiz_count": len(quiz),
                    "important_count": len(important_questions),
                },
            }
        )

    audio_files = [
        {"name": p.name, "url": f"/audio/{p.name}"}
        for p in sorted(AUDIO_DIR.iterdir())
        if p.is_file() and p.suffix.lower() in (".wav", ".mp3", ".ogg", ".m4a")
    ]

    progress = json.loads(PROGRESS_FILE.read_text(encoding="utf-8")) if PROGRESS_FILE.exists() else {}

    return {
        "lectures": lectures,
        "audio": audio_files,
        "progress": progress,
        "exports": {
            "pdf": (BUILD_DIR / "guide.pdf").exists(),
            "html": (BUILD_DIR / "guide.html").exists(),
            "important_pdf": (BUILD_DIR / "important_questions.pdf").exists(),
            "important_html": (BUILD_DIR / "important_questions.html").exists(),
        },
    }


@app.post("/upload")
@app.post("/api/upload")
async def upload_files(
    files: list[UploadFile] = File(...),
    rel_paths: list[str] = Form(default=[]),
    lecture: str = Form(default=""),
    auto_process: bool = Form(default=True),
):
    """Upload loose files or folder trees into raw/<lecture>/, extract unit counts, and log full tracebacks on errors."""
    try:
        RAW_DIR.mkdir(parents=True, exist_ok=True)
        fallback_lecture = _sanitize_lecture_name(lecture, "lecture")
        saved: list[dict] = []
        skipped: list[dict] = []
        touched_lectures: set[str] = set()

        for idx, f in enumerate(files):
            raw_rel = rel_paths[idx] if idx < len(rel_paths) and rel_paths[idx] else (f.filename or "file")
            parts = _sanitize_rel_path(raw_rel)
            if not parts:
                skipped.append({"path": raw_rel, "reason": "Invalid or hidden path."})
                continue

            ext = pathlib.Path(parts[-1]).suffix.lower()
            if ext not in ALLOWED_EXTENSIONS:
                skipped.append({"path": raw_rel, "reason": f"Unsupported file type ({ext or 'none'})."})
                continue

            if len(parts) > 1:
                lec_name = _sanitize_lecture_name(parts[0], fallback_lecture)
                sub_parts = [_sanitize_segment(p) for p in parts[1:]]
            else:
                lec_name = fallback_lecture
                sub_parts = [_sanitize_segment(parts[0])]

            dest_dir = (RAW_DIR / lec_name).resolve()
            target = dest_dir.joinpath(*sub_parts).resolve()
            if dest_dir not in target.parents:
                skipped.append({"path": raw_rel, "reason": "Path outside lecture folder."})
                continue

            target.parent.mkdir(parents=True, exist_ok=True)
            final_target = _unique_dest(target)
            final_target.write_bytes(await f.read())

            touched_lectures.add(lec_name)
            saved.append(
                {
                    "lecture": lec_name,
                    "original": raw_rel,
                    "saved_as": final_target.relative_to(RAW_DIR).as_posix(),
                }
            )

        lecture_stats: list[dict] = []
        for lec in sorted(touched_lectures):
            lec_dir = RAW_DIR / lec
            units = ingest_lecture(lec_dir)
            raw_count = sum(1 for p in lec_dir.rglob("*") if p.is_file() and not p.name.startswith("."))
            lecture_stats.append({"lecture": lec, "files_count": raw_count, "units_count": len(units)})

        if not auto_process and touched_lectures:
            _record_lecture_signatures([l for l in touched_lectures if not l.startswith(("_", "."))])

        return {"saved": saved, "skipped": skipped, "lectures": sorted(touched_lectures), "lecture_stats": lecture_stats}
    except HTTPException:
        raise
    except Exception as exc:
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Upload failed: {exc}")


@app.delete("/api/lecture/{lecture}/file")
def delete_uploaded_file(lecture: str, path: str = Query(...)):
    """Delete a single uploaded file from raw/<lecture>/ and refresh extracted units."""
    lec_name = _sanitize_lecture_name(lecture, "")
    if not lec_name:
        raise HTTPException(status_code=400, detail="Invalid lecture name.")
    parts = _sanitize_rel_path(path)
    if not parts:
        raise HTTPException(status_code=400, detail="Invalid file path.")

    lec_dir = (RAW_DIR / lec_name).resolve()
    target = lec_dir.joinpath(*parts).resolve()
    if lec_dir not in target.parents or not target.is_file():
        raise HTTPException(status_code=404, detail="File not found.")

    target.unlink()
    remaining = [p for p in lec_dir.rglob("*") if p.is_file() and not p.name.startswith(".")]
    if remaining:
        units = ingest_lecture(lec_dir)
        units_count = len(units)
    else:
        tf = TEXT_DIR / f"{lec_name}.json"
        if tf.exists():
            tf.unlink()
        units_count = 0

    return {"deleted": path, "lecture": lec_name, "files_count": len(remaining), "units_count": units_count}


@app.delete("/api/lecture/{lecture}")
def delete_lecture(lecture: str):
    """Delete an entire lecture folder and all of its generated outputs cleanly."""
    lec_name = _sanitize_lecture_name(lecture, "")
    if not lec_name:
        raise HTTPException(status_code=400, detail="Invalid lecture name.")

    lec_dir = (RAW_DIR / lec_name).resolve()
    if lec_dir.exists() and lec_dir.is_dir() and RAW_DIR.resolve() in lec_dir.parents:
        shutil.rmtree(lec_dir)

    for folder, exts in (
        (TEXT_DIR, (".json",)),
        (LESSONS_DIR, (".md", ".check.md")),
        (CHECKLISTS_DIR, (".md",)),
        (CARDS_DIR, (".json",)),
        (VIVA_DIR, (".json",)),
        (QUIZ_DIR, (".json",)),
        (IMPORTANT_DIR, (".json",)),
        (GLOSSARY_DIR, (".json",)),
        (CONCEPT_DIR, (".json",)),
    ):
        for ext in exts:
            p = folder / f"{lec_name}{ext}"
            if p.exists():
                p.unlink()

    if AUDIO_DIR.exists():
        for ap in AUDIO_DIR.glob(f"{lec_name}_*.m4a"):
            ap.unlink()

    with JOBS_LOCK:
        state = _load_auto_state()
        if lec_name in state:
            state.pop(lec_name, None)
            _save_auto_state(state)

    return {"deleted_lecture": lec_name}


@app.post("/process")
def start_process(body: ProcessBody):
    """Run ingest -> teach -> extras -> build_pdf in background (or enqueue if another job is active)."""
    RAW_DIR.mkdir(parents=True, exist_ok=True)
    if body.all:
        candidates = {p.name for p in RAW_DIR.iterdir() if p.is_dir() and not p.name.startswith((".", "_"))}
        candidates.update(p.stem for p in TEXT_DIR.glob("*.json") if TEXT_DIR.exists() and not p.stem.startswith((".", "_")))
        lectures = sorted(candidates)
    else:
        lectures = [_sanitize_lecture_name(l, "") for l in body.lectures if l.strip()]
        lectures = [l for l in lectures if l]

    if not lectures:
        raise HTTPException(status_code=400, detail="No lectures specified or found.")

    only_arg = body.only
    max_chunks = body.max_chunks
    continue_rest = bool(body.continue_rest) if body.continue_rest is not None else False
    skip_check = bool(body.skip_check)
    if body.fast_auto:
        if only_arg is None:
            only_arg = list(EXAM_PACK_FEATURES)
        skip_check = True
        if max_chunks is None and body.chunk_start == 1:
            max_chunks = FAST_AUTO_CHUNKS
            continue_rest = True

    _record_lecture_signatures(lectures)

    with JOBS_LOCK:
        for existing in JOBS.values():
            if existing.get("status") == "running":
                if existing.get("lectures") == lectures and existing.get("only") == only_arg:
                    return {"job_id": existing["id"], "lectures": existing["lectures"], "status": "running", "deduplicated": True}
                _enqueue_auto_task_locked(
                    {
                        "lectures": lectures,
                        "model": body.model,
                        "only": only_arg,
                        "skip_check": skip_check,
                        "max_chunks": max_chunks,
                        "chunk_start": body.chunk_start,
                        "append": body.append,
                        "continue_rest": continue_rest,
                        "auto_triggered": body.fast_auto,
                    }
                )
                return {"job_id": existing["id"], "lectures": lectures, "status": "queued", "queued": True}

        job_id = _launch_job_locked(
            lectures=lectures,
            model=body.model,
            only=only_arg,
            skip_check=skip_check,
            max_chunks=max_chunks,
            chunk_start=body.chunk_start,
            append=body.append,
            continue_rest=continue_rest,
            auto_triggered=body.fast_auto,
        )
    return {"job_id": job_id, "lectures": lectures, "status": "running"}


@app.get("/jobs")
def list_jobs():
    with JOBS_LOCK:
        return {
            "jobs": [dict(j) for j in JOBS.values()],
            "queued": [{"lectures": q.get("lectures"), "only": q.get("only"), "chunk_start": q.get("chunk_start", 1)} for q in AUTO_QUEUE],
        }


@app.get("/job/{job_id}")
def get_job(job_id: str):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Job not found")
        snap = dict(job)
        if snap.get("status") == "running" and "started_at" in snap:
            snap["elapsed_s"] = round(time.perf_counter() - snap["started_at"], 1)
        return snap


@app.get("/job/{job_id}/stream")
async def stream_job(job_id: str):
    """Stream job progress via Server-Sent Events (SSE)."""
    with JOBS_LOCK:
        if job_id not in JOBS:
            raise HTTPException(status_code=404, detail="Job not found")

    async def event_gen():
        last_sent = ""
        while True:
            with JOBS_LOCK:
                job = dict(JOBS.get(job_id, {}))
                if job.get("status") == "running" and "started_at" in job:
                    job["elapsed_s"] = round(time.perf_counter() - job["started_at"], 1)
            payload = json.dumps(job, ensure_ascii=False)
            if payload != last_sent:
                yield f"data: {payload}\n\n"
                last_sent = payload
            if job.get("status") in ("done", "error", "cancelled"):
                break
            await asyncio.sleep(0.75)

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@app.post("/job/{job_id}/cancel")
def cancel_job(job_id: str):
    abort_fn = None
    with JOBS_LOCK:
        ev = JOB_EVENTS.get(job_id)
        if not ev:
            raise HTTPException(status_code=404, detail="Job not found")
        ev.set()
        abort_fn = JOB_ABORTS.pop(job_id, None)
        job = JOBS.get(job_id)
        if job and job.get("status") == "running":
            job["status"] = "cancelled"
            job["step_name"] = "Cancelled"
            job["chunk_label"] = "Cancelled by user"
            job["eta_s"] = 0
            job["log"].append("Job cancelled by user.")
        job_lecs = set((job or {}).get("lectures") or [])
        if job_lecs and AUTO_QUEUE:
            kept = deque(q for q in AUTO_QUEUE if not set(q.get("lectures") or []).issubset(job_lecs))
            AUTO_QUEUE.clear()
            AUTO_QUEUE.extend(kept)
    if callable(abort_fn):
        try:
            abort_fn()
        except Exception:
            pass
    return {"job_id": job_id, "cancelling": True, "status": "cancelled"}


@app.post("/ask")
def ask(body: AskBody):
    model = resolve_model(body.model)
    try:
        text = ollama_ask(body.prompt, model=model, as_json=body.json_mode, think=body.think)
        return {"text": text}
    except Exception as exc:
        raise HTTPException(status_code=503, detail=str(exc))


@app.post("/api/explain")
def explain(body: ExplainBody):
    tf = TEXT_DIR / f"{body.lecture}.json"
    lesson_f = LESSONS_DIR / f"{body.lecture}.md"
    if tf.exists():
        units = json.loads(tf.read_text(encoding="utf-8"))
        start = max(0, body.chunk_index * 4)
        selected = units[start : start + 4] or units[:4]
        chunk_text = "\n\n".join(f"[{u['src']}]\n{u['text']}" for u in selected)
    elif lesson_f.exists():
        chunk_text = lesson_f.read_text(encoding="utf-8")[:4000]
    else:
        raise HTTPException(status_code=404, detail=f"No source found for lecture '{body.lecture}'")

    if body.topic:
        chunk_text = f"FOCUS TOPIC: {body.topic}\n\n{chunk_text}"

    try:
        text = ollama_ask(
            DECONSTRUCT_PROMPT.format(chunk_text=chunk_text),
            model=resolve_model(body.model),
            as_json=False,
            think=False,
            temperature=0.3,
        )
        return {"text": text}
    except Exception as exc:
        raise HTTPException(status_code=503, detail=str(exc))


@app.post("/api/viva/grade")
def grade_viva(body: VivaGradeBody):
    """Grade viva answer (thinking allowed internally, stripped before returning UI JSON)."""
    tf = TEXT_DIR / f"{body.lecture}.json"
    source_text = ""
    if tf.exists():
        units = json.loads(tf.read_text(encoding="utf-8"))
        if body.src:
            matched = [u for u in units if body.src.lower() in u["src"].lower()]
            source_text = "\n".join(f"[{u['src']}] {u['text']}" for u in matched)
        if not source_text:
            source_text = "\n".join(f"[{u['src']}] {u['text']}" for u in units[:5])

    prompt = VIVA_GRADE_PROMPT.format(
        question=body.question,
        model_answer=body.model_answer,
        source_text=source_text[:4000],
        student_answer=body.student_answer,
    )
    model = resolve_model(body.model)
    try:
        for _ in range(3):
            raw = ollama_ask(prompt, model=model, as_json=True, think=False, temperature=0.2, num_predict=450)
            try:
                graded = _parse_json_dict(raw)
                graded["score"] = max(0, min(10, int(round(float(graded.get("score", 0))))))
                return graded
            except (json.JSONDecodeError, ValueError, TypeError):
                continue
        raise HTTPException(status_code=502, detail="Model returned invalid JSON during viva grading.")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=503, detail=str(exc))


@app.post("/api/mock/grade")
def grade_mock(body: MockGradeBody):
    """Grade mock exam answers against model answers (thinking stripped from UI output)."""
    model = resolve_model(body.model)
    results = []
    total_awarded = 0.0
    total_possible = 0
    for item in body.answers:
        total_possible += item.max_marks
        if not item.student_answer.strip():
            results.append(
                {
                    "question": item.question,
                    "marks_awarded": 0,
                    "max_marks": item.max_marks,
                    "feedback": "No answer provided.",
                    "missed": "Entire answer.",
                    "src": item.src,
                }
            )
            continue

        prompt = MOCK_GRADE_PROMPT.format(
            max_marks=item.max_marks,
            question=item.question,
            model_answer=item.model_answer,
            marking_points="; ".join(item.marking_points) or "Standard accuracy",
            student_answer=item.student_answer,
        )
        try:
            graded = None
            for _ in range(3):
                raw = ollama_ask(prompt, model=model, as_json=True, think=False, temperature=0.2, num_predict=450)
                try:
                    graded = _parse_json_dict(raw)
                    break
                except (json.JSONDecodeError, ValueError):
                    continue
            if not isinstance(graded, dict):
                raise ValueError("Invalid JSON from grader")
            awarded = max(0.0, min(float(item.max_marks), float(graded.get("marks_awarded", 0))))
            total_awarded += awarded
            results.append(
                {
                    "question": item.question,
                    "marks_awarded": awarded,
                    "max_marks": item.max_marks,
                    "feedback": graded.get("feedback", ""),
                    "missed": graded.get("missed", ""),
                    "src": item.src,
                }
            )
        except Exception as exc:
            raise HTTPException(status_code=503, detail=str(exc))

    return {"results": results, "total_awarded": total_awarded, "total_possible": total_possible}


@app.get("/progress")
def get_progress():
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    if not PROGRESS_FILE.exists():
        return {}
    return json.loads(PROGRESS_FILE.read_text(encoding="utf-8"))


@app.post("/progress")
def save_progress(payload: dict):
    WORK_DIR.mkdir(parents=True, exist_ok=True)
    existing = json.loads(PROGRESS_FILE.read_text(encoding="utf-8")) if PROGRESS_FILE.exists() else {}
    existing.update(payload)
    PROGRESS_FILE.write_text(json.dumps(existing, indent=2, ensure_ascii=False), encoding="utf-8")
    return existing


@app.post("/api/tts")
def export_tts_audio(body: TtsExportBody):
    """Render lightweight offline speech (.m4a) using macOS built-in say + afconvert."""
    lec_name = _sanitize_lecture_name(body.lecture, "")
    if not lec_name:
        raise HTTPException(status_code=400, detail="Invalid lecture name.")
    if not shutil.which("say") or not shutil.which("afconvert"):
        raise HTTPException(status_code=501, detail="Offline macOS audio export (say/afconvert) is not installed; use browser Read Aloud instead.")

    src_kind = "lesson" if body.source == "lesson" else "pdf"
    if src_kind == "lesson":
        lp = LESSONS_DIR / f"{lec_name}.md"
        if not lp.exists():
            raise HTTPException(status_code=404, detail="No generated lesson found for this lecture.")
        raw_text = re.sub(r"[#*`_>\[\]]+", " ", lp.read_text(encoding="utf-8"))
    else:
        tp = TEXT_DIR / f"{lec_name}.json"
        if not tp.exists():
            raise HTTPException(status_code=404, detail="No PDF/text units found for this lecture.")
        units = json.loads(tp.read_text(encoding="utf-8"))
        raw_text = "\n\n".join(f"{u.get('src', '')}. {u.get('text', '')}" for u in units if u.get("text", "").strip())

    clean_text = re.sub(r"\s+", " ", raw_text).strip()[:24000]
    if not clean_text:
        raise HTTPException(status_code=400, detail="Nothing readable found to convert to audio.")

    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    tmp_txt = AUDIO_DIR / f".tts_{lec_name}_{src_kind}.txt"
    tmp_aiff = AUDIO_DIR / f".tts_{lec_name}_{src_kind}.aiff"
    out_m4a = AUDIO_DIR / f"{lec_name}_{src_kind}.m4a"
    try:
        tmp_txt.write_text(clean_text, encoding="utf-8")
        rate = max(120, min(260, int(body.rate or 175)))
        subprocess.run(["say", "-r", str(rate), "-f", str(tmp_txt), "-o", str(tmp_aiff)], check=True, timeout=60)
        subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", str(tmp_aiff), str(out_m4a)], check=True, timeout=60)
        return {"url": f"/audio/{out_m4a.name}", "name": out_m4a.name}
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Audio export failed: {exc}")
    finally:
        for p in (tmp_txt, tmp_aiff):
            if p.exists():
                p.unlink()


@app.post("/api/export")
def export_pdf(body: ExportBody):
    try:
        return build_export(important_only=body.important_only)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


@app.post("/api/export/paper")
def export_paper_pdf(body: ExportPaperBody):
    try:
        return build_exam_paper(
            title=body.title,
            questions=[q.model_dump() for q in body.questions],
            total_marks=body.total_marks,
            minutes=body.minutes,
            include_answers=body.include_answers,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))


AUDIO_DIR.mkdir(parents=True, exist_ok=True)
BUILD_DIR.mkdir(parents=True, exist_ok=True)
app.mount("/audio", StaticFiles(directory=str(AUDIO_DIR)), name="audio")
app.mount("/build", StaticFiles(directory=str(BUILD_DIR)), name="build")
app.mount("/app", StaticFiles(directory=str(APP_DIR)), name="app_assets")
app.mount("/", StaticFiles(directory=str(APP_DIR), html=True), name="app")
