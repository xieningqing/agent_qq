import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.memory.store import MemoryStore, is_trivial


def make_store():
    return MemoryStore(Path(tempfile.mkdtemp()), max_entries=10)


def test_add_then_load():
    store = make_store()
    entry = store.add("10001", "user", "用户住在杭州")
    entries = store.load("10001")
    assert len(entries) == 1
    assert entries[0].content == "用户住在杭州"
    assert entries[0].write_origin == "chat"
    assert entry.id


def test_replace_updates_in_place():
    store = make_store()
    entry = store.add("10001", "user", "用户住在杭州")
    updated = store.replace("10001", entry.id, "用户住在宁波")
    assert updated is not None
    entries = store.load("10001")
    assert entries[0].content == "用户住在宁波"
    assert entries[0].id == entry.id, "replace must keep the id stable"


def test_remove():
    store = make_store()
    entry = store.add("10001", "user", "临时信息")
    assert store.remove("10001", entry.id)
    assert store.load("10001") == []
    assert not store.remove("10001", "does-not-exist")


def test_users_are_isolated():
    store = make_store()
    store.add("10001", "user", "甲的偏好")
    store.add("10002", "user", "乙的偏好")
    a = store.render_for_prompt("10001")
    b = store.render_for_prompt("10002")
    assert "甲的偏好" in a and "乙的偏好" not in a
    assert "乙的偏好" in b and "甲的偏好" not in b


def test_list_entries_paginates_across_users():
    store = make_store()
    store.add("10001", "user", "第一条")
    store.add("10002", "user", "第二条")
    store.add("10001", "user", "第三条")

    page1, total = store.list_entries(page=1, page_size=2)
    assert total == 3
    assert len(page1) == 2

    page2, total = store.list_entries(page=2, page_size=2)
    assert total == 3
    assert len(page2) == 1
    assert {e.id for e in page1}.isdisjoint({e.id for e in page2})


def test_list_entries_can_filter_to_one_user():
    store = make_store()
    store.add("10001", "user", "甲的偏好")
    store.add("10002", "user", "乙的偏好")

    entries, total = store.list_entries(user_id="10001", page=1, page_size=20)
    assert total == 1
    assert [e.content for e in entries] == ["甲的偏好"]


def test_render_respects_budget():
    store = make_store()
    for i in range(50):
        store.add("10001", "user", f"条目{i}" + "内容" * 40)
    rendered = store.render_for_prompt("10001", max_tokens=100)
    assert len(rendered) < 1000, "render must trim to the token budget"


def test_trivial_prompts_are_detected():
    assert is_trivial("hi")
    assert is_trivial("你好")
    assert is_trivial("")
    assert is_trivial("/reset")
    assert not is_trivial("杭州今天天气怎么样")


def test_load_skips_entries_with_unknown_fields(tmp_path):
    """A newer writer adding a field must not break recall for that user.

    load() runs on the turn path via render_for_prompt, so an unexpected field
    used to raise and take down the whole reply.
    """
    import json
    from app.memory.store import MemoryStore

    store = MemoryStore(tmp_path)
    store.add("10001", "user", "住在杭州")
    path = tmp_path / "10001.json"
    raw = json.loads(path.read_text(encoding="utf-8"))
    raw[0]["future_field"] = "written by a newer version"
    path.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")

    entries = store.load("10001")
    assert len(entries) == 1
    assert entries[0].content == "住在杭州"
    assert "住在杭州" in store.render_for_prompt("10001")


def test_load_skips_non_dict_items(tmp_path):
    import json
    from app.memory.store import MemoryStore

    store = MemoryStore(tmp_path)
    store.add("10002", "user", "保留这条")
    path = tmp_path / "10002.json"
    raw = json.loads(path.read_text(encoding="utf-8"))
    raw.append("junk")
    raw.append(42)
    path.write_text(json.dumps(raw, ensure_ascii=False), encoding="utf-8")

    entries = store.load("10002")
    assert [e.content for e in entries] == ["保留这条"]


def test_load_tolerates_a_top_level_non_list(tmp_path):
    from app.memory.store import MemoryStore

    store = MemoryStore(tmp_path)
    (tmp_path / "10003.json").write_text('{"id": "oops"}', encoding="utf-8")
    assert store.load("10003") == []
