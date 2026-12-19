"""Step 1 & 2: Ingest lecture files (PDF, PPTX, PPT, images, captions) into JSON text units."""

import argparse
import base64
import json
import pathlib
import shutil
import subprocess
import sys

import io

try:
    import fitz  # PyMuPDF
except ImportError:
    fitz = None

from PIL import Image
from pptx import Presentation
from pypdf import PdfReader
import pytesseract

BASE_DIR = pathlib.Path(__file__).resolve().parent
RAW = BASE_DIR / "raw"
OUT = BASE_DIR / "work" / "text"


def _has_tesseract() -> bool:
    return shutil.which("tesseract") is not None


def _ocr_image(img: Image.Image) -> str:
    if not _has_tesseract():
        return ""
    return pytesseract.image_to_string(img).strip()


def _vision_describe(image_bytes: bytes, model: str) -> str:
    """Use a local multimodal Ollama model to describe a diagram or slide image."""
    import ollama

    b64 = base64.b64encode(image_bytes).decode("ascii")
    resp = ollama.chat(
        model=model,
        messages=[
            {
                "role": "user",
                "content": (
                    "Describe this diagram, slide, or whiteboard image step by step. "
                    "Transcribe any text, labels, equations, and numbers exactly."
                ),
                "images": [b64],
            }
        ],
        options={"temperature": 0.2},
    )
    return resp["message"]["content"].strip()


def _label(path: pathlib.Path, root: pathlib.Path | None = None) -> str:
    if root is not None:
        try:
            return path.relative_to(root).as_posix()
        except ValueError:
            pass
    return path.name


def from_pdf(
    path: pathlib.Path,
    use_vision: bool = False,
    vision_model: str = "qwen3.5:9b",
    root: pathlib.Path | None = None,
) -> list[dict]:
    """Extract text per PDF page (PyMuPDF if available, else pypdf), falling back to OCR/vision on scanned pages."""
    units = []
    label = _label(path, root)
    if fitz is not None:
        doc = fitz.open(path)
        for i, page in enumerate(doc, 1):
            text = page.get_text().strip()
            if len(text) < 30:
                pix = page.get_pixmap(dpi=200)
                img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
                ocr_text = _ocr_image(img)
                if ocr_text:
                    text = ocr_text
                elif use_vision:
                    text = _vision_describe(pix.tobytes("png"), vision_model)
                elif not _has_tesseract() and not text:
                    print(
                        f"  [warn] {label} p.{i} looks scanned (<30 chars) and tesseract is not installed.",
                        file=sys.stderr,
                    )
            units.append({"src": f"{label} p.{i}", "text": text})
        return units

    reader = PdfReader(str(path))
    for i, page in enumerate(reader.pages, 1):
        text = (page.extract_text() or "").strip()
        if len(text) < 30 and getattr(page, "images", None):
            img_texts = []
            for img_file in page.images:
                try:
                    img = Image.open(io.BytesIO(img_file.data))
                    ocr_text = _ocr_image(img)
                    if ocr_text:
                        img_texts.append(ocr_text)
                    elif use_vision:
                        img_texts.append(_vision_describe(img_file.data, vision_model))
                except Exception:
                    continue
            if img_texts:
                text = "\n".join(img_texts).strip()
            elif not _has_tesseract() and not text:
                print(
                    f"  [warn] {label} p.{i} looks scanned (<30 chars) and tesseract/pymupdf is not installed.",
                    file=sys.stderr,
                )
        units.append({"src": f"{label} p.{i}", "text": text})
    return units


def from_pptx(path: pathlib.Path, root: pathlib.Path | None = None) -> list[dict]:
    """Extract text frames, tables, and speaker notes from each slide."""
    units = []
    label = _label(path, root)
    prs = Presentation(path)
    for i, slide in enumerate(prs.slides, 1):
        parts = []
        for shape in slide.shapes:
            if shape.has_text_frame:
                txt = shape.text_frame.text.strip()
                if txt:
                    parts.append(txt)
            if getattr(shape, "has_table", False) and shape.has_table:
                for row in shape.table.rows:
                    parts.append(" | ".join(c.text.strip() for c in row.cells))
        if slide.has_notes_slide:
            notes = slide.notes_slide.notes_text_frame.text.strip()
            if notes:
                parts.append("SPEAKER NOTES: " + notes)
        units.append({"src": f"{label} slide {i}", "text": "\n".join(parts).strip()})
    return units


def from_image(
    path: pathlib.Path,
    use_vision: bool = False,
    vision_model: str = "qwen3.5:9b",
    root: pathlib.Path | None = None,
) -> list[dict]:
    """Extract text from an image via OCR, optionally enriched with vision description."""
    label = _label(path, root)
    img = Image.open(path)
    text = _ocr_image(img)
    if use_vision and len(text) < 40:
        desc = _vision_describe(path.read_bytes(), vision_model)
        text = f"{text}\n\n[VISUAL DESCRIPTION]\n{desc}".strip() if text else desc
    elif not text and not _has_tesseract():
        print(
            f"  [warn] Skipping OCR for {label}: tesseract is not installed (run with --vision or add caption.txt).",
            file=sys.stderr,
        )
    return [{"src": label, "text": text}]


def convert_ppt(path: pathlib.Path) -> pathlib.Path | None:
    """Convert legacy .ppt to .pptx using LibreOffice if available."""
    if shutil.which("soffice") is None:
        print(
            f"  [warn] Cannot convert {path.name}: LibreOffice (soffice) is not installed.",
            file=sys.stderr,
        )
        return None
    subprocess.run(
        ["soffice", "--headless", "--convert-to", "pptx", "--outdir", str(path.parent), str(path)],
        check=True,
    )
    return path.with_suffix(".pptx")


def from_captions(path: pathlib.Path, root: pathlib.Path | None = None) -> list[dict]:
    """Read optional manual diagram captions from caption.txt (Section 3)."""
    text = path.read_text(encoding="utf-8").strip()
    return [{"src": _label(path, root), "text": text}] if text else []


def chunk(units: list[dict], max_words: int = 800) -> list[list[dict]]:
    """Group units into chunks of roughly 600-900 words without splitting a unit."""
    chunks, cur, n = [], [], 0
    for u in units:
        w = len(u["text"].split())
        if cur and n + w > max_words:
            chunks.append(cur)
            cur, n = [], 0
        cur.append(u)
        n += w
    if cur:
        chunks.append(cur)
    return chunks


def ingest_lecture(
    lecture_dir: pathlib.Path,
    use_vision: bool = False,
    vision_model: str = "qwen3.5:9b",
) -> list[dict]:
    """Recursively extract all supported files inside a lecture directory without failing on a single bad file."""
    OUT.mkdir(parents=True, exist_ok=True)
    units: list[dict] = []
    files = sorted(p for p in lecture_dir.rglob("*") if p.is_file())
    for f in files:
        rel_parts = f.relative_to(lecture_dir).parts
        if any(part.startswith(".") for part in rel_parts):
            continue
        ext = f.suffix.lower()
        try:
            if ext == ".ppt":
                converted = convert_ppt(f)
                if converted is None or not converted.exists():
                    continue
                f = converted
                ext = ".pptx"
            if ext == ".pdf":
                units.extend(from_pdf(f, use_vision=use_vision, vision_model=vision_model, root=lecture_dir))
            elif ext == ".pptx":
                units.extend(from_pptx(f, root=lecture_dir))
            elif ext in (".png", ".jpg", ".jpeg", ".webp"):
                units.extend(from_image(f, use_vision=use_vision, vision_model=vision_model, root=lecture_dir))
            elif f.name.lower() == "caption.txt" or ext in (".txt", ".md"):
                units.extend(from_captions(f, root=lecture_dir))
        except Exception as exc:
            print(f"  [error] Failed reading {_label(f, lecture_dir)}: {exc}", file=sys.stderr)
            continue
    out_path = OUT / f"{lecture_dir.name}.json"
    out_path.write_text(json.dumps(units, indent=2, ensure_ascii=False), encoding="utf-8")
    return units


def main() -> None:
    parser = argparse.ArgumentParser(description="Ingest raw lecture slides, PDFs, and images.")
    parser.add_argument("--lecture", help="Process only one lecture folder inside raw/")
    parser.add_argument("--vision", action="store_true", help="Use local Ollama vision model for low-text pages/images")
    parser.add_argument("--vision-model", default="qwen3.5:9b", help="Vision model tag in Ollama")
    args = parser.parse_args()

    RAW.mkdir(parents=True, exist_ok=True)
    targets = [RAW / args.lecture] if args.lecture else [p for p in sorted(RAW.iterdir()) if p.is_dir()]
    if not targets:
        print(f"No lecture folders found in {RAW}. Put slides/PDFs inside raw/<lecture_name>/.")
        return

    for lec in targets:
        if not lec.is_dir():
            print(f"Lecture folder not found: {lec}", file=sys.stderr)
            continue
        units = ingest_lecture(lec, use_vision=args.vision, vision_model=args.vision_model)
        print(f"{lec.name}: {len(units)} units -> {OUT / f'{lec.name}.json'}")


if __name__ == "__main__":
    main()
