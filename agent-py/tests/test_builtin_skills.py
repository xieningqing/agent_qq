from __future__ import annotations

import hashlib

from app.skills.builtin import BUILTIN_SKILLS
from app.skills.store import SkillStore


def _hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def test_builtin_skills_are_seeded_once(tmp_path):
    store = SkillStore(tmp_path / "skills")
    created = store.ensure_builtin(BUILTIN_SKILLS)
    assert [skill.id for skill in created] == ["web-search", "schedule-task"]
    skill = store.get("web-search")
    assert skill.name == "联网搜索"
    assert skill.enabled is True
    assert "search" in skill.content
    assert "fetch_content" in skill.content
    assert "web_search" in skill.content
    schedule_skill = store.get("schedule-task")
    assert schedule_skill.enabled is True
    assert "schedule_task" in schedule_skill.content
    assert "用户权限" in schedule_skill.content

    # A second startup must not duplicate or overwrite the skill.
    assert store.ensure_builtin(BUILTIN_SKILLS) == []
    store.update("web-search", content="用户改过的内容")
    assert store.ensure_builtin(BUILTIN_SKILLS) == []
    assert store.get("web-search").content == "用户改过的内容"


def test_deleted_builtin_skill_is_not_resurrected(tmp_path):
    store = SkillStore(tmp_path / "skills")
    store.ensure_builtin(BUILTIN_SKILLS)
    assert store.delete("web-search") is True
    assert store.delete("schedule-task") is True
    assert store.ensure_builtin(BUILTIN_SKILLS) == []
    assert store.list() == []


def test_builtin_skill_is_injected_into_prompt(tmp_path):
    store = SkillStore(tmp_path / "skills")
    store.ensure_builtin(BUILTIN_SKILLS)
    prompt = store.render_for_prompt()
    assert "联网搜索" in prompt
    assert "不要编造链接" in prompt


def test_untouched_legacy_builtin_is_upgraded(tmp_path):
    store = SkillStore(tmp_path / "skills")
    store.create(name="联网搜索", description="旧版", content="旧版内置内容", skill_id="web-search")
    (tmp_path / "skills" / ".builtins.json").write_text('["web-search"]', encoding="utf-8")
    builtin = [{**BUILTIN_SKILLS[0], "legacy_hashes": [_hash("旧版内置内容")]}]
    store.ensure_builtin(builtin)
    assert "web_search" in store.get("web-search").content


def test_user_edited_legacy_builtin_is_kept(tmp_path):
    store = SkillStore(tmp_path / "skills")
    store.create(name="联网搜索", description="自己改的", content="用户自定义内容", skill_id="web-search")
    (tmp_path / "skills" / ".builtins.json").write_text('["web-search"]', encoding="utf-8")
    builtin = [{**BUILTIN_SKILLS[0], "legacy_hashes": [_hash("旧版内置内容")]}]
    store.ensure_builtin(builtin)
    assert store.get("web-search").content == "用户自定义内容"
