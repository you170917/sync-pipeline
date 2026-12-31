from datetime import datetime, timezone

from pipeline.config import PipelineConfig, TagsFile, TagDef
from pipeline.llm_client import LLMClient, _extract_json
from pipeline.models import Event, RawItem
from pipeline.summarize import (
    _fit_summary,
    _normalize_lengths,
    build_system_prompt,
    build_user_prompt,
    check_numbers,
    fallback_summary,
    validate_summary,
)

TAGS = TagsFile(
    tags=[
        TagDef(key="模型发布", desc="新模型发布", enabled=True),
        TagDef(key="其他", desc="兜底", enabled=True, fallback=True),
    ]
)
ENABLED = TAGS.enabled_keys()


def valid_payload(**over):
    detail = (
        "DeepSeek 发布 V4.1-Flash-1214 进阶更新，网页端、APP 与 API 同步切换。"
        "新版本通过英伟达 GPU 和昇腾 950DT 联合训练，强化了长程复杂任务执行能力与 CUA 自主操作电脑的能力，"
        "可完成多步骤的界面操作任务。官方表示新模型在工具调用与多轮任务规划上表现更稳定，推理成本进一步下降。"
        "官方同时开源了模型权重，开发者可在 HuggingFace 获取并本地部署，也可通过 API 直接调用。"
        "目前该模型已向全部用户开放，免费额度与上一代保持一致。"
    )
    data = {
        "is_ai_related": True,
        "title_zh": "DeepSeek 发布 V4.1 Flash 更新",
        "summary_zh": "DeepSeek 发布 V4.1-Flash-1214 进阶更新，网页端、APP 与 API 同步切换。新版本通过英伟达 GPU 和昇腾 950DT 联合训练，强化长程复杂任务执行与 CUA 自主操作电脑能力，并开源模型权重供开发者本地部署。",
        "detail_zh": detail,
        "tag": "模型发布",
        "importance": 4,
        "entities": ["DeepSeek", "V4.1 Flash"],
        "highlights": ["DeepSeek", "V4.1-Flash-1214", "昇腾 950DT", "不存在的词"],
        "confidence": 0.92,
    }
    data.update(over)
    return data


def test_validate_summary_ok():
    result, errors = validate_summary(valid_payload(), ENABLED)
    assert errors == []
    assert result is not None
    assert result.tag == "模型发布"
    assert result.importance == 4
    assert result.entities == ["DeepSeek", "V4.1 Flash"]
    assert 100 <= len(result.summary_zh) <= 150
    assert 220 <= len(result.detail_zh) <= 280
    assert "DeepSeek" in result.highlights
    assert "昇腾 950DT" in result.highlights
    assert "不存在的词" not in result.highlights


def test_validate_summary_invalid_tag():
    result, errors = validate_summary(valid_payload(tag="不存在的标签"), ENABLED)
    assert result is None
    assert any("tag" in e for e in errors)


def test_validate_summary_missing_or_too_long_detail():
    result, errors = validate_summary(valid_payload(detail_zh=""), ENABLED)
    assert result is None
    assert any("detail_zh" in e for e in errors)
    result, errors = validate_summary(valid_payload(detail_zh="字" * 301), ENABLED)
    assert result is None
    assert any("detail_zh" in e for e in errors)
    result, errors = validate_summary(valid_payload(detail_zh="字" * 900), ENABLED)
    assert result is None
    assert any("detail_zh" in e for e in errors)


def test_validate_summary_too_long_summary():
    result, errors = validate_summary(valid_payload(summary_zh="字" * 151), ENABLED)
    assert result is None
    assert any("summary_zh" in e for e in errors)


def test_validate_summary_accepts_slightly_over_prompt_target():
    result, errors = validate_summary(valid_payload(summary_zh="字" * 145), ENABLED)
    assert errors == []
    assert result is not None
    assert "summary_long" in result.flags


def test_validate_summary_soft_length_flags():
    result, errors = validate_summary(valid_payload(summary_zh="字" * 145, detail_zh="字" * 285), ENABLED)
    assert errors == []
    assert result is not None
    assert "summary_long" in result.flags
    assert "detail_long" in result.flags
    result, errors = validate_summary(valid_payload(title_zh="标题" * 16), ENABLED)
    assert errors == []
    assert "title_long" in result.flags


def test_validate_summary_not_ai_related():
    result, errors = validate_summary(valid_payload(is_ai_related=False), ENABLED)
    assert errors == []
    assert result is not None
    assert result.is_ai_related is False


def test_validate_summary_importance_clamped():
    result, errors = validate_summary(valid_payload(importance=99), ENABLED)
    assert errors == []
    assert result.importance == 5
    result, _ = validate_summary(valid_payload(importance=0), ENABLED)
    assert result.importance == 1


def test_check_numbers():
    assert check_numbers("支持 100 万上下文，价格下降 40%", "上下文 1,000,000，价格下降 40%") is True
    assert check_numbers("支持 200 万上下文", "上下文 1,000,000") is False


def test_fallback_summary_uses_fallback_tag():
    item = RawItem(
        source_id="s",
        source_type="rss",
        external_id="1",
        url="https://example.com/1",
        title="A very long english headline that exceeds twenty eight characters for sure",
        content_text="Some content body " * 20,
        published_at=datetime(2026, 12, 15, tzinfo=timezone.utc),
    )
    ev = Event(primary=item, source_name="Test", tier=0)
    fb = fallback_summary(ev, TAGS)
    assert fb.status == "fallback"
    assert fb.tag == "其他"
    assert len(fb.title_zh) <= 29
    assert 100 <= len(fb.summary_zh) <= 141
    assert 100 <= len(fb.detail_zh) <= 300


def test_fallback_summary_strips_html():
    item = RawItem(
        source_id="s",
        source_type="github_trending",
        external_id="pingdotgg/t3code",
        url="https://github.com/pingdotgg/t3code",
        title="pingdotgg/t3code",
        content_text=(
            'Repository: pingdotgg/t3code README: <p align="center">'
            '<a href="https://t3.codes"><img src="./logo.png" alt="logo" /></a></p>'
            '<h1 align="center">T3 Code</h1>'
            '<p align="center">The open-source control plane for coding agents. '
            '<a href="https://t3.codes/download"><strong>Download</strong></a></p>'
            + " Additional details about the project. " * 8
        ),
        published_at=datetime(2026, 12, 15, tzinfo=timezone.utc),
    )
    ev = Event(primary=item, source_name="Test", tier=0)
    fb = fallback_summary(ev, TAGS)
    assert "<p" not in fb.detail_zh
    assert "<img" not in fb.detail_zh
    assert "T3 Code" in fb.detail_zh
    assert "Download" in fb.detail_zh


def test_prompts_include_enabled_tags_and_content():
    system = build_system_prompt(TAGS)
    assert "模型发布" in system
    assert "其他" in system
    assert "220-280" in system
    assert "300" in system
    assert "100-140" in system
    assert "150" in system
    assert "身份/定位注解" in system
    item = RawItem(
        source_id="s",
        source_type="rss",
        external_id="1",
        url="https://example.com/1",
        title="原始标题",
        content_text="原始正文内容",
        published_at=datetime(2026, 12, 15, tzinfo=timezone.utc),
        metrics={"points": 120},
    )
    user = build_user_prompt(Event(primary=item, source_name="Vendor", tier=0))
    assert "原始标题" in user
    assert "原始正文内容" in user
    assert "points=120" in user


def test_extract_json_variants():
    assert _extract_json('{"a": 1}') == {"a": 1}
    assert _extract_json('```json\n{"a": 2}\n```') == {"a": 2}
    assert _extract_json('好的：{"a": 3, "b": [1, 2,],}') == {"a": 3, "b": [1, 2]}


def test_extract_json_handles_braces_in_strings():
    assert _extract_json('{"name": "x {y} z", "v": 1}') == {"name": "x {y} z", "v": 1}


def test_llm_client_requires_key():
    from pipeline.config import ResolvedLLM

    client = LLMClient(ResolvedLLM(base_url="https://example.com", api_key="", model="m"))
    try:
        client.chat_json("s", "u")
        assert False, "should raise"
    except Exception as exc:
        assert "缺少" in str(exc)


def test_normalize_lengths_trims_overlong_fields_before_validation():
    data = valid_payload(
        summary_zh="这是一段用于测试超长摘要截断的句子，模型偶尔会输出略超过一百一十字的内容，我们需要在进入校验前自动裁剪。" * 2,
        detail_zh="字" * 192,
    )
    fixed = _normalize_lengths(data)
    assert len(fixed["summary_zh"]) <= 150
    assert len(fixed["detail_zh"]) <= 300
    result, errors = validate_summary(fixed, ENABLED)
    assert errors == []
    assert result is not None


def test_fit_summary_does_not_cut_inside_dotted_names():
    text = (
        "AI 科技博主 Min Choi 转述 Claude Code 作者 Boris Cherny 过去一年的工作流变化："
        "95% 任务在 Cloud Projects 中运行，5% 通过 Slack Tag 触发，并开启 Auto Mode 自动批准工具调用。"
        "他还建议删除 CLAUDE.md 中的多余规则并精简配置，从而提升模型表现，保持工作流简洁高效。"
    )
    cut = _fit_summary(text, 144)
    assert len(cut) <= 144
    assert "CLAUDE.md" not in cut or "CLAUDE." != cut[-1]
    assert not cut.endswith("CLAUDE.")


def test_fit_summary_trims_to_new_limit_150():
    assert len(_fit_summary("字" * 200, 150)) <= 150
