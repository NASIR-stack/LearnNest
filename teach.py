"""Step 3 & 4: Chunked local Ollama generator for lessons, fact-checks, checklists, cards, viva, quiz, important questions, glossary, and concept maps."""

import argparse
import inspect
import json
import os
import pathlib
import re
import sys
import threading
import time
from typing import Callable, Optional

import ollama

from ingest import chunk

BASE_DIR = pathlib.Path(__file__).resolve().parent
TEXT_DIR = BASE_DIR / "work" / "text"
WORK_DIR = BASE_DIR / "work"
LESSONS_DIR = WORK_DIR / "lessons"
CHECKLISTS_DIR = WORK_DIR / "checklists"
CARDS_DIR = WORK_DIR / "cards"
VIVA_DIR = WORK_DIR / "viva"
QUIZ_DIR = WORK_DIR / "quiz"
IMPORTANT_DIR = WORK_DIR / "important_questions"
GLOSSARY_DIR = WORK_DIR / "glossary"
CONCEPT_DIR = WORK_DIR / "concept_map"

ALL_FEATURES = [
    "lessons",
    "checklists",
    "cards",
    "viva",
    "quiz",
    "important_questions",
    "glossary",
    "concept_map",
]

LESSON_PROMPT = """You are a patient teacher explaining to someone who has never seen this subject.
Use ONLY the source material below. If something is not in the source, do not add it.

For the source material, write a lesson with these headings, in this order:

1. THE BIG IDEA, one or two sentences, no jargon.
2. WORDS YOU NEED, every technical term in the source. For each: plain meaning,
   then a real-life example from everyday life (food, school, games, family).
3. STEP BY STEP, walk through the content in the same order as the source.
   One idea per paragraph. Never skip a step. After each step, say why it matters.
4. A PICTURE IN WORDS, an analogy or story that ties the whole thing together.
5. COMMON MIX-UPS, mistakes students make and the correct version.
6. REMEMBER THIS, 3 to 5 short lines that could appear on an exam.

Rules:
- Short sentences. Define a word the first time you use it.
- Keep every number, formula, name, and date from the source exactly as written.
- At the end of each step, add the source tag in brackets, like [slide 4].

SOURCE:
{chunk_text}"""

CHECKER_PROMPT = """Here is a source and a lesson written from it.
List every sentence in the lesson that is NOT supported by the source.
If all are supported, reply: OK.

SOURCE:
{source_text}

LESSON:
{lesson_text}"""

CHECKLIST_PROMPT = """From the source chunk below, make a last-minute revision sheet.
Use ONLY facts in the source. Format with these exact headings:

## MUST KNOW
(max 8 checkbox lines, each starts with "[ ] ")

## FORMULAS / DEFINITIONS
(exact wording from the source)

## IF YOU ONLY HAVE 10 MINUTES
(3 things to read)

## TRAPS
(3 mistakes to avoid)

SOURCE:
{chunk_text}"""

FLASHCARDS_PROMPT = """Make up to 8 flashcards from ONLY the source material below. Mix definitions, "why" questions,
"what happens if", and one worked example when applicable.
Reply ONLY with JSON matching this exact shape:
{{"cards":[{{"front":"...","back":"...","src":"file p.1","level":1}}]}}
level: 1 = recall, 2 = understand, 3 = apply.

SOURCE:
{chunk_text}"""

VIVA_PROMPT = """Write up to 6 viva oral-exam questions from ONLY the source material below, easy to hard.
For each: the question, a model answer (2-4 sentences), 2 follow-up questions
an examiner might ask, and the exact source tag.
Reply ONLY with JSON matching this exact shape:
{{"viva":[{{"q":"","model_answer":"","followups":["",""],"src":"","level":1}}]}}

SOURCE:
{chunk_text}"""

QUIZ_PROMPT = """From ONLY the source material below, create a practice quiz with:
- 4 multiple-choice questions ("type": "mcq", 4 plausible options in "options", "answer" matches one option text exactly)
- 2 true/false questions ("type": "tf", "options": ["True", "False"], "answer": "True" or "False")
- 2 fill-in-the-blank questions ("type": "fill", use "____" in "question", "options": [], "answer": short exact phrase)

For EVERY item include: "difficulty" ("easy"|"medium"|"hard"), "hint", "explanation", and exact "src" tag from the source.
Reply ONLY with JSON:
{{"questions":[{{"type":"mcq","difficulty":"medium","question":"...","options":["A","B","C","D"],"answer":"A","hint":"...","explanation":"...","src":"file p.1"}}]}}

SOURCE:
{chunk_text}"""

QUIZ_VERIFY_PROMPT = """Check each quiz question and its answer against ONLY the SOURCE below.
Keep only indices (0-based) whose question, answer, and explanation are fully supported by the SOURCE. Drop anything invented or ambiguous.
Do NOT repeat the questions or add any other fields. Output ONLY:
{{"keep_indices":[0,1]}}

SOURCE:
{chunk_text}

QUESTIONS JSON:
{items_json}"""

IMPORTANT_PROMPT = """From ONLY the source material below, identify likely exam questions split by marks:
- 2 short questions ("tier": "short", "marks": 3)
- 1 medium question ("tier": "medium", "marks": 5)
- 1 long question ("tier": "long", "marks": 10)

Keep model_answer concise (2-3 sentences) and marking_points to 2-3 short bullets.
Include "why_likely" (why slides emphasise it) and exact "src" tag.

Reply ONLY with JSON:
{{"questions":[{{"tier":"short","marks":3,"question":"...","model_answer":"...","marking_points":["..."],"why_likely":"...","src":"file p.1"}}]}}

SOURCE:
{chunk_text}"""

IMPORTANT_VERIFY_PROMPT = """Verify each exam question and model_answer against ONLY the SOURCE below.
Keep only 0-based indices that are completely supported by the SOURCE. Drop unsupported items.
Do NOT repeat the questions or add any other fields. Output ONLY:
{{"keep_indices":[0,1]}}

SOURCE:
{chunk_text}

QUESTIONS JSON:
{items_json}"""

GLOSSARY_PROMPT = """From ONLY the source material below, extract key technical terms (1-sentence plain meaning) and formulas/rules.
Reply ONLY with JSON:
{{"terms":[{{"term":"...","meaning":"...","src":"file p.1"}}],"formulas":[{{"name":"...","formula":"...","meaning":"...","src":"file p.1"}}]}}

SOURCE:
{chunk_text}"""

CONCEPT_MAP_PROMPT = """From ONLY the source material below, build a flat 2-level topic tree (1 root + 4-6 leaf children with "children": []).
Do NOT nest deeper than 2 levels. Reply ONLY with JSON:
{{"root":{{"topic":"Main Topic","src":"file p.1","children":[{{"topic":"Subtopic","relation":"explains","src":"file p.2","children":[]}}]}}}}

SOURCE:
{chunk_text}"""


_SUPPORTS_THINK = "think" in inspect.signature(ollama.chat).parameters
_THREAD_ABORT = threading.local()
FAST_QUIZ_PROMPT = """Read ONLY the TEXTBOOK below and write 3 multiple-choice questions about the TEXTBOOK facts (do not copy the biology example).
Every question must have 4 real answer choices and answer must equal the exact correct choice.
Example format only: {{"questions":[{{"type":"mcq","difficulty":"easy","question":"What gas do plants release in photosynthesis?","options":["Oxygen","Nitrogen","Argon","Neon"],"answer":"Oxygen","hint":"Animals breathe it","explanation":"Plants release oxygen.","src":"file p.1"}}]}}

TEXTBOOK:
{chunk_text}"""

FAST_VIVA_PROMPT = """Read ONLY the TEXTBOOK below and write 3 oral viva questions with a 2-sentence model_answer and 2 short string followups (never copy the biology example).
Example format only: {{"viva":[{{"q":"Why do plants need chlorophyll?","model_answer":"Chlorophyll absorbs sunlight to drive photosynthesis. Without it plants cannot convert carbon dioxide into sugars.","followups":["Which color does chlorophyll reflect?","Where is chlorophyll stored?"],"src":"file p.1","level":1}}]}}

TEXTBOOK:
{chunk_text}"""

FAST_IMPORTANT_PROMPT = """Read ONLY the TEXTBOOK below and write 3 likely exam questions (marks 3, 5, 10) with concise model_answer and 2 marking_points (never copy the biology example).
Example format only: {{"questions":[{{"tier":"short","marks":3,"question":"Define osmosis.","model_answer":"Osmosis is water movement across a semi-permeable membrane from high to low water concentration.","marking_points":["Water movement","Semi-permeable membrane"],"why_likely":"Core definition.","src":"file p.1"}}]}}

TEXTBOOK:
{chunk_text}"""

FAST_LESSON_PROMPT = """Explain ONLY the TEXTBOOK text below in simple, short student notes (under 350 words).
Use plain headings:
1. BIG IDEA
2. KEY TERMS
3. STEP BY STEP
4. REMEMBER FOR EXAM

TEXTBOOK:
{chunk_text}"""


def _is_fast_small_model(model: str) -> bool:
    m = (model or "").lower()
    return any(tag in m for tag in ("0.5b", "0.8b", "1.5b", "1.7b", "2b"))


def _clean_quiz_items(items: list, fallback_src: str) -> list[dict]:
    cleaned = []
    for it in items if isinstance(items, list) else []:
        if not isinstance(it, dict):
            continue
        q = str(it.get("question", "")).strip()
        ans = str(it.get("answer", "")).strip()
        qtype = str(it.get("type", "mcq")).lower()
        opts = [str(o).strip() for o in (it.get("options") or []) if str(o).strip() and str(o).strip() not in ("...", "A", "B", "C", "D")]
        if not q or not ans or "..." in q:
            continue
        if "photosynthesis" in q.lower() and "photosynthesis" not in fallback_src.lower():
            continue
        if qtype == "mcq":
            if len(opts) < 2:
                continue
            if ans not in opts:
                ans = opts[0]
        cleaned.append(
            {
                "type": qtype if qtype in ("mcq", "tf", "fill") else "mcq",
                "difficulty": str(it.get("difficulty", "medium")).lower(),
                "question": q,
                "options": opts,
                "answer": ans,
                "hint": str(it.get("hint", "")).strip(),
                "explanation": str(it.get("explanation", "")).strip(),
                "src": str(it.get("src") or fallback_src).strip(),
            }
        )
    return cleaned


def _clean_viva_items(items: list, fallback_src: str) -> list[dict]:
    cleaned = []
    for it in items if isinstance(items, list) else []:
        if not isinstance(it, dict):
            continue
        q = str(it.get("q") or it.get("question") or "").strip()
        ma = str(it.get("model_answer") or "").strip()
        if not q or not ma or "..." in q or "chlorophyll" in q.lower():
            continue
        raw_fu = it.get("followups") or []
        fu = []
        for f in raw_fu if isinstance(raw_fu, list) else [raw_fu]:
            txt = f.get("q") if isinstance(f, dict) else str(f)
            txt = str(txt or "").strip()
            if txt:
                fu.append(txt)
        cleaned.append(
            {
                "q": q,
                "model_answer": ma,
                "followups": fu[:2],
                "src": str(it.get("src") or fallback_src).strip(),
                "level": int(it.get("level") or 1) if str(it.get("level") or "1").isdigit() else 1,
            }
        )
    return cleaned


def _clean_imp_items(items: list, fallback_src: str) -> list[dict]:
    cleaned = []
    for it in items if isinstance(items, list) else []:
        if not isinstance(it, dict):
            continue
        q = str(it.get("question") or "").strip()
        ma = str(it.get("model_answer") or "").strip()
        if not q or not ma or "..." in q or "osmosis" in q.lower():
            continue
        tier = str(it.get("tier", "short")).lower()
        if tier not in ("short", "medium", "long"):
            tier = "short"
        try:
            marks = int(it.get("marks") or (3 if tier == "short" else 5 if tier == "medium" else 10))
        except Exception:
            marks = 3
        pts = [str(p).strip() for p in (it.get("marking_points") or []) if str(p).strip()]
        cleaned.append(
            {
                "tier": tier,
                "marks": marks,
                "question": q,
                "model_answer": ma,
                "marking_points": pts[:4],
                "why_likely": str(it.get("why_likely") or "Emphasised in lecture text.").strip(),
                "src": str(it.get("src") or fallback_src).strip(),
            }
        )
    return cleaned


FAST_MODEL_PRIORITY = (
    "qwen3.5:2b",
    "qwen3.5:4b",
    "qwen2.5:3b",
    "qwen2.5:1.5b",
    "qwen2.5:0.5b",
    "qwen3:1.7b",
    "qwen3:4b",
    "qwen3.5:9b",
)


def get_installed_models() -> list[str]:
    """Read installed model names dynamically from Ollama."""
    try:
        listing = ollama.list()
        return [
            m.get("model") or m.get("name")
            for m in listing.get("models", [])
            if (m.get("model") or m.get("name"))
        ]
    except Exception:
        return []


def resolve_model(preferred: Optional[str] = None) -> str:
    """Resolve model name from Ollama's installed list, preferring fast Qwen models by default."""
    installed = get_installed_models()
    env_model = os.environ.get("STUDY_MODEL")
    for candidate in (preferred, env_model):
        if candidate and (not installed or candidate in installed):
            return candidate
    for fast_name in FAST_MODEL_PRIORITY:
        if fast_name in installed:
            return fast_name
    if installed:
        return installed[0]
    return preferred or env_model or "qwen3.5:2b"


def strip_thinking(raw: str) -> str:
    """Remove any <think>...</think> blocks and markdown code fences."""
    cleaned = re.sub(r"<think>.*?</think>", "", raw, flags=re.DOTALL | re.IGNORECASE)
    cleaned = cleaned.strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned)
        cleaned = re.sub(r"\s*```$", "", cleaned)
    return cleaned.strip()


def _parse_json_dict(raw: str) -> dict:
    """Parse JSON object from model output, recovering partial arrays if truncated."""
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, dict):
            return parsed
    except json.JSONDecodeError:
        pass
    start = raw.find("{")
    end = raw.rfind("}")
    if start >= 0 and end > start:
        candidate = re.sub(r",\s*([}\]])", r"\1", raw[start : end + 1])
        try:
            parsed = json.loads(candidate)
            if isinstance(parsed, dict):
                return parsed
        except json.JSONDecodeError:
            pass
    # Recover valid items from a truncated list payload like {"questions":[{...},{...
    key_m = re.search(r'"(questions|viva|cards|terms)"\s*:\s*\[', raw)
    if key_m:
        key = key_m.group(1)
        items = []
        decoder = json.JSONDecoder()
        pos = key_m.end()
        while pos < len(raw):
            nxt = raw.find("{", pos)
            if nxt < 0:
                break
            try:
                obj, offset = decoder.raw_decode(raw[nxt:])
                if isinstance(obj, dict):
                    items.append(obj)
                pos = nxt + offset
            except json.JSONDecodeError:
                pos = nxt + 1
        if items:
            return {key: items}
    raise ValueError("Expected JSON object")


def ask(
    prompt: str,
    model: str,
    as_json: bool = False,
    think: bool = False,
    temperature: Optional[float] = None,
    num_predict: Optional[int] = None,
    log_fn: Optional[Callable[[str], None]] = None,
    label: str = "ollama",
    cancel_check: Optional[Callable[[], bool]] = None,
    token_fn: Optional[Callable[[int, float, float], None]] = None,
    register_abort: Optional[Callable[[Optional[Callable[[], None]]], None]] = None,
) -> str:
    """Call Ollama chat with streaming, repeat_penalty, num_predict cap, and instant socket cancel."""
    temp = temperature if temperature is not None else (0.2 if as_json else 0.3)
    cap = num_predict if num_predict is not None else (1200 if as_json else 900)
    options: dict = {"temperature": temp, "num_ctx": 4096, "repeat_penalty": 1.15, "num_predict": cap}
    kwargs: dict = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "options": options,
        "format": "json" if as_json else "",
        "stream": True,
    }
    if _SUPPORTS_THINK and "qwen2.5" not in model.lower():
        kwargs["think"] = think

    abort_cb = register_abort or getattr(_THREAD_ABORT, "fn", None)
    client = ollama.Client()
    if abort_cb:
        abort_cb(client._client.close)

    t0 = time.perf_counter()
    last_emit = t0
    parts: list[str] = []
    tok_count = 0
    eval_count = 0
    eval_ns = 0

    try:
        try:
            stream_iter = client.chat(**kwargs)
        except Exception as exc:
            if "think" in kwargs and "does not support thinking" in str(exc).lower():
                kwargs.pop("think", None)
                stream_iter = client.chat(**kwargs)
            else:
                raise
        for chunk in stream_iter:
            if cancel_check and cancel_check():
                break
            msg = chunk.get("message") or {}
            piece = msg.get("content") or ""
            if piece:
                parts.append(piece)
                tok_count += 1
            if chunk.get("done"):
                eval_count = chunk.get("eval_count") or tok_count
                eval_ns = chunk.get("eval_duration") or 0
            now = time.perf_counter()
            if token_fn and (now - last_emit >= 1.5 or chunk.get("done")):
                elapsed = now - t0
                live_tps = tok_count / elapsed if elapsed > 0 else 0.0
                token_fn(tok_count, round(live_tps, 2), round(elapsed, 1))
                last_emit = now
    except Exception:
        if cancel_check and cancel_check():
            return ""
        raise
    finally:
        if abort_cb:
            abort_cb(None)
        try:
            client._client.close()
        except Exception:
            pass

    elapsed = time.perf_counter() - t0
    final_count = eval_count or tok_count
    tps = (final_count / (eval_ns / 1e9)) if eval_ns else (final_count / elapsed if elapsed > 0 and final_count else 0.0)
    if log_fn and not (cancel_check and cancel_check()):
        log_fn(f"  [{label}] {elapsed:.1f}s ({tps:.2f} tok/s, {final_count} tok)")

    return strip_thinking("".join(parts))


def ask_json(
    prompt: str,
    model: str,
    retries: int = 3,
    num_predict: int = 1600,
    log_fn: Optional[Callable[[str], None]] = None,
    label: str = "json",
    cancel_check: Optional[Callable[[], bool]] = None,
    token_fn: Optional[Callable[[int, float, float], None]] = None,
) -> dict:
    """Run a JSON task (think=False, format='json', temp=0.2) with up to 3 retries."""
    last_err: Exception | None = None
    for attempt in range(1, retries + 1):
        if cancel_check and cancel_check():
            raise RuntimeError("Cancelled")
        raw = ask(
            prompt,
            model=model,
            as_json=True,
            think=False,
            temperature=0.2,
            num_predict=num_predict,
            log_fn=log_fn,
            label=f"{label} try {attempt}",
            cancel_check=cancel_check,
            token_fn=token_fn,
        )
        if cancel_check and cancel_check():
            raise RuntimeError("Cancelled")
        try:
            return _parse_json_dict(raw)
        except (json.JSONDecodeError, ValueError) as exc:
            last_err = exc
            msg = f"  [retry {attempt}/{retries}] JSON parse failed: {exc}"
            if log_fn:
                log_fn(msg)
            else:
                print(msg, file=sys.stderr)
    raise RuntimeError(f"Failed to parse JSON after {retries} attempts: {last_err}")


def _filter_verified(
    items: list[dict],
    verify_prompt_tpl: str,
    chunk_text: str,
    model: str,
    log_fn: Optional[Callable[[str], None]],
    label: str,
    cancel_check: Optional[Callable[[], bool]] = None,
    token_fn: Optional[Callable[[int, float, float], None]] = None,
) -> list[dict]:
    """Run second-pass fact-check and drop unsupported items."""
    if not items or (cancel_check and cancel_check()):
        return []
    try:
        verdict = ask_json(
            verify_prompt_tpl.format(chunk_text=chunk_text, items_json=json.dumps(items, ensure_ascii=False)),
            model=model,
            retries=2,
            num_predict=128,
            log_fn=log_fn,
            label=f"{label}-verify",
            cancel_check=cancel_check,
            token_fn=token_fn,
        )
        keep = verdict.get("keep_indices")
        if isinstance(keep, list):
            kept = [items[i] for i in keep if isinstance(i, int) and 0 <= i < len(items)]
            if log_fn:
                log_fn(f"  [{label}-verify] kept {len(kept)}/{len(items)} supported item(s)")
            return kept
    except Exception as exc:
        if log_fn:
            log_fn(f"  [{label}-verify] verification skipped ({exc}); keeping generated items.")
    return items


def _load_existing_feature_state(stem: str, title: str) -> dict:
    """Load already-saved chunk outputs so background continuation can append seamlessly."""
    lesson_file = LESSONS_DIR / f"{stem}.md"
    check_file = LESSONS_DIR / f"{stem}.check.md"
    chk_file = CHECKLISTS_DIR / f"{stem}.md"
    lesson_parts = [lesson_file.read_text(encoding="utf-8")] if lesson_file.exists() else [f"# {title}\n"]
    check_parts = [check_file.read_text(encoding="utf-8")] if check_file.exists() else [f"# Fact-Check Report: {title}\n"]
    chk_parts = [chk_file.read_text(encoding="utf-8")] if chk_file.exists() else []

    def _read_json(path: pathlib.Path) -> dict:
        if not path.exists():
            return {}
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else {}
        except Exception:
            return {}

    cards = _read_json(CARDS_DIR / f"{stem}.json").get("cards", [])
    viva = _read_json(VIVA_DIR / f"{stem}.json").get("viva", [])
    quiz = _read_json(QUIZ_DIR / f"{stem}.json").get("questions", [])
    imp = _read_json(IMPORTANT_DIR / f"{stem}.json").get("questions", [])
    gl = _read_json(GLOSSARY_DIR / f"{stem}.json")
    seen_terms = {
        str(t.get("term", "")).strip().lower(): t
        for t in gl.get("terms", [])
        if str(t.get("term", "")).strip()
    }
    formulas = list(gl.get("formulas", []))
    cm_root = _read_json(CONCEPT_DIR / f"{stem}.json").get("root")
    concept_nodes = list(cm_root.get("children", [])) if isinstance(cm_root, dict) and cm_root.get("children") else ([cm_root] if isinstance(cm_root, dict) else [])

    return {
        "lesson_parts": lesson_parts,
        "check_parts": check_parts,
        "chk_parts": chk_parts,
        "cards": list(cards),
        "viva": list(viva),
        "quiz": list(quiz),
        "imp": list(imp),
        "seen_terms": seen_terms,
        "formulas": formulas,
        "concept_nodes": concept_nodes,
    }


def generate_for_lecture(
    json_path: pathlib.Path,
    lesson_model: Optional[str] = None,
    extras_model: Optional[str] = None,
    max_words: int = 800,
    run_check: bool = True,
    only: set[str] | None = None,
    log_fn: Optional[Callable[[str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    progress_fn: Optional[Callable[[dict], None]] = None,
    max_chunks: Optional[int] = None,
    chunk_start: int = 1,
    append: bool = False,
    register_abort: Optional[Callable[[Optional[Callable[[], None]]], None]] = None,
) -> dict:
    """Run selected generators chunk-by-chunk for one lecture, optionally over a slice of chunks."""
    prev_abort = getattr(_THREAD_ABORT, "fn", None)
    _THREAD_ABORT.fn = register_abort
    try:
        return _generate_for_lecture_inner(
            json_path=json_path,
            lesson_model=lesson_model,
            extras_model=extras_model,
            max_words=max_words,
            run_check=run_check,
            only=only,
            log_fn=log_fn,
            cancel_check=cancel_check,
            progress_fn=progress_fn,
            max_chunks=max_chunks,
            chunk_start=chunk_start,
            append=append,
        )
    finally:
        _THREAD_ABORT.fn = prev_abort


def _generate_for_lecture_inner(
    json_path: pathlib.Path,
    lesson_model: Optional[str] = None,
    extras_model: Optional[str] = None,
    max_words: int = 800,
    run_check: bool = True,
    only: set[str] | None = None,
    log_fn: Optional[Callable[[str], None]] = None,
    cancel_check: Optional[Callable[[], bool]] = None,
    progress_fn: Optional[Callable[[dict], None]] = None,
    max_chunks: Optional[int] = None,
    chunk_start: int = 1,
    append: bool = False,
) -> dict:
    """Inner chunk-by-chunk generator wrapped by generate_for_lecture."""
    for d in (
        LESSONS_DIR,
        CHECKLISTS_DIR,
        CARDS_DIR,
        VIVA_DIR,
        QUIZ_DIR,
        IMPORTANT_DIR,
        GLOSSARY_DIR,
        CONCEPT_DIR,
    ):
        d.mkdir(parents=True, exist_ok=True)

    def emit(msg: str) -> None:
        if log_fn:
            log_fn(msg)
        else:
            print(msg, flush=True)

    def cancelled() -> bool:
        return bool(cancel_check and cancel_check())

    l_model = resolve_model(lesson_model)
    e_model = resolve_model(extras_model or l_model)
    fast_small = _is_fast_small_model(e_model)
    eff_words = min(max_words, 450) if fast_small else max_words
    eff_check = run_check and not fast_small
    stem = json_path.stem
    units = json.loads(json_path.read_text(encoding="utf-8"))
    non_empty = [u for u in units if u.get("text", "").strip()]
    if not non_empty:
        emit(f"[{stem}] Skipping: no extractable text in {json_path.name}.")
        return {"total_chunks": 0, "processed_start": 0, "processed_end": 0, "remaining_chunks": 0}

    all_chunks = chunk(non_empty, max_words=eff_words)
    total_chunks = len(all_chunks)
    start_idx = max(1, chunk_start)
    selected_chunks = all_chunks[start_idx - 1 :]
    if max_chunks is not None and max_chunks > 0:
        selected_chunks = selected_chunks[:max_chunks]
    if not selected_chunks:
        return {"total_chunks": total_chunks, "processed_start": start_idx, "processed_end": start_idx - 1, "remaining_chunks": 0}

    title = stem.replace("_", " ").title()
    want = set(only) if only else set(ALL_FEATURES)

    step_keys = [k for k in ALL_FEATURES if k in want]
    total_steps = max(1, len(step_keys) * len(selected_chunks))
    done_steps = 0
    t_lec_start = time.perf_counter()

    def report_progress(step_name: str, chunk_idx: int, total_n: int, tok: int = 0, tps: float = 0.0) -> None:
        if not progress_fn:
            return
        elapsed = time.perf_counter() - t_lec_start
        avg = (elapsed / done_steps) if done_steps > 0 else None
        eta = (avg * (total_steps - done_steps)) if avg is not None else None
        progress_fn(
            {
                "step_name": step_name,
                "chunk_label": f"{step_name} part {chunk_idx} of {total_n}",
                "done_steps": done_steps,
                "total_steps": total_steps,
                "tokens_generated": tok,
                "live_tps": tps,
                "eta_seconds": round(eta, 1) if eta is not None else None,
            }
        )

    def make_tok_cb(step_name: str, chunk_idx: int, total_n: int):
        return lambda tok, tps, _el: report_progress(step_name, chunk_idx, total_n, tok=tok, tps=tps)

    if append:
        prev = _load_existing_feature_state(stem, title)
        lesson_parts = prev["lesson_parts"]
        check_parts = prev["check_parts"]
        chk_parts = prev["chk_parts"]
        all_cards = prev["cards"]
        all_viva = prev["viva"]
        all_quiz = prev["quiz"]
        all_imp = prev["imp"]
        seen_terms = prev["seen_terms"]
        all_formulas = prev["formulas"]
        concept_nodes = prev["concept_nodes"]
    else:
        lesson_parts = [f"# {title}\n"]
        check_parts = [f"# Fact-Check Report: {title}\n"]
        chk_parts = []
        all_cards = []
        all_viva = []
        all_quiz = []
        all_imp = []
        seen_terms = {}
        all_formulas = []
        concept_nodes = []

    processed_end = start_idx - 1
    for i, ch in enumerate(selected_chunks, start=start_idx):
        if cancelled():
            return {"total_chunks": total_chunks, "processed_start": start_idx, "processed_end": processed_end, "remaining_chunks": max(0, total_chunks - processed_end)}
        chunk_text = "\n\n".join(f"[{u['src']}]\n{u['text']}" for u in ch)
        chunk_src = ch[0].get("src", stem) if ch else stem

        if "lessons" in want and not cancelled():
            report_progress("Writing lesson", i, total_chunks)
            emit(f"[{stem}] Writing lesson part {i} of {total_chunks} ({l_model})...")
            l_tpl = FAST_LESSON_PROMPT if _is_fast_small_model(l_model) else LESSON_PROMPT
            part_md = ask(
                l_tpl.format(chunk_text=chunk_text),
                model=l_model,
                as_json=False,
                think=False,
                temperature=0.3,
                num_predict=550 if _is_fast_small_model(l_model) else 900,
                log_fn=emit,
                label="lesson",
                cancel_check=cancelled,
                token_fn=make_tok_cb("Writing lesson", i, total_chunks),
            )
            if cancelled():
                return {"total_chunks": total_chunks, "processed_start": start_idx, "processed_end": processed_end, "remaining_chunks": max(0, total_chunks - processed_end)}
            lesson_parts.append(f"## Part {i}\n\n{part_md}")
            (LESSONS_DIR / f"{stem}.md").write_text("\n\n".join(lesson_parts), encoding="utf-8")
            if eff_check and not cancelled():
                report_progress("Fact-checking lesson", i, total_chunks)
                emit(f"[{stem}] Fact-checking lesson part {i} of {total_chunks}...")
                verdict = ask(
                    CHECKER_PROMPT.format(source_text=chunk_text, lesson_text=part_md),
                    model=l_model,
                    as_json=False,
                    think=False,
                    temperature=0.2,
                    num_predict=300,
                    log_fn=emit,
                    label="lesson-check",
                    cancel_check=cancelled,
                    token_fn=make_tok_cb("Fact-checking lesson", i, total_chunks),
                )
                if not cancelled():
                    check_parts.append(f"## Part {i}\n\n{verdict}")
                    (LESSONS_DIR / f"{stem}.check.md").write_text("\n\n".join(check_parts), encoding="utf-8")
            done_steps += 1

        if "checklists" in want and not cancelled():
            report_progress("Writing checklist", i, total_chunks)
            emit(f"[{stem}] Writing checklist part {i} of {total_chunks} ({e_model})...")
            chk_parts.append(
                ask(
                    CHECKLIST_PROMPT.format(chunk_text=chunk_text),
                    model=e_model,
                    as_json=False,
                    think=False,
                    temperature=0.2,
                    log_fn=emit,
                    label="checklist",
                    cancel_check=cancelled,
                    token_fn=make_tok_cb("Writing checklist", i, total_chunks),
                )
            )
            if not cancelled():
                (CHECKLISTS_DIR / f"{stem}.md").write_text("\n\n".join(chk_parts), encoding="utf-8")
            done_steps += 1

        if "cards" in want and not cancelled():
            report_progress("Writing flashcards", i, total_chunks)
            emit(f"[{stem}] Writing flashcards part {i} of {total_chunks} ({e_model})...")
            data = ask_json(
                FLASHCARDS_PROMPT.format(chunk_text=chunk_text),
                model=e_model,
                log_fn=emit,
                label="cards",
                cancel_check=cancelled,
                token_fn=make_tok_cb("Writing flashcards", i, total_chunks),
            )
            if cancelled():
                return {"total_chunks": total_chunks, "processed_start": start_idx, "processed_end": processed_end, "remaining_chunks": max(0, total_chunks - processed_end)}
            all_cards.extend(data.get("cards", []))
            (CARDS_DIR / f"{stem}.json").write_text(
                json.dumps({"cards": all_cards}, indent=2, ensure_ascii=False), encoding="utf-8"
            )
            done_steps += 1

        if "viva" in want and not cancelled():
            report_progress("Writing viva questions", i, total_chunks)
            emit(f"[{stem}] Writing viva questions part {i} of {total_chunks} ({e_model})...")
            v_tpl = FAST_VIVA_PROMPT if fast_small else VIVA_PROMPT
            data = ask_json(
                v_tpl.format(chunk_text=chunk_text),
                model=e_model,
                num_predict=650 if fast_small else 1200,
                log_fn=emit,
                label="viva",
                cancel_check=cancelled,
                token_fn=make_tok_cb("Writing viva questions", i, total_chunks),
            )
            if cancelled():
                return {"total_chunks": total_chunks, "processed_start": start_idx, "processed_end": processed_end, "remaining_chunks": max(0, total_chunks - processed_end)}
            all_viva.extend(_clean_viva_items(data.get("viva", []), chunk_src))
            (VIVA_DIR / f"{stem}.json").write_text(
                json.dumps({"viva": all_viva}, indent=2, ensure_ascii=False), encoding="utf-8"
            )
            done_steps += 1

        if "quiz" in want and not cancelled():
            report_progress("Writing quiz", i, total_chunks)
            emit(f"[{stem}] Writing quiz part {i} of {total_chunks} ({e_model})...")
            q_tpl = FAST_QUIZ_PROMPT if fast_small else QUIZ_PROMPT
            data = ask_json(
                q_tpl.format(chunk_text=chunk_text),
                model=e_model,
                num_predict=700 if fast_small else 1200,
                log_fn=emit,
                label="quiz",
                cancel_check=cancelled,
                token_fn=make_tok_cb("Writing quiz", i, total_chunks),
            )
            if cancelled():
                return {"total_chunks": total_chunks, "processed_start": start_idx, "processed_end": processed_end, "remaining_chunks": max(0, total_chunks - processed_end)}
            items = _clean_quiz_items(data.get("questions", []), chunk_src)
            if eff_check and not cancelled():
                report_progress("Fact-checking quiz", i, total_chunks)
                items = _filter_verified(
                    items,
                    QUIZ_VERIFY_PROMPT,
                    chunk_text,
                    e_model,
                    emit,
                    "quiz",
                    cancel_check=cancelled,
                    token_fn=make_tok_cb("Fact-checking quiz", i, total_chunks),
                )
            if cancelled():
                return {"total_chunks": total_chunks, "processed_start": start_idx, "processed_end": processed_end, "remaining_chunks": max(0, total_chunks - processed_end)}
            all_quiz.extend(items)
            (QUIZ_DIR / f"{stem}.json").write_text(
                json.dumps({"questions": all_quiz}, indent=2, ensure_ascii=False), encoding="utf-8"
            )
            done_steps += 1

        if "important_questions" in want and not cancelled():
            report_progress("Writing important questions", i, total_chunks)
            emit(f"[{stem}] Writing important questions part {i} of {total_chunks} ({e_model})...")
            i_tpl = FAST_IMPORTANT_PROMPT if fast_small else IMPORTANT_PROMPT
            data = ask_json(
                i_tpl.format(chunk_text=chunk_text),
                model=e_model,
                num_predict=700 if fast_small else 1200,
                log_fn=emit,
                label="important",
                cancel_check=cancelled,
                token_fn=make_tok_cb("Writing important questions", i, total_chunks),
            )
            if cancelled():
                return {"total_chunks": total_chunks, "processed_start": start_idx, "processed_end": processed_end, "remaining_chunks": max(0, total_chunks - processed_end)}
            items = _clean_imp_items(data.get("questions", []), chunk_src)
            if eff_check and not cancelled():
                report_progress("Fact-checking important questions", i, total_chunks)
                items = _filter_verified(
                    items,
                    IMPORTANT_VERIFY_PROMPT,
                    chunk_text,
                    e_model,
                    emit,
                    "important",
                    cancel_check=cancelled,
                    token_fn=make_tok_cb("Fact-checking important questions", i, total_chunks),
                )
            if cancelled():
                return {"total_chunks": total_chunks, "processed_start": start_idx, "processed_end": processed_end, "remaining_chunks": max(0, total_chunks - processed_end)}
            all_imp.extend(items)
            (IMPORTANT_DIR / f"{stem}.json").write_text(
                json.dumps({"questions": all_imp}, indent=2, ensure_ascii=False), encoding="utf-8"
            )
            done_steps += 1

        if "glossary" in want and not cancelled():
            report_progress("Writing glossary", i, total_chunks)
            emit(f"[{stem}] Writing glossary part {i} of {total_chunks} ({e_model})...")
            data = ask_json(
                GLOSSARY_PROMPT.format(chunk_text=chunk_text),
                model=e_model,
                log_fn=emit,
                label="glossary",
                cancel_check=cancelled,
                token_fn=make_tok_cb("Writing glossary", i, total_chunks),
            )
            if cancelled():
                return {"total_chunks": total_chunks, "processed_start": start_idx, "processed_end": processed_end, "remaining_chunks": max(0, total_chunks - processed_end)}
            for t in data.get("terms", []):
                key = str(t.get("term", "")).strip().lower()
                if key and key not in seen_terms:
                    seen_terms[key] = t
            all_formulas.extend(data.get("formulas", []))
            (GLOSSARY_DIR / f"{stem}.json").write_text(
                json.dumps({"terms": list(seen_terms.values()), "formulas": all_formulas}, indent=2, ensure_ascii=False),
                encoding="utf-8",
            )
            done_steps += 1

        if "concept_map" in want and not cancelled():
            report_progress("Building concept map", i, total_chunks)
            emit(f"[{stem}] Building concept map part {i} of {total_chunks} ({e_model})...")
            data = ask_json(
                CONCEPT_MAP_PROMPT.format(chunk_text=chunk_text),
                model=e_model,
                num_predict=650,
                log_fn=emit,
                label="concept-map",
                cancel_check=cancelled,
                token_fn=make_tok_cb("Building concept map", i, total_chunks),
            )
            if cancelled():
                return {"total_chunks": total_chunks, "processed_start": start_idx, "processed_end": processed_end, "remaining_chunks": max(0, total_chunks - processed_end)}
            root = data.get("root")
            if isinstance(root, dict):
                concept_nodes.append(root)
            merged = concept_nodes[0] if len(concept_nodes) == 1 else {"topic": title, "src": stem, "children": concept_nodes}
            (CONCEPT_DIR / f"{stem}.json").write_text(
                json.dumps({"root": merged}, indent=2, ensure_ascii=False), encoding="utf-8"
            )
            done_steps += 1

        processed_end = i

    emit(f"[{stem}] Finished chunks {start_idx}-{processed_end} of {total_chunks}.")
    return {
        "total_chunks": total_chunks,
        "processed_start": start_idx,
        "processed_end": processed_end,
        "remaining_chunks": max(0, total_chunks - processed_end),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate study materials from work/text/*.json using Ollama.")
    parser.add_argument("--lecture", help="Process only one lecture stem")
    parser.add_argument("--model", help="Primary model for lessons (defaults to Ollama's installed model)")
    parser.add_argument("--extras-model", help="Optional smaller model for JSON/extras")
    parser.add_argument("--max-words", type=int, default=800, help="Target max words per chunk (default: 800)")
    parser.add_argument("--max-chunks", type=int, help="Optional limit on number of chunks to process")
    parser.add_argument("--skip-check", action="store_true", help="Skip fact-check passes")
    parser.add_argument("--only", nargs="+", choices=ALL_FEATURES, help="Generate only selected outputs")
    args = parser.parse_args()

    TEXT_DIR.mkdir(parents=True, exist_ok=True)
    targets = [TEXT_DIR / f"{args.lecture}.json"] if args.lecture else sorted(TEXT_DIR.glob("*.json"))
    if not targets:
        print(f"No JSON files found in {TEXT_DIR}. Run ingest.py first.")
        return

    only_set = set(args.only) if args.only else None
    for jp in targets:
        if not jp.exists():
            print(f"Text file not found: {jp}", file=sys.stderr)
            continue
        generate_for_lecture(
            jp,
            lesson_model=args.model,
            extras_model=args.extras_model,
            max_words=args.max_words,
            run_check=not args.skip_check,
            only=only_set,
            max_chunks=args.max_chunks,
        )


if __name__ == "__main__":
    main()
