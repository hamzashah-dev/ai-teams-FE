#!/usr/bin/env python3
"""Validate agent_templates.json before it reaches the Marketplace.

The failure modes this exists to catch are all silent ones — a card that renders
perfectly while promising something the created agent will not have:

  * a connector slug with no entry in connectors.json (renders as a grey link
    glyph labelled from the slug, so it looks intentional)
  * a `skills` path that matches no bundled skill (the drawer claims a
    capability nothing provides)
  * a `story_ids` entry that is not in userStories.json (fabricated provenance)
  * a `suggested_duty` that duty_to_cron() cannot read, which silently becomes
    weekday-09:00 — a schedule different from the one the card advertises
  * a stray {placeholder} that ships to the user as literal braces

Run: python3 validate_templates.py    (exit 1 on any error)
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).parent
REPO = HERE.parent.parent

TEMPLATES = HERE / "agent_templates.json"
CONNECTORS = HERE / "connectors.json"
STORIES = REPO / "website" / "src" / "data" / "userStories.json"
SKILLS_DIR = REPO / "skills"

# Must match public/app.js's AG_CATS. A category outside this list is reachable
# only through the "All" chip, so its templates are effectively unbrowsable.
CATEGORIES = {
    "Personal", "Engineering", "Business Ops", "Content", "Research", "Creative",
    "Home & Devices", "Money", "Health & Wellbeing", "Comms", "Learning",
    "Security & Privacy", "Growth & Marketing",
}

REQUIRED = ("key", "title", "tagline", "category", "connectors", "duties",
            "soul", "memory", "suggested_duty", "deliverable", "why", "story_ids")

# Built-in Hermes toolsets a template may declare (cli-config.yaml.example).
TOOLSETS = {"web", "search", "terminal", "file", "browser", "vision", "image_gen",
            "skills", "todo", "tts", "cronjob", "memory", "session_search"}

ALLOWED_PLACEHOLDERS = {"owner", "company"}


def main() -> int:
    errors: list[str] = []
    warnings: list[str] = []

    templates = json.loads(TEMPLATES.read_text())
    connectors = {k for k in json.loads(CONNECTORS.read_text()) if not k.startswith("_")}
    story_ids = {s["id"] for s in json.loads(STORIES.read_text())}
    skills = {
        f"{p.parent.parent.name}/{p.parent.name}"
        for p in SKILLS_DIR.glob("*/*/SKILL.md")
    }

    # duty_to_cron is the real parser the app uses — import it rather than
    # reimplementing, so this can never drift from production behaviour.
    sys.path.insert(0, str(HERE))
    from proxy_server import duty_to_cron

    seen: set[str] = set()
    for t in templates:
        key = t.get("key", "<no key>")

        for field in REQUIRED:
            if not t.get(field):
                errors.append(f"{key}: missing or empty '{field}'")

        if not re.fullmatch(r"[a-z0-9-]+", str(key)):
            errors.append(f"{key}: key must match [a-z0-9-]+")
        if key in seen:
            errors.append(f"{key}: duplicate key")
        seen.add(key)

        if t.get("category") not in CATEGORIES:
            errors.append(f"{key}: category {t.get('category')!r} is not in AG_CATS")

        for c in t.get("connectors") or []:
            if c not in connectors:
                errors.append(f"{key}: connector '{c}' is not in connectors.json")

        for ts in t.get("toolsets") or []:
            if ts not in TOOLSETS:
                errors.append(f"{key}: toolset '{ts}' is not a real Hermes toolset")

        for sk in t.get("skills") or []:
            if sk not in skills:
                errors.append(f"{key}: skill '{sk}' does not exist under skills/")

        for sid in t.get("story_ids") or []:
            if sid not in story_ids:
                errors.append(f"{key}: story_id '{sid}' is not in userStories.json")

        duty = t.get("suggested_duty") or ""
        if duty:
            _, confident = duty_to_cron(duty)
            if not confident:
                errors.append(f"{key}: suggested_duty does not parse confidently "
                              f"(would silently become weekday 09:00): {duty!r}")

        for field in ("soul", "memory", "tagline", "deliverable", "why"):
            for ph in re.findall(r"\{(\w+)\}", str(t.get(field) or "")):
                if ph not in ALLOWED_PLACEHOLDERS:
                    errors.append(f"{key}: unknown placeholder {{{ph}}} in '{field}'")

        for spec in t.get("env") or []:
            if not spec.get("name"):
                errors.append(f"{key}: an env entry has no 'name'")
            elif not spec.get("hint"):
                warnings.append(f"{key}: env '{spec['name']}' has no hint")

        # Not fatal, but a template whose every connector is unwired produces an
        # agent that can't reach anything it advertises. Worth seeing.
        conns = t.get("connectors") or []
        if conns:
            all_conn = json.loads(CONNECTORS.read_text())
            kinds = {all_conn.get(c, {}).get("kind", "planned") for c in conns}
            if kinds == {"planned"}:
                warnings.append(f"{key}: every connector is 'planned' — nothing is wired yet")

    from collections import Counter
    by_cat = Counter(t.get("category") for t in templates)

    print(f"{len(templates)} templates, {len(by_cat)} categories")
    for cat, n in sorted(by_cat.items(), key=lambda kv: -kv[1]):
        print(f"  {n:3d}  {cat}")
    empty = CATEGORIES - set(by_cat)
    if empty:
        print(f"  categories with no templates: {', '.join(sorted(empty))}")

    for w in warnings:
        print(f"WARN  {w}")
    for e in errors:
        print(f"ERROR {e}")

    print(f"\n{len(errors)} error(s), {len(warnings)} warning(s)")
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
