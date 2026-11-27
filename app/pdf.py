"""PDF validation, text extraction and chunking."""

import io
import re
from dataclasses import dataclass
from pathlib import PurePath

from pypdf import PdfReader
from pypdf.errors import PdfReadError


class PDFError(ValueError):
    """Raised when an uploaded file is not a usable PDF."""


@dataclass(frozen=True)
class Chunk:
    source: str
    page: int  # 1-based
    text: str


def safe_filename(name: str | None) -> str:
    base = PurePath(name or "document.pdf").name
    base = re.sub(r"[^\w.\- ]", "_", base).strip() or "document.pdf"
    return base[:100]


def extract_pages(data: bytes, max_pages: int) -> list[str]:
    """Return the text of each page. CPU-bound: call from a worker thread."""
    if not data.startswith(b"%PDF-"):
        raise PDFError("not a PDF file")
    try:
        reader = PdfReader(io.BytesIO(data))
        if reader.is_encrypted:
            raise PDFError("password-protected PDFs are not supported")
        if len(reader.pages) > max_pages:
            raise PDFError(f"too many pages ({len(reader.pages)} > {max_pages})")
        return [page.extract_text() or "" for page in reader.pages]
    except PDFError:
        raise
    except (PdfReadError, ValueError, KeyError, TypeError) as exc:
        raise PDFError("the PDF could not be read") from exc


def split_text(text: str, size: int, overlap: int) -> list[str]:
    """Split text into ~size-char chunks, preferring paragraph/sentence/word breaks."""
    text = re.sub(r"[ \t]+", " ", text).strip()
    chunks: list[str] = []
    start = 0
    while start < len(text):
        end = min(start + size, len(text))
        if end < len(text):
            for sep in ("\n\n", "\n", ". ", " "):
                idx = text.rfind(sep, start + size // 2, end)
                if idx != -1:
                    end = idx + len(sep)
                    break
        piece = text[start:end].strip()
        if piece:
            chunks.append(piece)
        if end >= len(text):
            break
        start = max(end - overlap, start + 1)
    return chunks


def chunk_pages(source: str, pages: list[str], size: int, overlap: int) -> list[Chunk]:
    return [
        Chunk(source=source, page=i, text=piece)
        for i, page_text in enumerate(pages, start=1)
        for piece in split_text(page_text, size, overlap)
    ]
