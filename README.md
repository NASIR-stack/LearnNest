# LearnNest

A calm, 100% offline-first study workspace powered by FastAPI, plain HTML/CSS/JS, and local Ollama (`qwen2.5:0.5b`, `qwen3.5:9b`, or any installed model), with offline macOS/browser Read Aloud TTS and installable PWA support.

## Folder Layout
- `raw/<lecture_name>/` — Uploaded or dropped lecture folders/files (`.pdf`, `.ppt`, `.pptx`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.txt`, `.md`). Sub-folder structures are preserved inside each lecture folder.
- `work/` — Generated study artifacts:
  - `text/<lecture>.json` — Extracted per-page/per-slide source units
  - `lessons/<lecture>.md` & `lessons/<lecture>.check.md` — ELI5 lessons + fact-check reports
  - `checklists/<lecture>.md` — Last-minute revision sheets
  - `cards/<lecture>.json` — Spaced-repetition flashcards
  - `viva/<lecture>.json` — Oral exam questions + model answers
  - `quiz/<lecture>.json` — Fact-checked MCQ, True/False, and Fill-in-the-Blank quiz bank
  - `important_questions/<lecture>.json` — Fact-checked 2–3, 5, and 10 mark exam questions
  - `glossary/<lecture>.json` — Terms + one-page formula/rule sheet
  - `concept_map/<lecture>.json` — Hierarchical topic connections
  - `progress.json` — Quiz, card, and viva performance history for Weak Spots
- `app/` — Offline typewriter UI (`index.html`, `style.css`, `print.css`, `app.js`, `fonts/` for JMH Typewriter, `audio/` for optional `.wav`/`.mp3` files).
- `build/` — Exported `guide.html`, `guide.pdf`, `important_questions.html`, `important_questions.pdf`.

## Setup & Run (Offline on Your Laptop)
```bash
git clone https://github.com/NASIR-stack/LearnNest.git
cd LearnNest
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
ollama pull qwen2.5:0.5b
uvicorn server:app --host 127.0.0.1 --port 8000
```
On macOS, you can also double-click **`Start_LearnNest.command`** directly in Finder to launch Ollama, start the server, and open `http://127.0.0.1:8000` automatically. Starts completely clean — drop any PDF, PPTX, TXT, or lecture folder to generate Quiz, Oral Viva, Important Questions, Flashcards, and Study Guides offline.

## CLI Scripts
```bash
# Extract text recursively from raw/<lecture>/
python ingest.py --lecture <lecture_name>

# Generate all features chunk-by-chunk using Ollama
python teach.py --lecture <lecture_name>

# Build full study book HTML + PDF
python build_pdf.py

# Run upload and API route tests
python test_upload.py
```

## Notes
- `requirements-local.txt` and `requirements.txt` contain all local Python dependencies (`FastAPI`, `uvicorn`, `ollama`, `pypdf`, `python-pptx`, `weasyprint`, etc.).
- `python-multipart` is required for `/upload` and is listed in `requirements-local.txt`.
- 100% local & private: all model calls run offline against Ollama on your laptop and never leave your machine.
- JMH Typewriter fonts in `app/fonts/` are for personal use only.
