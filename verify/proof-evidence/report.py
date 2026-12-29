"""Render a read-only snapshot of GitHub check metadata, not a proof verdict."""
import argparse
import html
import json
import re
from pathlib import Path


def _text(value):
    if value is None:
        return "—"
    if not isinstance(value, (str, int)):
        raise ValueError("unexpected GitHub scalar")
    return " ".join(str(value).split())[:240]


def _listed(pages, object_key):
    if not isinstance(pages, list):
        raise ValueError("expected paginated GitHub list")
    for page in pages:
        records = page[object_key] if object_key else page
        if not isinstance(records, list):
            raise ValueError("expected check records")
        yield from records


def _section(title, items, lines):
    if items is None:
        return f"### {title}\n\nUnavailable: GitHub API request failed.\n"
    if not lines:
        return f"### {title}\n\nGitHub returned no records for this commit.\n"
    body = "\n".join(html.escape(line) for line in sorted(set(lines)))
    return f"### {title}\n\n<pre>\n{body}\n</pre>\n"


def render(sha, trigger_run, check_pages, status_pages):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise ValueError("expected a lowercase full commit SHA")
    if trigger_run and not re.fullmatch(r"[1-9][0-9]*", trigger_run):
        raise ValueError("invalid triggering run ID")

    checks = []
    for check in _listed(check_pages, "check_runs") if check_pages is not None else ():
        if check["head_sha"].lower() != sha:
            raise ValueError("check-run SHA does not match requested SHA")
        if check["name"] == "Read-only evidence snapshot" and (check.get("app") or {}).get("slug") == "github-actions":
            continue
        app = _text((check.get("app") or {}).get("slug"))
        name, state, result, record = map(_text, (check["name"], check["status"], check.get("conclusion"), check["id"]))
        when = _text(check.get("completed_at") or check.get("started_at"))
        checks.append(f"{app} / {name} | {state} | conclusion: {result} | check ID: {record} | time: {when}")

    statuses = []
    for status in _listed(status_pages, None) if status_pages is not None else ():
        context, state, record, when = map(_text, (status["context"], status["state"], status["id"], status.get("updated_at")))
        statuses.append(f"{context} | {state} | status ID: {record} | time: {when}")

    header = f"## Proof evidence snapshot\n\nCommit: `{sha}`\n"
    if trigger_run:
        header += f"\nTriggering GitHub Actions run ID: `{trigger_run}`\n"
    header += (
        "\nRead-only GitHub metadata at collection time. Records may include previous attempts; "
        "pending, skipped, unavailable, and missing checks do not demonstrate a pass. "
        "This report does not determine required checks, verify a theorem, or authorize a merge.\n\n"
    )
    return header + _section("Check runs", check_pages, checks) + "\n" + _section("Commit statuses", status_pages, statuses)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--sha", required=True)
    p.add_argument("--trigger-run", default="")
    p.add_argument("--checks", type=Path, required=True)
    p.add_argument("--statuses", type=Path, required=True)
    args = p.parse_args()
    try:
        print(render(args.sha, args.trigger_run,
                     json.loads(args.checks.read_text(encoding="utf-8")),
                     json.loads(args.statuses.read_text(encoding="utf-8"))))
    except (ValueError, TypeError, OSError, KeyError) as exc:
        p.exit(1, f"Cannot render evidence snapshot: {exc}\n")


if __name__ == "__main__":
    main()
