"""Step 5: Build guide.html and guide.pdf with lessons, checklists, glossary, important questions, quiz bank, flashcards, and viva."""

import html as html_lib
import json
import pathlib
import shutil
import subprocess
import sys

import markdown

BASE_DIR = pathlib.Path(__file__).resolve().parent
WORK_DIR = BASE_DIR / "work"
LESSONS_DIR = WORK_DIR / "lessons"
CHECKLISTS_DIR = WORK_DIR / "checklists"
CARDS_DIR = WORK_DIR / "cards"
VIVA_DIR = WORK_DIR / "viva"
QUIZ_DIR = WORK_DIR / "quiz"
IMPORTANT_DIR = WORK_DIR / "important_questions"
GLOSSARY_DIR = WORK_DIR / "glossary"
BUILD_DIR = BASE_DIR / "build"


def _render_pdf(html_out: pathlib.Path, pdf_out: pathlib.Path, doc_html: str) -> bool:
    try:
        from weasyprint import HTML

        HTML(string=doc_html, base_url=str(BUILD_DIR)).write_pdf(str(pdf_out))
        print(f"Wrote {pdf_out}")
        return True
    except Exception as exc:
        chrome = (
            shutil.which("google-chrome")
            or shutil.which("chromium")
            or "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        )
        if chrome and pathlib.Path(chrome).exists():
            try:
                subprocess.run(
                    [
                        chrome,
                        "--headless",
                        "--disable-gpu",
                        "--no-pdf-header-footer",
                        f"--print-to-pdf={pdf_out}",
                        html_out.as_uri(),
                    ],
                    check=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                print(f"Wrote {pdf_out} (via headless Chrome fallback)")
                return True
            except Exception as chrome_exc:
                print(f"[warn] Chrome PDF fallback failed: {chrome_exc}", file=sys.stderr)
        print(
            f"[warn] WeasyPrint could not render PDF ({exc}). "
            f"Open {html_out} in Chrome/Safari and choose Print -> Save as PDF.",
            file=sys.stderr,
        )
        return False


def build(important_only: bool = False) -> dict:
    BUILD_DIR.mkdir(parents=True, exist_ok=True)
    parts: list[str] = [
        f"<h1 class='cover'>{'LearnNest — Important Questions' if important_only else 'LearnNest Study Guide'}</h1>",
        "<p class='cover-sub'>Study Guides, Flashcards, Quiz &amp; Viva Notebook</p>",
        "<div class='pagebreak'></div>",
    ]

    if not important_only:
        lesson_files = [
            p for p in sorted(LESSONS_DIR.glob("*.md")) if not p.name.endswith(".check.md")
        ]
        master_must_know: list[tuple[str, str]] = []

        for f in lesson_files:
            parts.append(
                markdown.markdown(
                    f.read_text(encoding="utf-8"),
                    extensions=["tables", "fenced_code"],
                )
            )
            parts.append("<div class='pagebreak'></div>")

            chk = CHECKLISTS_DIR / f"{f.stem}.md"
            if chk.exists():
                chk_text = chk.read_text(encoding="utf-8")
                parts.append(
                    f"<h2>Last-minute sheet · {html_lib.escape(f.stem.replace('_', ' ').title())}</h2>"
                    + markdown.markdown(chk_text, extensions=["tables", "fenced_code"])
                )
                parts.append("<div class='pagebreak'></div>")
                for line in chk_text.splitlines():
                    stripped = line.strip()
                    if stripped.startswith("[ ]") or stripped.startswith("- [ ]"):
                        master_must_know.append((f.stem, stripped.lstrip("- ").strip()))

        if master_must_know:
            parts.append("<h1>MASTER CHECKLIST</h1><ul>")
            for lec, item in master_must_know:
                parts.append(f"<li><strong>[{html_lib.escape(lec)}]</strong> {html_lib.escape(item)}</li>")
            parts.append("</ul><div class='pagebreak'></div>")

        glossary_files = sorted(GLOSSARY_DIR.glob("*.json")) if GLOSSARY_DIR.exists() else []
        if glossary_files:
            parts.append("<h1>GLOSSARY &amp; FORMULA SHEET</h1>")
            for gf in glossary_files:
                data = json.loads(gf.read_text(encoding="utf-8"))
                terms = data.get("terms", [])
                formulas = data.get("formulas", [])
                if not terms and not formulas:
                    continue
                parts.append(f"<h2>{html_lib.escape(gf.stem.replace('_', ' ').title())}</h2>")
                if formulas:
                    parts.append("<h3>Formulas &amp; Rules</h3><ul>")
                    for fm in formulas:
                        parts.append(
                            f"<li><strong>{html_lib.escape(str(fm.get('name', '')))}:</strong> "
                            f"<code>{html_lib.escape(str(fm.get('formula', '')))}</code> — "
                            f"{html_lib.escape(str(fm.get('meaning', '')))} "
                            f"<span class='src-tag'>[{html_lib.escape(str(fm.get('src', '')))}]</span></li>"
                        )
                    parts.append("</ul>")
                if terms:
                    parts.append("<h3>Terms</h3><table><thead><tr><th>Term</th><th>Meaning</th><th>Source</th></tr></thead><tbody>")
                    for t in terms:
                        parts.append(
                            f"<tr><td><strong>{html_lib.escape(str(t.get('term', '')))}</strong></td>"
                            f"<td>{html_lib.escape(str(t.get('meaning', '')))}</td>"
                            f"<td class='src-tag'>{html_lib.escape(str(t.get('src', '')))}</td></tr>"
                        )
                    parts.append("</tbody></table>")
            parts.append("<div class='pagebreak'></div>")

    imp_files = sorted(IMPORTANT_DIR.glob("*.json")) if IMPORTANT_DIR.exists() else []
    if imp_files:
        parts.append("<h1>IMPORTANT QUESTIONS</h1>")
        for imf in imp_files:
            items = json.loads(imf.read_text(encoding="utf-8")).get("questions", [])
            if not items:
                continue
            parts.append(f"<h2>{html_lib.escape(imf.stem.replace('_', ' ').title())}</h2>")
            for idx, q in enumerate(items, 1):
                pts = "".join(f"<li>{html_lib.escape(str(p))}</li>" for p in q.get("marking_points", []))
                parts.append(
                    f"<div class='viva-item'>"
                    f"<div class='pdf-q'>Q{idx} [{html_lib.escape(str(q.get('tier', ''))).upper()} · {html_lib.escape(str(q.get('marks', '')))} marks]: "
                    f"{html_lib.escape(str(q.get('question', '')))} <span class='src-tag'>[{html_lib.escape(str(q.get('src', '')))}]</span></div>"
                    f"<div class='pdf-a'>Why likely: {html_lib.escape(str(q.get('why_likely', '')))}</div>"
                    f"<div class='pdf-a'>Model answer: {html_lib.escape(str(q.get('model_answer', '')))}</div>"
                    + (f"<div class='pdf-a'>Marking points:<ul>{pts}</ul></div>" if pts else "")
                    + "</div>"
                )
        if not important_only:
            parts.append("<div class='pagebreak'></div>")

    if not important_only:
        quiz_files = sorted(QUIZ_DIR.glob("*.json")) if QUIZ_DIR.exists() else []
        if quiz_files:
            parts.append("<h1>QUIZ BANK</h1>")
            for qf in quiz_files:
                items = json.loads(qf.read_text(encoding="utf-8")).get("questions", [])
                if not items:
                    continue
                parts.append(f"<h2>{html_lib.escape(qf.stem.replace('_', ' ').title())}</h2>")
                for idx, q in enumerate(items, 1):
                    opts = " | ".join(html_lib.escape(str(o)) for o in q.get("options", []))
                    parts.append(
                        f"<div class='card-row'>"
                        f"<div class='pdf-q'>Q{idx} ({html_lib.escape(str(q.get('type', 'mcq')))} · {html_lib.escape(str(q.get('difficulty', '')))}): "
                        f"{html_lib.escape(str(q.get('question', '')))}</div>"
                        + (f"<div class='pdf-a'>Options: {opts}</div>" if opts else "")
                        + f"<div class='pdf-a'>Answer: {html_lib.escape(str(q.get('answer', '')))} — {html_lib.escape(str(q.get('explanation', '')))} "
                        f"<span class='src-tag'>[{html_lib.escape(str(q.get('src', '')))}]</span></div>"
                        f"</div>"
                    )
            parts.append("<div class='pagebreak'></div>")

        card_files = sorted(CARDS_DIR.glob("*.json")) if CARDS_DIR.exists() else []
        if card_files:
            parts.append("<h1>FLASHCARD LIST</h1>")
            for cf in card_files:
                cards = json.loads(cf.read_text(encoding="utf-8")).get("cards", [])
                if not cards:
                    continue
                parts.append(f"<h2>{html_lib.escape(cf.stem.replace('_', ' ').title())}</h2>")
                for idx, c in enumerate(cards, 1):
                    parts.append(
                        f"<div class='card-row'>"
                        f"<div class='pdf-q'>Q{idx} (L{html_lib.escape(str(c.get('level', '')))}): {html_lib.escape(str(c.get('front', '')))}</div>"
                        f"<div class='pdf-a'>A: {html_lib.escape(str(c.get('back', '')))} <span class='src-tag'>[{html_lib.escape(str(c.get('src', '')))}]</span></div>"
                        f"</div>"
                    )
            parts.append("<div class='pagebreak'></div>")

        viva_files = sorted(VIVA_DIR.glob("*.json")) if VIVA_DIR.exists() else []
        if viva_files:
            parts.append("<h1>VIVA QUESTION BANK</h1>")
            for vf in viva_files:
                items = json.loads(vf.read_text(encoding="utf-8")).get("viva", [])
                if not items:
                    continue
                parts.append(f"<h2>{html_lib.escape(vf.stem.replace('_', ' ').title())}</h2>")
                for idx, item in enumerate(items, 1):
                    fu_html = "".join(
                        f"<li>{html_lib.escape(str(fu))}</li>" for fu in item.get("followups", []) if fu
                    )
                    parts.append(
                        f"<div class='viva-item'>"
                        f"<div class='pdf-q'>Q{idx} (L{html_lib.escape(str(item.get('level', '')))}): {html_lib.escape(str(item.get('q', '')))} "
                        f"<span class='src-tag'>[{html_lib.escape(str(item.get('src', '')))}]</span></div>"
                        f"<div class='pdf-a'>Model answer: {html_lib.escape(str(item.get('model_answer', '')))}</div>"
                        + (f"<div class='pdf-a'>Follow-ups:<ul>{fu_html}</ul></div>" if fu_html else "")
                        + "</div>"
                    )

    css = (BASE_DIR / "app" / "print.css").read_text(encoding="utf-8")
    doc_html = (
        "<!DOCTYPE html><html><head><meta charset='utf-8'>"
        "<title>My Study Guide</title>"
        f"<style>{css}</style></head><body>{''.join(parts)}</body></html>"
    )
    stem = "important_questions" if important_only else "guide"
    html_out = BUILD_DIR / f"{stem}.html"
    pdf_out = BUILD_DIR / f"{stem}.pdf"
    html_out.write_text(doc_html, encoding="utf-8")
    print(f"Wrote {html_out}")
    pdf_ok = _render_pdf(html_out, pdf_out, doc_html)
    return {"html": f"/build/{stem}.html", "pdf": f"/build/{stem}.pdf" if pdf_ok else None}


def build_exam_paper(
    title: str,
    questions: list[dict],
    total_marks: int,
    minutes: int,
    include_answers: bool = False,
) -> dict:
    """Build a printable university-style examination paper (HTML + PDF) from mock exam questions."""
    BUILD_DIR.mkdir(parents=True, exist_ok=True)
    safe_title = html_lib.escape(title or "Examination Paper")

    q_blocks = []
    ans_blocks = []
    for idx, q in enumerate(questions, 1):
        marks = html_lib.escape(str(q.get("max_marks", 5)))
        q_text = html_lib.escape(str(q.get("question", "")))
        src = html_lib.escape(str(q.get("src", "")))
        lines_count = 3 if int(q.get("max_marks", 5)) <= 3 else (5 if int(q.get("max_marks", 5)) <= 5 else 8)
        blank_lines = "".join("<div class='ans-line'></div>" for _ in range(lines_count))
        q_blocks.append(
            f"<div class='viva-item'>"
            f"<div class='pdf-q'>Q{idx}. {q_text} [{marks} marks] "
            f"<span class='src-tag'>[{src}]</span></div>"
            f"{blank_lines}"
            f"</div>"
        )
        if include_answers:
            model_ans = html_lib.escape(str(q.get("model_answer", "")))
            pts = "".join(f"<li>{html_lib.escape(str(p))}</li>" for p in q.get("marking_points", []) if p)
            ans_blocks.append(
                f"<div class='viva-item'>"
                f"<div class='pdf-a'><span class='pdf-q'>Q{idx} ({marks} marks):</span> {model_ans}</div>"
                + (f"<ul class='pdf-a'>{pts}</ul>" if pts else "")
                + "</div>"
            )

    extra_css = (
        ".paper-head { border-bottom: 2px solid #1e2421; padding-bottom: 8pt; margin-bottom: 14pt; }\n"
        ".paper-meta { display: flex; justify-content: space-between; font-size: 10pt; margin: 6pt 0; }\n"
        ".ans-line { border-bottom: 1px dotted #999999; height: 20pt; }\n"
    )
    css = (BASE_DIR / "app" / "print.css").read_text(encoding="utf-8") + "\n" + extra_css

    body_parts = [
        "<div class='paper-head'>",
        f"<h1 style='border:none; margin:0; text-align:center;'>LearnNest — {safe_title}</h1>",
        "<div class='paper-meta'>"
        f"<span><strong>Time Allowed:</strong> {int(minutes)} Minutes</span>"
        f"<span><strong>Total Marks:</strong> {int(total_marks)}</span>"
        "</div>",
        "<div class='paper-meta'>"
        "<span><strong>Name:</strong> ____________________________</span>"
        "<span><strong>Roll No:</strong> __________________</span>"
        "</div>",
        "<p style='font-size:9.5pt; margin:6pt 0 0;'><em>Instructions: Attempt all questions. Marks are shown in brackets.</em></p>",
        "</div>",
        *q_blocks,
    ]

    if include_answers and ans_blocks:
        body_parts.extend(["<div class='pagebreak'></div>", "<h1>Answer Key &amp; Marking Scheme</h1>", *ans_blocks])

    doc_html = (
        "<!DOCTYPE html><html><head><meta charset='utf-8'>"
        f"<title>LearnNest — {safe_title}</title>"
        f"<style>{css}</style></head><body>{''.join(body_parts)}</body></html>"
    )
    html_out = BUILD_DIR / "exam_paper.html"
    pdf_out = BUILD_DIR / "exam_paper.pdf"
    html_out.write_text(doc_html, encoding="utf-8")
    print(f"Wrote {html_out}")
    pdf_ok = _render_pdf(html_out, pdf_out, doc_html)
    return {"html": "/build/exam_paper.html", "pdf": "/build/exam_paper.pdf" if pdf_ok else None}


if __name__ == "__main__":
    build()
