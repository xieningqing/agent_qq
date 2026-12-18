from __future__ import annotations

import base64
import hashlib
import io
import json
import re
import unicodedata
import uuid
import zipfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import yaml

ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")
MAX_NAME_CHARS = 120
MAX_DESCRIPTION_CHARS = 500
MAX_CONTENT_BYTES = 200_000
MAX_IMPORT_BYTES = 5 * 1024 * 1024
MAX_ARCHIVE_ENTRIES = 100
MAX_ARCHIVE_BYTES = 10 * 1024 * 1024


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _slug(value: str) -> str:
    normalized = unicodedata.normalize("NFKD", value or "").encode("ascii", "ignore").decode("ascii")
    slug = re.sub(r"[^a-zA-Z0-9]+", "-", normalized.lower()).strip("-")
    slug = re.sub(r"-+", "-", slug)[:48].strip("-")
    return slug if slug and ID_RE.fullmatch(slug) else ""


def parse_skill_markdown(text: str, fallback_name: str = "") -> tuple[str, str, str]:
    raw = text.lstrip("\ufeff")
    meta: dict[str, Any] = {}
    body = raw
    if raw.startswith("---"):
        lines = raw.splitlines()
        if lines and lines[0].strip() == "---":
            end = next((i for i in range(1, len(lines)) if lines[i].strip() == "---"), -1)
            if end > 0:
                try:
                    loaded = yaml.safe_load("\n".join(lines[1:end]))
                    if isinstance(loaded, dict):
                        meta = loaded
                except yaml.YAMLError:
                    meta = {}
                body = "\n".join(lines[end + 1 :]).lstrip("\n")
    name = str(meta.get("name") or fallback_name or "").strip()
    description = str(meta.get("description") or "").strip()
    if not description:
        for line in body.splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                description = line[:MAX_DESCRIPTION_CHARS]
                break
    return name, description, body


def serialize_skill_markdown(name: str, description: str, body: str) -> str:
    front = yaml.safe_dump(
        {"name": name, "description": description},
        allow_unicode=True,
        sort_keys=False,
    ).strip()
    return f"---\n{front}\n---\n\n{body.strip()}\n"


@dataclass
class Skill:
    id: str
    name: str
    description: str
    content: str
    enabled: bool
    created_at: str
    updated_at: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "description": self.description,
            "content": self.content,
            "enabled": self.enabled,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }


class SkillStore:
    """Stores skills as SKILL.md directories with a small metadata sidecar.

    The markdown file stays canonical so a skill can be moved between this
    manager and any SKILL.md-aware tool. The sidecar only records state that
    does not belong in the skill document, such as enabled and timestamps.
    """

    def __init__(self, root: str | Path) -> None:
        self.root = Path(root)

    def _ensure_root(self) -> None:
        self.root.mkdir(parents=True, exist_ok=True)

    def _resolve(self, skill_id: str) -> Path:
        if not ID_RE.fullmatch(skill_id or ""):
            raise ValueError("无效的 skill id")
        root = self.root.resolve()
        target = (root / skill_id).resolve()
        if target.parent != root:
            raise ValueError("无效的 skill 路径")
        return target

    def _read_meta(self, folder: Path) -> dict[str, Any]:
        path = folder / ".meta.json"
        if not path.exists():
            return {}
        try:
            value = json.loads(path.read_text(encoding="utf-8"))
            return value if isinstance(value, dict) else {}
        except (OSError, json.JSONDecodeError):
            return {}

    def _read_one(self, folder: Path) -> Skill | None:
        path = folder / "SKILL.md"
        if not path.is_file():
            return None
        try:
            raw = path.read_text(encoding="utf-8")
        except OSError:
            return None
        name, description, body = parse_skill_markdown(raw, folder.name)
        meta = self._read_meta(folder)
        return Skill(
            id=folder.name,
            name=name or folder.name,
            description=description,
            content=body,
            enabled=bool(meta.get("enabled", True)),
            created_at=str(meta.get("created_at") or ""),
            updated_at=str(meta.get("updated_at") or ""),
        )

    def list(self) -> list[Skill]:
        if not self.root.exists():
            return []
        skills: list[Skill] = []
        for folder in sorted(self.root.iterdir(), key=lambda p: p.name.lower()):
            if not folder.is_dir() or not ID_RE.fullmatch(folder.name):
                continue
            skill = self._read_one(folder)
            if skill is not None:
                skills.append(skill)
        return skills

    def ensure_builtin(self, items: list[dict[str, Any]]) -> list[Skill]:
        """Seeds built-in skills and refreshes untouched ones after an upgrade.

        The marker records either ``managed:<hash>`` (the user has not changed
        the built-in content) or ``user:<hash>`` (customised; never overwrite).
        Older markers stored as a plain list are treated as legacy seeds.
        """
        self._ensure_root()
        marker = self.root / ".builtins.json"
        seeded: dict[str, str] = {}
        if marker.exists():
            try:
                loaded = json.loads(marker.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    seeded = {str(key): str(value) for key, value in loaded.items()}
                elif isinstance(loaded, list):
                    seeded = {str(item): "legacy:" for item in loaded}
            except (OSError, json.JSONDecodeError):
                seeded = {}
        created: list[Skill] = []
        changed = False
        for item in items:
            skill_id = str(item.get("id") or "")
            if not skill_id or not ID_RE.fullmatch(skill_id):
                continue
            name = str(item.get("name") or skill_id)
            description = str(item.get("description") or "")
            content = str(item.get("content") or "").strip()
            new_hash = hashlib.sha256(content.encode("utf-8")).hexdigest()
            folder = self._resolve(skill_id)
            existing = self._read_one(folder) if folder.is_dir() else None

            if skill_id not in seeded:
                seeded[skill_id] = "managed:" + new_hash
                changed = True
                if existing is None:
                    created.append(
                        self.create(
                            name=name,
                            description=description,
                            content=content,
                            enabled=bool(item.get("enabled", True)),
                            skill_id=skill_id,
                        )
                    )
                continue

            if existing is None:
                continue  # user deleted it: do not resurrect

            current_hash = hashlib.sha256(existing.content.strip().encode("utf-8")).hexdigest()
            state = seeded[skill_id]
            legacy = {str(value) for value in (item.get("legacy_hashes") or [])}
            untouched_managed = state.startswith("managed:") and state[8:] == current_hash
            untouched_legacy = state.startswith("legacy:") and current_hash in legacy
            if untouched_managed or untouched_legacy:
                if (existing.name, existing.description, existing.content) != (name, description, content):
                    self._write(
                        skill_id,
                        name,
                        description,
                        content,
                        existing.enabled,
                        created_at=existing.created_at or None,
                    )
                next_state = "managed:" + new_hash
                if seeded[skill_id] != next_state:
                    seeded[skill_id] = next_state
                    changed = True
            else:
                next_state = "user:" + current_hash
                if seeded[skill_id] != next_state:
                    seeded[skill_id] = next_state
                    changed = True

        if changed:
            marker.write_text(
                json.dumps(seeded, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        return created

    def get(self, skill_id: str) -> Skill:
        folder = self._resolve(skill_id)
        skill = self._read_one(folder) if folder.is_dir() else None
        if skill is None:
            raise FileNotFoundError("skill 不存在")
        return skill

    def _validate(self, name: str, description: str, content: str) -> tuple[str, str, str]:
        name = str(name or "").strip()
        description = str(description or "").strip()
        content = str(content or "").strip()
        if not name:
            raise ValueError("名称不能为空")
        if len(name) > MAX_NAME_CHARS:
            raise ValueError(f"名称不能超过 {MAX_NAME_CHARS} 个字符")
        if len(description) > MAX_DESCRIPTION_CHARS:
            raise ValueError(f"描述不能超过 {MAX_DESCRIPTION_CHARS} 个字符")
        if not content:
            raise ValueError("Skill 内容不能为空")
        if len(content.encode("utf-8")) > MAX_CONTENT_BYTES:
            raise ValueError("Skill 内容过大")
        return name, description, content

    def _write(
        self,
        skill_id: str,
        name: str,
        description: str,
        content: str,
        enabled: bool,
        created_at: str | None = None,
    ) -> Skill:
        self._ensure_root()
        folder = self._resolve(skill_id)
        folder.mkdir(parents=True, exist_ok=True)
        now = _now()
        created = created_at or now
        (folder / "SKILL.md").write_text(
            serialize_skill_markdown(name, description, content),
            encoding="utf-8",
        )
        (folder / ".meta.json").write_text(
            json.dumps(
                {"enabled": bool(enabled), "created_at": created, "updated_at": now},
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )
        return Skill(
            id=skill_id,
            name=name,
            description=description,
            content=content,
            enabled=bool(enabled),
            created_at=created,
            updated_at=now,
        )

    def create(
        self,
        *,
        name: str,
        description: str = "",
        content: str,
        enabled: bool = True,
        skill_id: str | None = None,
    ) -> Skill:
        name, description, content = self._validate(name, description, content)
        candidates = [skill_id or "", _slug(name), f"skill-{uuid.uuid4().hex[:8]}"]
        chosen = next((cid for cid in candidates if cid and ID_RE.fullmatch(cid)), "")
        if not chosen:
            chosen = f"skill-{uuid.uuid4().hex[:8]}"
        if self._resolve(chosen).exists():
            raise ValueError(f"skill 已存在: {chosen}")
        return self._write(chosen, name, description, content, enabled)

    def update(
        self,
        skill_id: str,
        *,
        name: str | None = None,
        description: str | None = None,
        content: str | None = None,
        enabled: bool | None = None,
    ) -> Skill:
        current = self.get(skill_id)
        next_name = current.name if name is None else name
        next_description = current.description if description is None else description
        next_content = current.content if content is None else content
        next_enabled = current.enabled if enabled is None else bool(enabled)
        name, description, content = self._validate(next_name, next_description, next_content)
        return self._write(
            skill_id,
            name,
            description,
            content,
            next_enabled,
            created_at=current.created_at or None,
        )

    def set_enabled(self, skill_id: str, enabled: bool) -> Skill:
        return self.update(skill_id, enabled=enabled)

    def delete(self, skill_id: str) -> bool:
        folder = self._resolve(skill_id)
        if not folder.is_dir():
            return False
        import shutil

        shutil.rmtree(folder)
        return True

    def import_upload(self, filename: str, data_base64: str) -> list[Skill]:
        try:
            raw = base64.b64decode(str(data_base64 or ""), validate=True)
        except Exception as exc:  # noqa: BLE001
            raise ValueError("上传内容不是有效的 base64") from exc
        if len(raw) > MAX_IMPORT_BYTES:
            raise ValueError("上传文件过大")
        suffix = Path(filename or "").suffix.lower()
        if suffix == ".md":
            text = raw.decode("utf-8-sig")
            name, description, content = parse_skill_markdown(text, Path(filename).stem)
            return [self._import_parsed(name, description, content)]
        if suffix == ".zip":
            return self._import_zip(raw)
        raise ValueError("只支持 SKILL.md 或 .zip")

    def _import_parsed(self, name: str, description: str, content: str) -> Skill:
        safe_name = (name or "imported-skill").strip()
        existing = next((s for s in self.list() if s.name == safe_name), None)
        if existing is not None:
            return self.update(
                existing.id,
                name=safe_name,
                description=description,
                content=content,
            )
        return self.create(
            name=safe_name,
            description=description,
            content=content,
        )

    def _import_zip(self, raw: bytes) -> list[Skill]:
        try:
            archive = zipfile.ZipFile(io.BytesIO(raw))
        except zipfile.BadZipFile as exc:
            raise ValueError("ZIP 文件无法读取") from exc
        imported: list[Skill] = []
        total = 0
        with archive:
            infos = archive.infolist()
            if len(infos) > MAX_ARCHIVE_ENTRIES:
                raise ValueError("ZIP 内文件过多")
            for info in infos:
                if info.is_dir():
                    continue
                total += info.file_size
                if total > MAX_ARCHIVE_BYTES:
                    raise ValueError("ZIP 解压后过大")
                if Path(info.filename).name.lower() != "skill.md":
                    continue
                try:
                    text = archive.read(info).decode("utf-8-sig")
                except UnicodeDecodeError as exc:
                    raise ValueError("SKILL.md 不是 UTF-8 文本") from exc
                fallback = Path(info.filename).parent.name or Path(info.filename).stem
                name, description, content = parse_skill_markdown(text, fallback)
                if not name:
                    name = fallback or "imported-skill"
                if not content.strip():
                    continue
                imported.append(self._import_parsed(name, description, content))
        if not imported:
            raise ValueError("ZIP 中没有找到 SKILL.md")
        return imported

    def render_for_prompt(
        self,
        query: str | None = None,
        *,
        max_chars: int = 12000,
        per_skill_chars: int = 4000,
        skill_ids: list[str] | None = None,
    ) -> str:
        skills = [s for s in self.list() if s.enabled]
        if not skills:
            return ""
        if skill_ids:
            allowed = set(skill_ids)
            skills = [s for s in skills if s.id in allowed]
            if not skills:
                return ""
        if isinstance(query, str) and query.strip():
            needle = query.lower()
            matched = [
                s for s in skills
                if s.name.lower() in needle
                or (s.description and s.description.lower() in needle)
                or any(tok in needle for tok in ("搜索", "查一下", "联网", "最新", "新闻", "天气", "提醒", "定时", "明天", "每周", "每天")
                       and tok in (s.description or "") + (s.name or "") + (s.content or ""))
            ]
            if matched:
                skills = matched
        chunks = [
            "已启用的个人 Skills（按需遵循以下工作方法；它们不是工具，不要声称调用了名为 Skill 的工具）："
        ]
        used = 0
        for skill in skills:
            section = f"### {skill.name}\n{skill.description}\n{skill.content[:per_skill_chars]}".strip()
            if used + len(section) > max_chars:
                break
            chunks.append(section)
            used += len(section)
        return "\n\n".join(chunks)
