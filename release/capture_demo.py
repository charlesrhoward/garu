"""Capture the website demo using a released garu binary and tmux.

Requires Python Playwright, Chrome, and tmux. Run with /path/to/garu. Only synthetic logs,
offline prices and a local gh stub are visible to the dashboard.
"""

import datetime as dt
import json
import re
import shlex
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

DEST = Path(__file__).resolve().parent / "vercel/public/assets/demo.json"
PERIODS = ("24 hours", "7 days", "30 days")
SIZES = [(112, 27), (80, 25), (56, 16), (36, 15)]


def fixtures(root):
    now = dt.datetime.now(dt.UTC)
    claude = root / "claude/projects/sample"
    codex = root / "codex/sessions"
    claude.mkdir(parents=True)
    codex.mkdir(parents=True)
    gemini = root / ".gemini/tmp/demo/chats"
    gemini.mkdir(parents=True)
    prices = {"input": 0.000003, "output": 0.000015, "cacheRead": 0.0000003}
    (root / "prices").write_text(
        json.dumps(
            {
                "source": "LiteLLM",
                "fetchedAt": now.isoformat(),
                "aliases": {},
                "rates": {"sample": prices, "demo/sample": prices},
            }
        )
    )
    nodes = []
    with sqlite3.connect(root / "opencode.db") as db:
        db.execute("create table message(id text, time_created integer, data text)")
        # Incremental samples produce nested day/week/month windows.
        for days, counts, volumes in [
            (0.25, [3, 1, 1, 1, 1, 1], [800000, 500000, 100000]),
            (3, [12, 8, 6, 4, 3, 1], [3800000, 2600000, 600000]),
            (15, [50, 32, 22, 14, 10, 6], [14400000, 8900000, 2300000]),
        ]:
            when = now - dt.timedelta(days=days)
            ts = when.isoformat()
            gemini_turn = {
                "id": f"gemini-{days}", "type": "gemini", "timestamp": ts, "model": "sample",
                "tokens": {"input": volumes[2], "cached": volumes[2] // 2, "output": volumes[2] // 4},
            }
            (gemini / f"session-{days}.jsonl").write_text(json.dumps(gemini_turn) + "\n")
            for repo, count in zip(("atlas", "relay", "cli", "web", "infra", "docs"), counts):
                for _ in range(count):
                    number = len(nodes) + 1
                    nodes.append(
                        {
                            "__typename": "PullRequest",
                            "id": f"pr{number}",
                            "number": number,
                            "mergedAt": ts,
                            "updatedAt": ts,
                            "repository": {"nameWithOwner": f"demo/{repo}"},
                        }
                    )
            for agent, total in enumerate(volumes):
                output = total // 7
                cached = total // 3
                uncached = total - cached - output
                if agent == 0:
                    record = {
                        "timestamp": ts,
                        "sessionId": "sample",
                        "message": {
                            "role": "assistant",
                            "model": "sample",
                            "id": f"cc-{days}",
                            "usage": {
                                "input_tokens": uncached,
                                "cache_read_input_tokens": cached,
                                "output_tokens": output,
                            },
                        },
                    }
                    (claude / f"{days}.jsonl").write_text(json.dumps(record) + "\n")
                elif agent == 1:
                    record = {
                        "timestamp": ts,
                        "type": "token_usage_record",
                        "response_id": f"cx-{days}",
                        "model": "sample",
                        "usage": {
                            "input_tokens": uncached + cached,
                            "cached_input_tokens": cached,
                            "output_tokens": output,
                        },
                    }
                    (codex / f"{days}.jsonl").write_text(json.dumps(record) + "\n")
                else:
                    record = {
                        "role": "assistant",
                        "modelID": "sample",
                        "providerID": "demo",
                        "tokens": {
                            "input": uncached,
                            "output": output,
                            "cache": {"read": cached},
                        },
                    }
                    db.execute(
                        "insert into message values (?,?,?)",
                        (ts, int(when.timestamp() * 1000), json.dumps(record)),
                    )

    totals = {
        "viewer": {"login": "demo"},
        "day": {"issueCount": 8},
        "week": {"issueCount": 42},
        "month": {"issueCount": 176},
    }
    (root / "totals").write_text(json.dumps({"data": totals}))
    for start in (0, 100):
        page = {
            "nodes": nodes[start : start + 100],
            "pageInfo": {
                "hasNextPage": start == 0,
                "endCursor": "next" if not start else None,
            },
        }
        (root / f"search-{start}").write_text(
            json.dumps({"data": {"search": dict(issueCount=len(nodes), **page)}})
        )
        (root / f"history-{start}").write_text(
            json.dumps({"data": {"viewer": {"login": "demo", "pullRequests": page}}})
        )
    gh = root / "gh"
    gh.write_text("""#!/bin/sh
[ ! -f "$HOME/hold-refresh" ] || sleep 0.3
case "$*" in
  *'day: search'*) cat "$HOME/totals";;
  *'pullRequests('*'cursor=next'*) cat "$HOME/history-100";;
  *'pullRequests('*) cat "$HOME/history-0";;
  *'issueCount'*'cursor=next'*) cat "$HOME/search-100";;
  *'issueCount'*) cat "$HOME/search-0";;
  *) exit 1;;
esac
""")
    gh.chmod(0o755)
    return {
        "HOME": str(root),
        "PATH": f"{root}:/usr/bin:/bin",
        "LANG": "en_US.UTF-8",
        "TZ": "UTC",
        "GARU_CLAUDE_DIRS": str(claude.parent.parent),
        "GARU_CODEX_DIRS": str(codex.parent),
        "GARU_OPENCODE_DBS": str(root / "opencode.db"),
        "GARU_PRICING_OFFLINE": "1",
        "GARU_PRICING_CACHE": str(root / "prices"),
    }


def capture(binary, root):
    env = fixtures(root)
    report = json.loads(subprocess.check_output([binary, "--json"], env=env, text=True))
    if report["warnings"] or report["github"]["account"] != "demo":
        raise RuntimeError(f"Unexpected sample input: {report['warnings']}")
    data = {
        "version": subprocess.check_output([binary, "--version"], text=True).strip(),
        "periods": [],
        "layouts": {},
    }
    for key, expected in zip(("last24Hours", "last7Days", "last30Days"), (8, 42, 176)):
        merged = report["github"][key]["mergedPrs"]
        assert merged == expected
        data["periods"].append(
            {
                "prs": merged,
                "tokens": report["tokens"][key]["total"],
                "output": report["tokens"][key]["output"],
                "cost": report["tokens"][key]["estimatedCostUSD"],
            }
        )

    mux = [shutil.which("tmux"), "-f", "/dev/null", "-S", str(root / "mux")]

    def tmux(*args):
        return subprocess.check_output([*mux, *args], text=True, env=env)

    sgr = re.compile(r"\x1b\[[0-9;:]*m")

    def snapshot(label, compact, refreshing=False):
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            raw = tmux("capture-pane", "-peN")
            plain = sgr.sub("", raw)
            if (
                "garu  " + label in plain
                if compact
                else "showing " + label in plain and "demo/atlas" in plain
            ):
                busy = "syncing" in plain or "fetching data" in plain
                if busy == refreshing and "warning" not in plain:
                    return raw.rstrip("\n").split("\n")
            time.sleep(0.025)
        raise RuntimeError(f"Dashboard never settled:\n{plain}")

    try:
        for columns, rows in SIZES:
            session = f"size{columns}"
            tmux(
                "new-session",
                "-d",
                "-s",
                session,
                "-x",
                str(columns),
                "-y",
                str(rows),
                shlex.quote(binary),
            )
            layout = {"cols": columns, "rows": rows}
            for mode in ("full", "compact") if columns >= 78 else ("compact",):
                if mode == "compact" and columns >= 78:
                    tmux("send-keys", "c")
                frames = []
                refresh_rows = []
                for index, label in enumerate(PERIODS):
                    tmux("send-keys", str(index + 1))
                    frame = snapshot(label, mode == "compact")
                    assert len(frame) == rows and all(
                        len(sgr.sub("", line)) <= columns for line in frame
                    )
                    frames.append(frame)
                    hold = root / "hold-refresh"
                    hold.touch()
                    tmux("send-keys", "r")
                    busy_frame = snapshot(label, mode == "compact", refreshing=True)
                    hold.unlink()
                    snapshot(label, mode == "compact")
                    refresh_rows.append(
                        {
                            i: line
                            for i, line in enumerate(busy_frame)
                            if line != frame[i]
                        }
                    )
                layout[mode] = frames
                layout[mode + "Refresh"] = refresh_rows
            data["layouts"][str(columns)] = layout
            tmux("kill-session", "-t", session)
    finally:
        subprocess.run([*mux, "kill-server"], env=env, capture_output=True, check=False)
    return data


def render_stills(data):
    """Check the browser's text grid against tmux and save the no-JS frames."""
    from playwright.sync_api import sync_playwright

    class StaticFiles(SimpleHTTPRequestHandler):
        def log_message(self, *args):
            pass

    with ThreadingHTTPServer(
        ("127.0.0.1", 0), partial(StaticFiles, directory=DEST.parent.parent)
    ) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(channel="chrome")
                page = browser.new_page(device_scale_factor=2, reduced_motion="reduce")
                page.route(
                    "**/assets/demo.json", lambda route: route.fulfill(json=data)
                )
                page.goto(f"http://127.0.0.1:{server.server_port}")
                pane = page.locator(".demo-pane")
                images = {}
                for width, cols in [(1440, 112), (800, 80), (600, 56), (390, 36)]:
                    page.set_viewport_size({"width": width, "height": 900})
                    pane.scroll_into_view_if_needed()
                    layout = data["layouts"][str(cols)]
                    for mode in (
                        ("full", "compact") if "full" in layout else ("compact",)
                    ):
                        if mode == "compact" and "full" in layout:
                            pane.focus()
                            page.keyboard.press("c")
                        for period in range(len(PERIODS)):
                            # The window-bar buttons are visually hidden; drive the TUI keys.
                            pane.focus()
                            page.keyboard.press(str(period + 1))
                            expected = [
                                re.sub(r"\x1b\[[0-9;:]*m", "", row).rstrip()
                                for row in layout[mode][period]
                            ]
                            page.wait_for_function(
                                """expected => {
                              const rows = document.querySelectorAll(".xterm-rows > div");
                              return rows.length === expected.length && expected.every(
                                (line, i) => rows[i].textContent.trimEnd() === line);
                            }""",
                                arg=expected,
                                timeout=5000,
                            )
                            if period == 0 and (cols, mode) in (
                                (112, "full"),
                                (36, "compact"),
                            ):
                                images[mode] = pane.screenshot()
                        if mode == "compact" and "full" in layout:
                            pane.focus()
                            page.keyboard.press("c")
                browser.close()
                return images
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    binary = str(Path(sys.argv[1]).resolve())
    with tempfile.TemporaryDirectory() as name:
        data = capture(binary, Path(name))
    stills = render_stills(data)
    for mode, image in stills.items():
        (DEST.parent / f"demo-{mode}.png").write_bytes(image)
    DEST.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")) + "\n")
