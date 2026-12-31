from datetime import datetime, timezone

from pipeline.config import load_sources_file
from pipeline.entity_notes import format_entity_notes_block, match_entity_notes
from pipeline.models import Event, RawItem
from pipeline.summarize import build_user_prompt


def test_match_entity_notes_basic_and_case_insensitive():
    hits = match_entity_notes("OpenCode v2.7 发布，附带 cursor 集成更新")
    names = [name for name, _ in hits]
    assert "OpenCode" in names
    assert "Cursor" in names
    notes = dict(hits)
    assert "AI 代码编辑器" in notes["Cursor"]


def test_match_entity_notes_word_boundary_for_ascii_aliases():
    # BFL 不应匹配到其他英文单词内部的子串；MiMo 不应匹配 "mimoX"
    assert match_entity_notes("abflxyz something", path=None) == [] or all(
        name != "Black Forest Labs" for name, _ in match_entity_notes("abflxyz something")
    )
    assert all(name != "小米 MiMo" for name, _ in match_entity_notes("mimoX device"))
    # 整词命中
    assert any(name == "Black Forest Labs" for name, _ in match_entity_notes("BFL 发布新版本"))


def test_match_entity_notes_chinese_aliases_and_limit():
    hits = match_entity_notes("腾讯混元与阶跃星辰、硅基流动、阿里云百炼、魔搭社区联合发布", limit=3)
    assert len(hits) == 3


def test_format_entity_notes_block_empty_when_no_match():
    assert format_entity_notes_block("今天天气不错") == ""
    block = format_entity_notes_block("Docling 发布新版本")
    assert "参考背景" in block
    assert "Docling：" in block


def test_build_user_prompt_injects_identity_and_notes():
    item = RawItem(
        source_id="x_demo",
        source_type="x_account",
        external_id="1",
        url="https://example.com/1",
        title="OpenCode 2.7 ships multi-agent mode",
        content_text="We added multi-agent mode to OpenCode, with Cursor-style diffs.",
        published_at=datetime(2026, 12, 30, tzinfo=timezone.utc),
    )
    ev = Event(
        primary=item,
        source_name="Demo (@demo)",
        source_identity="张三，某 AI 实验室研究员",
        tier=1,
    )
    user = build_user_prompt(ev)
    assert "作者/来源身份：张三，某 AI 实验室研究员" in user
    assert "参考背景" in user
    assert "OpenCode：" in user
    assert "Cursor：" in user
    assert "{content}" not in user
    assert "{identity_block}" not in user
    assert "{notes_block}" not in user


def test_build_user_prompt_without_identity_omits_block():
    item = RawItem(
        source_id="s",
        source_type="rss",
        external_id="1",
        url="https://example.com/1",
        title="OpenAI 发布新功能",
        content_text="Plain update",
        published_at=datetime(2026, 12, 30, tzinfo=timezone.utc),
    )
    user = build_user_prompt(Event(primary=item, source_name="OpenAI News", tier=0))
    assert "作者/来源身份" not in user
    assert "参考背景" not in user


def test_x_sources_have_identity_in_config():
    sources = load_sources_file()
    x_sources = [s for s in sources.sources if s.type == "x_account"]
    assert x_sources
    missing = [s.id for s in x_sources if not s.identity]
    assert missing == []
    karpathy = sources.by_id("x_karpathy")
    assert karpathy is not None and "Eureka Labs" in karpathy.identity
