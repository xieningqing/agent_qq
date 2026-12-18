from __future__ import annotations

import csv
import json
import zipfile
from pathlib import Path
from typing import Any
from xml.etree import ElementTree

MAX_TEXT_CHARS = 18000


def _clip(text: str, limit: int = MAX_TEXT_CHARS) -> tuple[str, bool]:
    if len(text) <= limit:
        return text, False
    return text[:limit], True


def read_document(path: str | Path) -> dict[str, Any]:
    target = Path(path)
    if not target.exists() or not target.is_file():
        return {"ok": False, "error": f"文件不存在：{target.name}"}
    suffix = target.suffix.lower()
    try:
        if suffix in (".txt", ".md", ".json", ".yaml", ".yml", ".log", ".py", ".ts", ".js", ".css", ".html"):
            text = target.read_text(encoding="utf-8", errors="replace")
            clipped, truncated = _clip(text)
            return {"ok": True, "type": "text", "name": target.name, "text": clipped, "truncated": truncated}
        if suffix == ".csv":
            rows: list[list[str]] = []
            with target.open("r", encoding="utf-8-sig", errors="replace", newline="") as fh:
                for i, row in enumerate(csv.reader(fh)):
                    rows.append(row)
                    if i >= 200:
                        break
            text, truncated = _clip(json.dumps(rows[:201], ensure_ascii=False))
            return {"ok": True, "type": "csv", "name": target.name, "rows": min(len(rows), 201), "text": text, "truncated": truncated}
        if suffix == ".pdf":
            try:
                from pypdf import PdfReader  # type: ignore
            except ImportError:
                return {"ok": False, "error": "PDF 解析组件不可用（请安装 pypdf）"}
            reader = PdfReader(str(target))
            pages = []
            for index, page in enumerate(reader.pages[:40]):
                content = (page.extract_text() or "").strip()
                if content:
                    pages.append(f"[第 {index + 1} 页]\n{content}")
            text = "\n\n".join(pages)
            if not text.strip():
                return {"ok": False, "error": "这份 PDF 没有可提取文字，可能是扫描件；可以发图片给视觉模型"}
            clipped, truncated = _clip(text)
            return {"ok": True, "type": "pdf", "name": target.name, "pages": len(reader.pages), "text": clipped, "truncated": truncated}
        if suffix == ".docx":
            try:
                from docx import Document  # type: ignore
            except ImportError:
                return {"ok": False, "error": "DOCX 解析组件不可用（请安装 python-docx）"}
            doc = Document(str(target))
            parts = [p.text for p in doc.paragraphs if p.text.strip()]
            for table in doc.tables[:20]:
                for row in table.rows[:50]:
                    parts.append(" | ".join(cell.text.strip() for cell in row.cells))
            text, truncated = _clip("\n".join(parts))
            return {"ok": True, "type": "docx", "name": target.name, "paragraphs": len(doc.paragraphs), "text": text, "truncated": truncated}
        if suffix == ".pptx":
            try:
                from pptx import Presentation  # type: ignore
            except ImportError:
                return {"ok": False, "error": "PPTX 解析组件不可用（请安装 python-pptx）"}
            deck = Presentation(str(target))
            slides = []
            for index, slide in enumerate(deck.slides[:60]):
                lines = [shape.text.strip() for shape in slide.shapes if hasattr(shape, "text") and shape.text and shape.text.strip()]
                slides.append(f"[第 {index + 1} 页]\n" + "\n".join(lines))
            text, truncated = _clip("\n\n".join(slides))
            return {"ok": True, "type": "pptx", "name": target.name, "slides": len(deck.slides), "text": text, "truncated": truncated}
        if suffix == ".xlsx":
            try:
                import openpyxl  # type: ignore
            except ImportError:
                return {"ok": False, "error": "XLSX 解析组件不可用（请安装 openpyxl）"}
            book = openpyxl.load_workbook(str(target), data_only=True, read_only=True)
            sheets = []
            for sheet in book.worksheets[:12]:
                rows = []
                for row in sheet.iter_rows(min_row=1, max_row=60, values_only=True):
                    rows.append(["" if v is None else str(v) for v in row[:30]])
                sheets.append({"name": sheet.title, "rows": sheet.max_row, "columns": sheet.max_column, "sample": rows})
            book.close()
            text, truncated = _clip(json.dumps(sheets, ensure_ascii=False))
            return {"ok": True, "type": "xlsx", "name": target.name, "sheets": sheets, "text": text, "truncated": truncated}
        if suffix in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"):
            return {"ok": True, "type": "image", "name": target.name, "path": str(target), "note": "图片请通过视觉模型识别，或使用下方文件工具生成图片/文档。"}
        if suffix == ".zip":
            with zipfile.ZipFile(target) as archive:
                names = archive.namelist()[:100]
            return {"ok": True, "type": "zip", "name": target.name, "entries": names, "text": "\n".join(names)}
        return {"ok": False, "error": f"暂不支持读取 .{suffix or 'unknown'} 类型"}
    except Exception as exc:  # noqa: BLE001 - parsing failures become clear user-facing errors
        return {"ok": False, "name": target.name, "error": f"{type(exc).__name__}: {exc}"}


def read_attachment(path: str | Path, max_chars: int = 4000) -> dict[str, Any]:
    result = read_document(path)
    if result.get("ok") and isinstance(result.get("text"), str) and len(result["text"]) > max_chars:
        result = {**result, "text": result["text"][:max_chars], "truncated": True}
    return result


def make_chart(rows: list[dict[str, Any]], output_dir: Path, series_column: str = "", value_column: str = "", title: str = "") -> dict[str, Any]:
    """Builds a simple bar chart PNG from tabular rows. Pure Python + Pillow."""
    if not rows:
        return {"ok": False, "error": "没有可用数据"}
    keys = list(rows[0].keys())
    label_key = series_column if series_column in keys else keys[0]
    value_key = value_column if value_column in keys else (
        next((k for k in keys if k != label_key), "")
    )
    if not value_key:
        return {"ok": False, "error": "需要至少两列数据"}
    points: list[tuple[str, float]] = []
    for row in rows:
        try:
            points.append((str(row.get(label_key, "")), float(str(row.get(value_key, "0")).replace(",", ""))))
        except ValueError:
            continue
    if not points:
        return {"ok": False, "error": "数值列没有可解析的数字"}
    from PIL import Image, ImageDraw

    width, height = 900, 480
    img = Image.new("RGB", (width, height), "#ffffff")
    draw = ImageDraw.Draw(img)
    draw.text((40, 24), title or f"{value_key} by {label_key}", fill="#111827")
    top = max(v for _, v in points) or 1
    bar_width = max(12, min(80, (width - 90) // max(1, len(points)) - 8))
    for index, (label, value) in enumerate(points[:30]):
        x = 50 + index * (bar_width + 8)
        bar_h = int((height - 120) * (value / top))
        draw.rectangle([x, height - 60 - bar_h, x + bar_width, height - 60], fill="#0f766e")
        draw.text((x, height - 48), value_text(value), fill="#111827")
        draw.text((x, height - 30), label[:12], fill="#667085")
    output_dir.mkdir(parents=True, exist_ok=True)
    out = output_dir / "chart.png"
    img.save(out)
    return {"ok": True, "path": str(out), "name": out.name, "points": len(points)}


def value_text(v: float) -> str:
    return str(int(v)) if float(v).is_integer() else f"{v:.2f}"


def export_docx(title: str, paragraphs: list[str], output_dir: Path) -> dict[str, Any]:
    try:
        from docx import Document  # type: ignore
    except ImportError:
        return {"ok": False, "error": "python-docx 不可用"}
    doc = Document()
    doc.add_heading(title or "文档", level=0)
    for para in paragraphs:
        doc.add_paragraph(str(para))
    output_dir.mkdir(parents=True, exist_ok=True)
    out = output_dir / "document.docx"
    doc.save(str(out))
    return {"ok": True, "path": str(out), "name": out.name}


def export_xlsx(sheets: dict[str, list[list[Any]]], output_dir: Path) -> dict[str, Any]:
    try:
        import openpyxl  # type: ignore
    except ImportError:
        return {"ok": False, "error": "openpyxl 不可用"}
    book = openpyxl.Workbook()
    book.remove(book.active)
    for name, rows in sheets.items():
        ws = book.create_sheet(title=str(name)[:31] or "Sheet1")
        for row in rows:
            ws.append(row)
    output_dir.mkdir(parents=True, exist_ok=True)
    out = output_dir / "result.xlsx"
    book.save(str(out))
    return {"ok": True, "path": str(out), "name": out.name}
