"""Smoke test script: verifies /health (incl. power), /favicon.ico, folder /upload with 2 PDFs + 1 image, file delete, /progress, /api/export, and /api/data."""

import io
import shutil
from pathlib import Path
from fastapi.testclient import TestClient
from PIL import Image
from pypdf import PdfWriter

from server import AUDIO_DIR, PROGRESS_FILE, RAW_DIR, TEXT_DIR, app

client = TestClient(app)


def _make_pdf_bytes() -> bytes:
    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


def _make_png_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), color=(240, 240, 240)).save(buf, format="PNG")
    return buf.getvalue()


def main() -> None:
    test_lec = "_test_upload_sample"
    target_dir = RAW_DIR / test_lec
    text_file = TEXT_DIR / f"{test_lec}.json"
    if target_dir.exists():
        shutil.rmtree(target_dir)

    prev_progress = PROGRESS_FILE.read_text(encoding="utf-8") if PROGRESS_FILE.exists() else None

    try:
        fav = client.get("/favicon.ico")
        assert fav.status_code == 204, f"Expected 204 for /favicon.ico, got {fav.status_code}"

        for pwa_path in ("/manifest.webmanifest", "/sw.js", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"):
            pwa_res = client.get(pwa_path)
            assert pwa_res.status_code == 200, f"Expected 200 for {pwa_path}, got {pwa_res.status_code}"

        health = client.get("/health")
        assert health.status_code == 200
        hdata = health.json()
        assert "ollama" in hdata and "models" in hdata and "power" in hdata and "auto_worker" in hdata

        aw_res = client.get("/api/auto-worker")
        assert aw_res.status_code == 200 and "enabled" in aw_res.json()
        aw_toggle = client.post("/api/auto-worker", json={"enabled": True})
        assert aw_toggle.status_code == 200 and aw_toggle.json()["enabled"] is True

        pdf_bytes = _make_pdf_bytes()
        png_bytes = _make_png_bytes()

        # Upload folder containing 2 PDFs + 1 image + 1 hidden + 1 bad ext + 1 traversal
        files = [
            ("files", ("part1.pdf", pdf_bytes, "application/pdf")),
            ("files", ("part2.pdf", pdf_bytes, "application/pdf")),
            ("files", ("diagram.png", png_bytes, "image/png")),
            ("files", (".DS_Store", b"junk", "application/octet-stream")),
            ("files", ("script.exe", b"nope", "application/octet-stream")),
            ("files", ("evil.txt", b"bad", "text/plain")),
        ]
        rel_paths = [
            f"{test_lec}/part1.pdf",
            f"{test_lec}/sub/part2.pdf",
            f"{test_lec}/diagram.png",
            f"{test_lec}/.DS_Store",
            f"{test_lec}/script.exe",
            "../evil.txt",
        ]
        res = client.post("/upload", files=files, data={"rel_paths": rel_paths, "lecture": "fallback"})
        assert res.status_code == 200, res.text
        payload = res.json()
        assert len(payload["saved"]) == 3, f"Expected 3 saved files (2 PDFs + 1 image), got {payload}"
        assert len(payload["skipped"]) == 3, f"Expected 3 skipped files, got {payload}"
        assert payload["lecture_stats"][0]["files_count"] == 3
        assert payload["lecture_stats"][0]["units_count"] == 3

        # Duplicate filename collision -> appends _1
        res2 = client.post(
            "/upload",
            files=[("files", ("part1.pdf", pdf_bytes, "application/pdf"))],
            data={"rel_paths": [f"{test_lec}/part1.pdf"], "lecture": "fallback"},
        )
        assert res2.status_code == 200
        assert res2.json()["saved"][0]["saved_as"].endswith("part1_1.pdf")

        # Delete single uploaded file -> counts drop from 4 to 3
        del_res = client.delete(f"/api/lecture/{test_lec}/file", params={"path": "part1_1.pdf"})
        assert del_res.status_code == 200, del_res.text
        assert del_res.json()["files_count"] == 3

        data_res = client.get("/api/data")
        assert data_res.status_code == 200
        lecs = {l["id"]: l for l in data_res.json()["lectures"]}
        assert test_lec in lecs
        assert "part1.pdf" in lecs[test_lec]["raw_files"]
        assert "sub/part2.pdf" in lecs[test_lec]["raw_files"]
        assert "diagram.png" in lecs[test_lec]["raw_files"]

        prog_res = client.post("/progress", json={test_lec: {"quiz_right": 2, "quiz_wrong": 1, "card_right": 0, "card_wrong": 0, "viva_scores": []}})
        assert prog_res.status_code == 200
        assert test_lec in client.get("/progress").json()

        exp_res = client.post("/api/export", json={"important_only": False})
        assert exp_res.status_code == 200
        assert exp_res.json()["html"] == "/build/guide.html"

        paper_res = client.post(
            "/api/export/paper",
            json={
                "title": "Sample Paper",
                "questions": [{"question": "Explain gradient descent.", "model_answer": "Iterative optimization.", "marking_points": ["Minimizes loss"], "max_marks": 5, "src": "Slide 1"}],
                "total_marks": 5,
                "minutes": 15,
                "include_answers": True,
            },
        )
        assert paper_res.status_code == 200
        assert paper_res.json()["html"] == "/build/exam_paper.html"

        tts_upload = client.post(
            "/upload",
            files=[("files", ("notes.txt", b"Keys connect a shaft and a hub to prevent relative motion.", "text/plain"))],
            data={"rel_paths": [f"{test_lec}/notes.txt"], "lecture": "fallback", "auto_process": "false"},
        )
        assert tts_upload.status_code == 200
        tts_res = client.post("/api/tts", json={"lecture": test_lec, "source": "pdf", "rate": 180})
        assert tts_res.status_code == 200, tts_res.text
        assert tts_res.json()["url"].endswith(".m4a")

        # Delete entire lecture endpoint
        del_lec_res = client.delete(f"/api/lecture/{test_lec}")
        assert del_lec_res.status_code == 200, del_lec_res.text
        assert del_lec_res.json().get("deleted_lecture") == test_lec
        lecs_after = [l["id"] for l in client.get("/api/data").json()["lectures"]]
        assert test_lec not in lecs_after

        print("ALL ROUTE & 2-PDF+1-IMAGE FOLDER UPLOAD TESTS PASSED:", len(payload["saved"]), "saved,", len(payload["skipped"]), "skipped")
    finally:
        if target_dir.exists():
            shutil.rmtree(target_dir)
        if text_file.exists():
            text_file.unlink()
        tts_audio = AUDIO_DIR / f"{test_lec}_pdf.m4a"
        if tts_audio.exists():
            tts_audio.unlink()
        build_dir = Path(__file__).parent / "build"
        has_real_lectures = RAW_DIR.exists() and any(
            p.is_dir() and not p.name.startswith(("_", ".")) for p in RAW_DIR.iterdir()
        )
        if build_dir.exists() and not has_real_lectures:
            for fname in ("guide.html", "guide.pdf", "exam_paper.html", "exam_paper.pdf", "important_questions.html", "important_questions.pdf"):
                p = build_dir / fname
                if p.exists():
                    p.unlink()
        if prev_progress is not None:
            PROGRESS_FILE.write_text(prev_progress, encoding="utf-8")
        elif PROGRESS_FILE.exists():
            PROGRESS_FILE.unlink()


if __name__ == "__main__":
    main()
