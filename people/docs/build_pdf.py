r"""Render docs/*.md to PDF next to them (Markdown -> HTML -> Chrome headless print).

Usage: venv/bin/python docs/build_pdf.py [file.md ...]   (needs: pip install markdown)
       venv\Scripts\python docs\build_pdf.py              (Windows)
Images are referenced relative to docs/ (e.g. img/x.png).
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

import markdown

DOCS = Path(__file__).resolve().parent


def find_chrome():
    """CHROME env var, else the usual install location on macOS / Windows / Linux."""
    candidates = [
        os.environ.get("CHROME"),
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        *(Path(os.environ[v]) / "Google/Chrome/Application/chrome.exe"
          for v in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA") if os.environ.get(v)),
        shutil.which("google-chrome"), shutil.which("chromium"), shutil.which("chrome"),
    ]
    for c in candidates:
        if c and Path(c).is_file():
            return str(c)
    sys.exit("Chrome not found: set CHROME=/path/to/chrome")


CSS = """
@page { size: A4; margin: 16mm 14mm 18mm; }
body { font-family: -apple-system, "Helvetica Neue", "Segoe UI", Arial, sans-serif; font-size: 10.5pt; line-height: 1.5; color: #1d2330; }
h1 { font-size: 22pt; margin: 0 0 4pt; color: #102a56; }
h2 { font-size: 15pt; margin-top: 18pt; padding-bottom: 3pt; border-bottom: 2px solid #2563eb; color: #102a56; page-break-after: avoid; }
h3 { font-size: 12pt; margin-top: 12pt; color: #1e3a8a; page-break-after: avoid; }
table { border-collapse: collapse; width: 100%; margin: 6pt 0 10pt; font-size: 9pt; }
tr { page-break-inside: avoid; }
th, td { border: 1px solid #d0d5dd; padding: 4pt 6pt; vertical-align: top; text-align: left; }
th { background: #eef2ff; }
code { font-family: Menlo, Consolas, monospace; font-size: 8.5pt; background: #f2f4f7; padding: 0 2pt; border-radius: 3px; }
pre { background: #f6f8fa; border: 1px solid #e4e7ec; border-radius: 6px; padding: 8pt; font-size: 8pt; line-height: 1.35; white-space: pre; overflow: hidden; page-break-inside: avoid; }
pre code { background: none; padding: 0; }
img { max-width: 100%; max-height: 210mm; display: block; margin: 6pt auto 2pt; border: 1px solid #d0d5dd; border-radius: 6px; page-break-inside: avoid; }
p:has(> img) { text-align: center; color: #667085; font-size: 9pt; page-break-inside: avoid; }
blockquote { margin: 8pt 0; padding: 6pt 10pt; background: #fffaeb; border-left: 3px solid #f79009; color: #4d3a0b; }
hr { border: 0; border-top: 1px solid #e4e7ec; margin: 12pt 0; }
a { color: #2563eb; text-decoration: none; }
li { margin: 2pt 0; }
"""


def build(md_path: Path):
    text = md_path.read_text(encoding="utf-8")
    body = markdown.markdown(text, extensions=["tables", "fenced_code", "toc", "sane_lists"])
    title = text.splitlines()[0].lstrip("# ").strip()
    html_path = DOCS / f".{md_path.stem}.html"
    html_path.write_text(f'<!doctype html><html lang="vi"><head><meta charset="utf-8"><title>{title}</title>'
                         f"<style>{CSS}</style></head><body>{body}</body></html>", encoding="utf-8")
    pdf = md_path.with_suffix(".pdf")
    subprocess.run([find_chrome(), "--headless=new", "--disable-gpu", "--no-pdf-header-footer", "--allow-file-access-from-files",
                    f"--print-to-pdf={pdf}", html_path.as_uri()], capture_output=True)
    html_path.unlink()
    print(pdf, pdf.stat().st_size // 1024, "KB")


if __name__ == "__main__":
    files = [Path(a).resolve() for a in sys.argv[1:]] or sorted(DOCS.glob("*.md"))
    for f in files:
        build(f)
