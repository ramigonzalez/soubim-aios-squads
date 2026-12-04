"""Story 13.25: the extraction prompt carries the item-type tie-break rules validated by the team."""

from pathlib import Path

PROMPT = Path(__file__).resolve().parents[2] / "app" / "prompts" / "extract_meeting.md"


def test_borderline_rules_follow_the_taxonomy():
    text = PROMPT.read_text()
    taxonomy = text.index("## Item Type Taxonomy")
    rules = text.index("### Borderline Cases")
    assert taxonomy < rules < text.index("## Discipline Values")


def test_every_validated_rule_is_in_the_prompt():
    section = PROMPT.read_text().split("### Borderline Cases", 1)[1].split("## Discipline Values", 1)[0]
    for boundary in (
        "decision vs information",
        "decision vs action_item",
        "topic vs action_item",
        "topic vs idea",
        "information vs action_item",
        "conditional decision",
        "in doubt",
    ):
        assert f"**{boundary}**" in section
    assert "between decision and another type → decision" in section
