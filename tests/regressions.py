"""Run the same offline CLI contract against either implementation."""

from contextlib import closing
import datetime as dt
import json
import os
import shlex
import shutil
import time
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

COMMAND = sys.argv[1:]
IS_BUN = "bun" in Path(COMMAND[0]).name
sys.argv[1:] = []
NOW = dt.datetime.now(dt.timezone.utc)
TS = NOW.isoformat()
MS = int(NOW.timestamp() * 1000)


def claude(amount, **fields):
    return dict(
        timestamp=TS,
        sessionId="session",
        message=dict(
            role="assistant", id="msg", model="known", usage=dict(input_tokens=amount)
        ),
        **fields,
    )


def direct(name="a", amount=100):
    return dict(
        timestamp=TS,
        type="token_usage_record",
        response_id=name,
        model="known",
        usage=dict(input_tokens=amount),
    )


def snapshot(last, total=None, **extra):
    info = dict(last_token_usage=last, total_token_usage=total or last)
    info.update(extra.pop("info", {}))
    return dict(
        timestamp=TS,
        type="event_msg",
        payload=dict(type="token_count", info=info, **extra),
    )


class CLI(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.projects = self.root / "claude/projects"
        self.sessions = self.root / "codex/sessions"
        self.db = self.root / "opencode.db"
        self.projects.mkdir(parents=True)
        self.sessions.mkdir(parents=True)
        self.cache = self.root / "prices"
        rates = {
            k: dict(input=v, output=0.02)
            for k, v in [("known", 0.01), ("vendor/known", 0.02)]
        }
        self.cache.write_text(
            json.dumps(dict(source="fixture", fetchedAt=TS, rates=rates, aliases={}))
        )
        self.env = dict(
            os.environ,
            HOME=str(self.root),
            XDG_CONFIG_HOME=str(self.root / ".config"),
            PATH=str(self.root) + os.pathsep + os.environ["PATH"],
            GARU_CLAUDE_DIRS=str(self.projects.parent),
            GARU_CODEX_DIRS=str(self.sessions.parent),
            GARU_OPENCODE_DBS=str(self.db),
            GARU_PRICING_CACHE=str(self.cache),
            GARU_PRICING_OFFLINE="1",
        )
        self.gh("exit 1")

    def gh(self, script):
        path = self.root / "gh"
        path.write_text("#!/bin/sh\n" + script)
        path.chmod(0o755)

    def log(self, folder, rows, name="session"):
        path = folder / (name + ".jsonl")
        path.write_bytes(
            b"".join(
                (r if isinstance(r, bytes) else json.dumps(r).encode()) + b"\n"
                for r in rows
            )
        )
        return path

    def report(self):
        return json.loads(
            subprocess.check_output([*COMMAND, "--json"], env=self.env, timeout=25)
        )

    def agent(self, index):
        return self.report()["tokens"]["agents"][index]

    @unittest.skipUnless(sys.platform == "darwin", "macOS allocator setting")
    def test_macos_allocator_default_and_override(self):
        observed = self.root / "allocator-setting"
        # Darwin ps reads the parent's exec-time environment from KERN_PROCARGS2.
        self.gh(
            'ps eww -p "$PPID" -o command= | tr " " "\\n" | '
            'sed -n "s/^MallocSpaceEfficient=//p" > "$HOME/allocator-setting"\nexit 1'
        )
        self.env.pop("MallocSpaceEfficient", None)
        self.report()
        self.assertEqual(observed.read_text().strip(), "1")
        self.env["MallocSpaceEfficient"] = "0"
        self.report()
        self.assertEqual(observed.read_text().strip(), "0")

    def test_claude_snapshots_cost_and_order(self):
        a, b = claude(80, costUSD=2), claude(100)
        b["timestamp"] = (NOW + dt.timedelta(seconds=1)).isoformat()
        for rows in ([a, b], [b, a]):
            self.log(self.projects, rows)
            use = self.agent(0)["last24Hours"]
            self.assertEqual((use["total"], use["estimatedCostUSD"]), (100, 2))

        self.log(self.projects, [a])
        self.log(self.projects, [b], "copy")
        use = self.agent(0)["last24Hours"]
        self.assertEqual((use["total"], use["estimatedCostUSD"]), (100, 2))

    def test_claude_sidechain_requests(self):
        rows = [
            claude(100, requestId="r1", isSidechain=True),
            claude(100, requestId="r1"),
            claude(120, requestId="r2"),
        ]
        for order in (rows, rows[::-1]):
            self.log(self.projects, order)
            self.assertEqual(self.agent(0)["last24Hours"]["total"], 220)

    def test_cache_and_nested(self):
        row = claude(2, requestId="r", costUSD=9)
        row["message"]["usage"].update(
            cache_creation_input_tokens=2000, cache_creation={}
        )
        self.log(self.projects, [{"sessionId": "session", "data": {"message": row}}])
        self.assertEqual(self.agent(0)["last24Hours"]["estimatedCostUSD"], 9)
        self.log(
            self.projects, [{"sessionId": "session", "data": {"message": row}}, row]
        )
        use = self.agent(0)["last24Hours"]
        self.assertEqual((use["total"], use["estimatedCostUSD"]), (2002, 9))

    def test_codex_record_orders(self):
        record = direct()
        snap = snapshot(record["usage"])
        compact = dict(type="compacted", payload=dict(compaction_response_id="a"))
        for rows in (
            [record],
            [snap, record, compact],
            [record, snap],
            [compact, record, snap],
        ):
            self.log(self.sessions, rows)
            use = self.agent(1)["last24Hours"]
            self.assertEqual((use["total"], use["estimatedCostUSD"]), (100, 1))

    def test_codex_named_controls(self):
        a = direct()
        self.log(
            self.sessions,
            [
                a,
                snapshot(a["usage"], response_id="b"),
                snapshot(a["usage"], {"input_tokens": 200}, response_id="a"),
            ],
        )
        self.assertEqual(self.agent(1)["last24Hours"]["total"], 200)

    def test_sessions_and_copies(self):
        for filename, session in [("x", "one"), ("y", "two"), ("z", "two")]:
            self.log(
                self.sessions,
                [
                    dict(type="session_meta", payload=dict(id=session)),
                    snapshot({"input_tokens": 100}),
                ],
                filename,
            )
        self.assertEqual(self.agent(1)["last24Hours"]["total"], 200)

    def test_reasoning(self):
        first = dict(
            input_tokens=100,
            output_tokens=60,
            reasoning_output_tokens=20,
            total_tokens=160,
        )
        second = dict(first, output_tokens=40)
        rows = [
            snapshot(first, model="known"),
            snapshot(
                second,
                {k: v * 2 for k, v in first.items()},
                info=dict(last_usage_includes_reasoning=False),
                model="known",
            ),
        ]
        self.log(self.sessions, rows)
        use = self.agent(1)["last24Hours"]
        self.assertEqual((use["total"], use["output"], use["reasoning"]), (320, 80, 40))
        self.assertAlmostEqual(use["estimatedCostUSD"], 4.4)

    def test_opencode_rows(self):
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("create table message(id text, time_created integer, data text)")
            rows = [
                ("bad", MS, "{"),
                ("old", MS - 365 * 86400000, "{"),
                (
                    "one",
                    MS,
                    json.dumps(
                        dict(
                            role="assistant",
                            tokens={"input": 100},
                            providerID="vendor",
                            modelID="known",
                        )
                    ),
                ),
                (
                    "two",
                    MS // 1000,
                    json.dumps(
                        dict(
                            role="assistant",
                            tokens={"input": 100},
                            providerID="claude-agent",
                            cost=9,
                        )
                    ),
                ),
            ]
            db.executemany("insert into message values(?,?,?)", rows)
        agent = self.agent(2)
        self.assertEqual(len(agent["warnings"]), 1)
        self.assertEqual(
            (agent["last24Hours"]["total"], agent["last24Hours"]["estimatedCostUSD"]),
            (200, 11),
        )

    def test_source_paths(self):
        file = self.log(self.root, [claude(100, costUSD=0)])
        (self.projects / "link.jsonl").symlink_to(file)
        (self.projects / "again.jsonl").symlink_to(file)
        (self.projects / "cycle").symlink_to(self.projects)
        os.utime(file, (10, 10))
        for key, provider, path in [
            ("GARU_CODEX_DIRS", "CODEX_HOME", self.sessions.parent),
            ("GARU_CLAUDE_DIRS", "CLAUDE_CONFIG_DIR", self.projects.parent),
        ]:
            del self.env[key]
            self.env[provider] = str(path)
        report = self.report()["tokens"]["agents"]
        self.assertEqual(
            (
                report[0]["last24Hours"]["total"],
                report[0]["last24Hours"]["estimatedCostUSD"],
            ),
            (100, 0),
        )
        self.assertEqual(report[1]["sources"], 1)

    def seed_additional_local_sources(self):
        def write(path, rows, document=None):
            path = self.root / path
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(json.dumps(document) if document is not None else
                            "\n".join(json.dumps(row) for row in rows) + "\n")

        gemini = dict(type="gemini", id="g1", model="known", timestamp=TS,
                      tokens=dict(input=10, cached=3, output=4, thoughts=2, tool=1, total=17))
        week = (NOW - dt.timedelta(days=3)).isoformat()
        month = (NOW - dt.timedelta(days=12)).isoformat()
        agy = dict(step_index=1, source="MODEL", type="PLANNER_RESPONSE", status="DONE",
                   created_at=TS, model="known", input_tokens=10, cache_read_tokens=5,
                   output_tokens=4)
        write(".gemini/antigravity-cli/brain/conv-1/.system_generated/logs/transcript.jsonl", [
            agy,
            dict(agy, input_tokens=1, cache_read_tokens=0, output_tokens=0),
            dict(step_index=0, source="USER", type="USER_INPUT", status="DONE", created_at=TS),
            dict(agy, step_index=2, created_at=week, input_tokens=6, cache_read_tokens=3, output_tokens=2),
            dict(agy, step_index=3, created_at=(NOW - dt.timedelta(days=32)).isoformat()),
        ])
        write(".gemini/antigravity/brain/conv-1/.system_generated/logs/transcript.jsonl", [agy])
        write(".gemini/antigravity/brain/conv-2/.system_generated/logs/transcript.jsonl", [
            dict(step_index=4, source="SYSTEM", type="CHECKPOINT", status="DONE",
                 created_at=TS, input_tokens=2, cache_read_tokens=4, output_tokens=1),
        ])
        write(".gemini/tmp/project/chats/session-1.json", [],
              dict(messages=[gemini, dict(gemini, id="g2", timestamp=week)]))
        write(".gemini/tmp/project/chats/session-1.jsonl",
              [gemini, {"$set": {"messages": [gemini]}}, dict(gemini, type="user", id="g3")])
        pi = dict(type="message", id="abc", timestamp=TS,
                  message=dict(role="assistant", model="known",
                               usage=dict(input=7, cacheRead=3, cacheWrite=1, output=4,
                                          totalTokens=15, cost=dict(total=0.25))))
        write(".pi/agent/sessions/project/session.jsonl", [pi, pi, dict(pi, id="openclaw")])
        write(".openclaw/agents/main/sessions/1.jsonl", [dict(pi, id="openclaw"), dict(pi, id="native")])
        qwen = dict(type="assistant", uuid="q1", timestamp=month, model="known",
                    usageMetadata=dict(promptTokenCount=11, candidatesTokenCount=9,
                                       thoughtsTokenCount=3, cachedContentTokenCount=5,
                                       totalTokenCount=20))
        write(".qwen/projects/test/chats/chat.jsonl", [qwen, qwen])
        copilot = dict(type="session.usage_record", timestamp=TS, id="c",
                       data=dict(usage=dict(inputTokens=18, outputTokens=7, cacheReadTokens=4,
                                            cacheWriteTokens=2, reasoningTokens=3, cost=99)))
        write(".copilot/session-state/one/events.jsonl", [
            copilot, copilot, dict(copilot, type="session.shutdown"),
            dict(copilot, id="old", timestamp=(NOW - dt.timedelta(days=32)).isoformat())])
        def receipt(event_id, **accounting):
            return dict(copilot, id=event_id, data=dict(usage=dict(copilot["data"]["usage"], accounting=accounting)))
        write(".copilot/session-state/two/events.jsonl", [
            receipt("p1", sourceSessionId="parent", sequence=1, usageId="usage-1"),
            receipt("p2", sourceSessionId="child", sequence=1),
            receipt("p3", usageId="usage-3"),
        ])
        write(".copilot/session-state/mirror/events.jsonl", [
            receipt("relay-1", sourceSessionId="parent", sequence=1),
            receipt("relay-3", usageId="usage-3"),
        ])
        for extension in ["saoudrizwan.claude-dev", "rooveterinaryinc.roo-cline", "kilocode.kilo-code"]:
            row = dict(type="say", say="api_req_started", ts=MS, modelInfo=dict(modelId="known"),
                       text=json.dumps(dict(tokensIn=12, tokensOut=5, cacheReads=3, cacheWrites=2, cost=0.5)))
            path = f".config/Code/User/globalStorage/{extension}/tasks/same-task/ui_messages.json"
            if extension == "rooveterinaryinc.roo-cline":
                # Seconds and milliseconds denoting the same instant are one event.
                old_roo = dict(row, ts=int((NOW - dt.timedelta(days=3)).timestamp()),
                               text=json.dumps(dict(apiProtocol="anthropic", tokensIn=4,
                                                    cacheReads=10, cacheWrites=2, tokensOut=3)))
                write(path, [], [dict(row, ts=MS // 1000), dict(row, ts=MS // 1000 * 1000), old_roo])
            else:
                write(path, [], [row, row, dict(row, say="text")])

    def test_additional_local_sources(self):
        self.seed_additional_local_sources()
        tokens = self.report()["tokens"]
        agents = {a["agent"]: a for a in tokens["agents"]}
        def window(name, key="last24Hours"):
            return agents[name][key]
        expected = {"Antigravity": 26, "Gemini CLI": 17, "GitHub Copilot CLI": 100, "Pi": 30,
                    "OpenClaw": 15, "Qwen Code": 0, "Cline": 22, "Roo Code": 17, "Kilo Code": 17}
        self.assertEqual(len(agents), 12)
        for name, total in expected.items():
            self.assertEqual(window(name)["total"], total, name)
        self.assertEqual(window("Antigravity")["input"], 12)
        self.assertEqual(window("Antigravity")["cacheRead"], 9)
        self.assertEqual(window("Antigravity")["output"], 5)
        self.assertEqual(window("Antigravity")["unpricedModels"], ["unknown"])
        self.assertEqual(window("Antigravity", "last7Days")["total"], 37)
        self.assertEqual(window("Pi")["estimatedCostUSD"], 0.50)
        self.assertEqual(window("GitHub Copilot CLI")["output"], 16)
        self.assertEqual(window("GitHub Copilot CLI")["estimatedCostUSD"], 0)
        self.assertEqual(window("Cline")["input"], 12)
        self.assertEqual(window("Roo Code")["input"], 7)
        self.assertEqual(window("Roo Code", "last7Days")["total"], 17 + 19)
        self.assertEqual(window("Qwen Code", "last30Days")["output"], 6)
        self.assertEqual(window("Gemini CLI", "last7Days")["total"], 34)
        self.assertEqual(tokens["last30Days"]["total"], sum(expected.values()) + 17 + 20 + 19 + 11)

    def test_antigravity_effort_model_pricing_and_warnings(self):
        self.serve_prices({
            "gemini/gemini-4-neon": dict(
                input_cost_per_token=0.000003,
                output_cost_per_token=0.000015,
                cache_read_input_token_cost=0.00000015,
            ),
            "vertex_ai/gemini-4-neon": dict(
                input_cost_per_token=0.000004,
                output_cost_per_token=0.00002,
                cache_read_input_token_cost=0.0000002,
            ),
            "claude-opus-4-6": dict(
                input_cost_per_token=0.000005,
                output_cost_per_token=0.000025,
            ),
        })
        self.cache.unlink()
        logs = self.root / ".gemini/antigravity-cli/brain/conv-live/.system_generated/logs"
        logs.mkdir(parents=True)
        transcript = self.log(logs, [
            dict(step_index=1, source="MODEL", type="PLANNER_RESPONSE", status="DONE",
                 created_at=TS, model="gemini-4-neon-high",
                 input_tokens=1000, cache_read_tokens=2000, output_tokens=100),
            dict(step_index=2, source="MODEL", type="PLANNER_RESPONSE", status="DONE",
                 created_at=TS, model="claude-opus-4-6-high",
                 input_tokens=1000, cache_read_tokens=0, output_tokens=100),
            dict(step_index=3, source="SYSTEM", type="CHECKPOINT", status="DONE",
                 created_at=TS, input_tokens=500, cache_read_tokens=1000, output_tokens=50),
            b"{",
        ], "transcript")
        agent = next(a for a in self.report()["tokens"]["agents"] if a["agent"] == "Antigravity")
        usage = agent["last24Hours"]
        self.assertEqual(agent["sources"], 1)
        self.assertEqual(
            (usage["input"], usage["cacheRead"], usage["output"], usage["total"]),
            (2500, 3000, 250, 5750),
        )
        self.assertAlmostEqual(
            usage["estimatedCostUSD"],
            1000 * 0.000003 + 2000 * 0.00000015 + 100 * 0.000015
            + 1000 * 0.000005 + 100 * 0.000025,
        )
        self.assertEqual(usage["unpricedModels"], ["unknown"])
        self.assertIn(f"Skipped 1 malformed records in {transcript}", agent["warnings"])

    @unittest.skipUnless(shutil.which("tmux"), "tmux not installed")
    def test_short_pane_agent_table(self):
        self.seed_additional_local_sources()
        mux = ["tmux", "-f", "/dev/null", "-S", str(self.root / "usage-socket")]
        subprocess.run([*mux, "new-session", "-d", "-x", "120", "-y", "24",
                        shlex.join(COMMAND)], env=self.env, check=True)
        self.addCleanup(subprocess.run, [*mux, "kill-server"], capture_output=True)
        def screen():
            return subprocess.check_output([*mux, "capture-pane", "-p"], text=True, env=self.env)
        self.until(lambda: "+11 in --json" in screen())
        rendered = screen()
        self.assertIn("GitHub Copilot CLI", rendered)
        self.assertNotIn("Qwen Code", rendered)
        self.assertIn("Total", rendered)
        self.assertIn("cached · included in total", rendered)

    def test_cline_cached_inputs(self):
        tasks = self.root / ".config/Code/User/globalStorage/saoudrizwan.claude-dev/tasks"
        for provider, classic, uncached in [
            ("openai", True, 8), ("litellm", True, 8), ("openai-native", True, 12),
            ("anthropic", True, 12), ("openai", False, 12), (None, True, 12),
        ]:
            with self.subTest(provider=provider, classic=classic):
                payload = dict(tokensIn=12, tokensOut=2, cacheReads=4, cacheWrites=0)
                if classic:
                    payload["request"] = "test"
                path = tasks / "one/ui_messages.json"
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(json.dumps([dict(type="say", say="api_req_started", ts=MS,
                    modelInfo=dict(modelId="known", providerId=provider), text=json.dumps(payload))]))
                cline = next(a for a in self.report()["tokens"]["agents"] if a["agent"] == "Cline")
                usage = cline["last24Hours"]
                self.assertEqual((usage["input"], usage["cacheRead"], usage["total"]),
                                 (uncached, 4, uncached + 6))

    def test_local_source_read_errors(self):
        chats = self.root / ".gemini/tmp/project/chats"
        chats.mkdir(parents=True)
        row = dict(type="gemini", id="valid", timestamp=TS, tokens=dict(input=9))
        lines = self.log(chats, [b"{", b"\xff", row], "session-a")
        bad_doc = chats / "session-b.json"
        bad_doc.write_text("{")
        cline = self.root / ".config/Code/User/globalStorage/saoudrizwan.claude-dev/tasks/one/ui_messages.json"
        cline.parent.mkdir(parents=True)
        msg = dict(type="say", say="api_req_started", ts=MS)
        cline.write_text(json.dumps([dict(msg, text="{"), dict(msg, text="null"), msg,
                                     dict(msg, text="{}"), dict(msg, say="text", text="plain"),
                                     dict(msg, text='{"tokensOut": 3}')]))
        agents = {a["agent"]: a for a in self.report()["tokens"]["agents"]}
        self.assertEqual(agents["Gemini CLI"]["last24Hours"]["total"], 9)
        self.assertIn(f"Skipped 2 malformed records in {lines}", agents["Gemini CLI"]["warnings"])
        self.assertTrue(any(w.startswith(f"Cannot read {bad_doc}:") for w in agents["Gemini CLI"]["warnings"]))
        self.assertEqual(agents["Cline"]["last24Hours"]["total"], 3)
        self.assertIn(f"Skipped 3 malformed records in {cline}", agents["Cline"]["warnings"])

    @unittest.skipIf(hasattr(os, "geteuid") and os.geteuid() == 0, "root bypasses file permissions")
    def test_unreadable_local_source(self):
        chats = self.root / ".qwen/projects/test/chats"
        chats.mkdir(parents=True)
        path = self.log(chats, [], "private")
        path.chmod(0)
        self.addCleanup(path.chmod, 0o600)
        agent = next(a for a in self.report()["tokens"]["agents"] if a["agent"] == "Qwen Code")
        self.assertEqual((agent["sources"], agent["last24Hours"]["total"]), (0, 0))
        self.assertTrue(any(w.startswith(f"Cannot read {path}:") for w in agent["warnings"]))

    def test_unknown_option(self):
        result = subprocess.run(
            [*COMMAND, "--json", "--typo"], env=self.env, capture_output=True
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(result.stdout)
        self.assertTrue(result.stderr.startswith(b"garu: Unknown option:"), result.stderr)

    def test_cli_brand(self):
        version = subprocess.check_output([*COMMAND, "--version"], text=True).strip()
        help_text = subprocess.check_output([*COMMAND, "--help"], text=True)
        self.assertEqual(help_text.splitlines()[0], f"garu {version}")
        self.assertIn("garu --json", help_text)
        self.assertIn("garu --update", help_text)

    def test_self_update(self):
        if IS_BUN:
            self.skipTest("Rust self-update")
        import hashlib
        import http.server
        import platform
        import threading

        targets = {
            ("Darwin", "arm64"): "aarch64-apple-darwin",
            ("Darwin", "x86_64"): "x86_64-apple-darwin",
            ("Linux", "aarch64"): "aarch64-unknown-linux-musl",
            ("Linux", "arm64"): "aarch64-unknown-linux-musl",
            ("Linux", "x86_64"): "x86_64-unknown-linux-musl",
            ("Linux", "amd64"): "x86_64-unknown-linux-musl",
        }
        target = targets.get((platform.system(), platform.machine()))
        if target is None:
            self.skipTest(f"unsupported platform {(platform.system(), platform.machine())}")

        install_dir = self.root / "bin"
        install_dir.mkdir()
        exe = install_dir / "garu"
        shutil.copy2(COMMAND[0], exe)
        link = install_dir / "garu-link"
        link.symlink_to(exe)
        original_bytes = exe.read_bytes()
        original_digest = hashlib.sha256(original_bytes).hexdigest()

        state = {"script": "", "binary": b"", "binary_hits": 0}

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(inner):
                if inner.path == "/install.sh":
                    inner.send_response(200)
                    inner.end_headers()
                    inner.wfile.write(state["script"].encode())
                elif inner.path.startswith("/bin/"):
                    state["binary_hits"] += 1
                    inner.send_response(200)
                    inner.end_headers()
                    inner.wfile.write(state["binary"])
                else:
                    inner.send_response(404)
                    inner.end_headers()

            def log_message(inner, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        env = dict(
            self.env,
            GARU_RELEASE_ORIGIN=f"http://127.0.0.1:{server.server_port}",
        )

        # Reject combining --update with other options.
        bad_flags = subprocess.run(
            [str(link), "--update", "--json"], env=env, capture_output=True, text=True
        )
        self.assertNotEqual(bad_flags.returncode, 0)
        self.assertIn("--update cannot be combined", bad_flags.stderr)

        # Already up to date: matching SHA-256 skips downloading the binary.
        state["script"] = f"        target={target}; digest={original_digest} ;;\n"
        up_to_date = subprocess.run(
            [str(link), "--update"], env=env, capture_output=True, text=True
        )
        self.assertEqual(up_to_date.returncode, 0, up_to_date.stderr)
        self.assertIn("already up to date", up_to_date.stdout)
        self.assertEqual(state["binary_hits"], 0)
        self.assertEqual(exe.read_bytes(), original_bytes)

        # Missing/malformed digest fails cleanly without touching the binary.
        state["script"] = f"        target={target}; digest=not-a-digest ;;\n"
        bad_manifest = subprocess.run(
            [str(link), "--update"], env=env, capture_output=True, text=True
        )
        self.assertNotEqual(bad_manifest.returncode, 0)
        self.assertIn("valid digest", bad_manifest.stderr)
        self.assertEqual(exe.read_bytes(), original_bytes)

        # Checksum mismatch refuses replacement and leaves original binary intact.
        new_payload = b"#!/bin/sh\necho 9.9.9\n"
        new_digest = hashlib.sha256(new_payload).hexdigest()
        state["script"] = f"        target={target}; digest={new_digest} ;;\n"
        state["binary"] = b"corrupted-binary"
        mismatch = subprocess.run(
            [str(link), "--update"], env=env, capture_output=True, text=True
        )
        self.assertNotEqual(mismatch.returncode, 0)
        self.assertIn("Checksum mismatch", mismatch.stderr)
        self.assertEqual(exe.read_bytes(), original_bytes)

        # Broken binary that fails --version rolls back to the original binary.
        broken_payload = b"#!/bin/sh\nexit 1\n"
        broken_digest = hashlib.sha256(broken_payload).hexdigest()
        state["script"] = f"        target={target}; digest={broken_digest} ;;\n"
        state["binary"] = broken_payload
        rolled_back = subprocess.run(
            [str(link), "--update"], env=env, capture_output=True, text=True
        )
        self.assertNotEqual(rolled_back.returncode, 0)
        self.assertIn("restored previous binary", rolled_back.stderr)
        self.assertEqual(exe.read_bytes(), original_bytes)

        # Valid update replaces the symlink target atomically and preserves the symlink.
        state["script"] = f"        target={target}; digest={new_digest} ;;\n"
        state["binary"] = new_payload
        updated = subprocess.run(
            [str(link), "--update"], env=env, capture_output=True, text=True
        )
        self.assertEqual(updated.returncode, 0, updated.stderr)
        self.assertIn("-> 9.9.9", updated.stdout)
        self.assertTrue(link.is_symlink())
        self.assertEqual(exe.read_bytes(), new_payload)
        self.assertEqual(
            subprocess.check_output([str(link), "--version"], text=True).strip(),
            "9.9.9",
        )

    def serve_prices(self, feed):
        import http.server
        import threading

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(inner):
                inner.send_response(200)
                inner.end_headers()
                inner.wfile.write(json.dumps(feed).encode())

            def log_message(inner, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.env.update(
            GARU_PRICING_URL=f"http://127.0.0.1:{server.server_port}/prices",
            GARU_PRICING_OFFLINE="0",
        )

    def test_prices(self):
        raw = dict(
            input_cost_per_token=0.000002,
            output_cost_per_token=0.00001,
            input_cost_per_token_priority=0.000004,
            input_cost_per_token_flex=0.000001,
            input_cost_per_token_ultrafast=0.000006,
            output_cost_per_token_priority=0.00002,
            cache_read_input_token_cost=0.0000001,
            cache_read_input_token_cost_priority=0.0000002,
            input_cost_per_token_above_272k_tokens=0.000004,
            output_cost_per_token_above_272k_tokens=0.000015,
            cache_read_input_token_cost_above_272k_tokens=0.0000002,
        )
        self.serve_prices(
            {"gpt-6.2-sol": raw, "bad": {"input_cost_per_token": "invalid"}}
        )
        self.cache.unlink()
        for tier, n, cached, out, expected in [
            ("priority", 100000, 0, 0, 0.4),
            ("standard", 100000, 0, 0, 0.2),
            ("flex", 100000, 0, 0, 0.1),
            ("ultrafast", 100000, 0, 0, 0.6),
            (
                "priority",
                100000,
                1000,
                200,
                99000 * 0.000004 + 1000 * 0.0000002 + 200 * 0.00002,
            ),
            (
                "standard",
                272000,
                1000,
                200,
                271000 * 0.000002 + 1000 * 0.0000001 + 200 * 0.00001,
            ),
            (
                "standard",
                272001,
                1000,
                200,
                271001 * 0.000004 + 1000 * 0.0000002 + 200 * 0.000015,
            ),
        ]:
            settings = dict(
                type="event_msg",
                payload=dict(
                    type="thread_settings_applied",
                    thread_settings=dict(model="gpt-6.2-sol", service_tier=tier),
                ),
            )
            self.log(
                self.sessions,
                [
                    settings,
                    snapshot(
                        dict(
                            input_tokens=n,
                            cached_input_tokens=cached,
                            output_tokens=out,
                        )
                    ),
                ],
            )
            report = self.report()
            if tier == "priority" and n == 100000 and not cached and not IS_BUN:
                self.assertIn("bad", " ".join(report["warnings"]))
            self.assertAlmostEqual(
                report["tokens"]["last24Hours"]["estimatedCostUSD"], expected
            )

    def test_component_thresholds(self):
        self.serve_prices(
            {
                "known": dict(
                    input_cost_per_token=0.00001,
                    output_cost_per_token=0.00002,
                    input_cost_per_token_above_200k_tokens=0.00002,
                    output_cost_per_token_above_272k_tokens=0.00006,
                    input_cost_per_token_priority=0.00003,
                    output_cost_per_token_priority=0.00005,
                )
            }
        )
        self.cache.unlink()
        for tier, cost in [
            ("standard", 300000 * 0.00002 + 100 * 0.00006),
            ("priority", 300000 * 0.00003 + 100 * 0.00005),
        ]:
            settings = dict(
                type="event_msg",
                payload=dict(
                    type="thread_settings_applied",
                    thread_settings=dict(model="known", service_tier=tier),
                ),
            )
            self.log(
                self.sessions,
                [settings, snapshot(dict(input_tokens=300000, output_tokens=100))],
            )
            self.assertAlmostEqual(
                self.agent(1)["last24Hours"]["estimatedCostUSD"], cost
            )

    def test_write_failure_and_empty_feed(self):
        feed = {"known": dict(input_cost_per_token=0.02, output_cost_per_token=0.02)}
        self.serve_prices(feed)
        self.log(self.projects, [claude(100)])
        self.env["GARU_PRICING_CACHE"] = str(self.cache / "child")
        report = self.report()
        self.assertAlmostEqual(report["tokens"]["last24Hours"]["estimatedCostUSD"], 2)
        self.assertIn("save", " ".join(report["warnings"]))
        self.env["GARU_PRICING_CACHE"] = str(self.cache)
        original = json.loads(self.cache.read_text())
        original["fetchedAt"] = (NOW + dt.timedelta(days=7)).isoformat()
        self.cache.write_text(json.dumps(original))
        feed.clear()
        report = self.report()
        self.assertAlmostEqual(report["tokens"]["last24Hours"]["estimatedCostUSD"], 1)
        self.assertIn("no usable", " ".join(report["warnings"]))
        self.assertEqual(json.loads(self.cache.read_text()), original)

    def test_unpriced_windows(self):
        self.cache.unlink()
        old = claude(7)
        old.update(timestamp=(NOW - dt.timedelta(days=9)).isoformat(), requestId="old")
        self.log(
            self.projects,
            [claude(100, costUSD=9), old | {"message": old["message"] | {"id": "old"}}],
        )
        tokens = self.report()["tokens"]
        for group in (tokens, tokens["agents"][0]):
            for window in ("last24Hours", "last7Days", "last30Days"):
                self.assertEqual(
                    group[window]["unpricedModels"],
                    ["known"] if window == "last30Days" else [],
                )
                self.assertEqual(group[window]["estimatedCostUSD"], 9)

    def test_totals_without_breakdown(self):
        self.log(self.sessions, [snapshot({"total_tokens": 100}, model="known")])
        usage = self.agent(1)["last24Hours"]
        self.assertEqual((usage["total"], usage["unpricedModels"]), (100, ["known"]))
        detail = snapshot({"input_tokens": 100, "total_tokens": 100}, model="known")
        self.log(
            self.sessions, [snapshot({"total_tokens": 100}, model="known"), detail]
        )
        usage = self.agent(1)["last24Hours"]
        self.assertEqual((usage["total"], usage["estimatedCostUSD"]), (100, 1))
        detail["payload"]["response_id"] = "detailed"
        self.log(
            self.sessions, [snapshot({"total_tokens": 100}, model="known"), detail]
        )
        usage = self.agent(1)["last24Hours"]
        self.assertEqual((usage["total"], usage["estimatedCostUSD"]), (100, 1))
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("create table message(id text,time_created integer,data text)")
            db.execute(
                "insert into message values(?,?,?)",
                (
                    "o",
                    MS,
                    json.dumps(
                        dict(role="assistant", tokens={"total": 50}, modelID="known")
                    ),
                ),
            )
        usage = self.agent(2)["last24Hours"]
        self.assertEqual((usage["total"], usage["unpricedModels"]), (50, ["known"]))

    def test_opencode_source_and_aliases(self):
        self.log(self.projects, [claude(100, requestId="r1", costUSD=9)])
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("create table other(x)")
        a = self.agent(2)
        self.assertFalse(a["sources"])
        self.assertIn("schema", " ".join(a["warnings"]))
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("create table message(id text,time_created integer,data text)")
            db.execute("create index recent on message(time_created)")
            db.execute("create table session_message(id text, wrong_schema text)")
            rows = [("copy", {"requestId": "r1"}), ("unique", {"modelID": "known"})]
            db.executemany(
                "insert into message values(?,?,?)",
                [
                    (
                        i,
                        MS,
                        json.dumps(
                            dict(
                                role="assistant",
                                providerID="claude-agent",
                                tokens={"input": 100},
                            )
                            | extra
                        ),
                    )
                    for i, extra in rows
                ],
            )
        report = self.report()
        self.assertEqual(report["tokens"]["last24Hours"]["total"], 200)
        self.assertEqual(report["tokens"]["last24Hours"]["estimatedCostUSD"], 10)
        self.assertTrue(report["tokens"]["agents"][2]["warnings"])

    def test_sources_missing_idle_and_explicit_precedence(self):
        self.env["CLAUDE_CONFIG_DIR"] = str(self.projects.parent)
        self.env["GARU_CLAUDE_DIRS"] = str(self.root / "absent")
        self.log(self.projects, [claude(100)])
        self.log(
            self.sessions,
            [
                snapshot({"input_tokens": 50})
                | {"timestamp": (NOW - dt.timedelta(days=40)).isoformat()}
            ],
        )
        report = self.report()["tokens"]["agents"]
        self.assertEqual(
            (report[0]["sources"], report[0]["last30Days"]["total"]), (0, 0)
        )
        self.assertIn("absent", " ".join(report[0]["warnings"]))
        self.assertEqual(
            (report[1]["sources"], report[1]["last30Days"]["total"]), (1, 0)
        )
        self.env["GARU_CLAUDE_DIRS"] = (
            " "
            + str(self.projects.parent)
            + " "
            + os.pathsep
            + " "
            + str(self.root / "absent")
        )
        self.assertEqual(self.agent(0)["sources"], 1)

    def test_invalid_utf8_and_unknown_speed(self):
        a, b = claude(100, requestId="a"), claude(20, requestId="b")
        b["message"]["usage"]["speed"] = "turbo-next"
        self.log(self.projects, [a, b"\xff", b])
        agent = self.agent(0)
        self.assertEqual(agent["last24Hours"]["total"], 120)
        self.assertIn("known", agent["last24Hours"]["unpricedModels"])
        if not IS_BUN:
            self.assertIn("UTF-8", " ".join(agent["warnings"]))

    def merged_pr(self, number, days=0, repo="me/repo"):
        merged = (NOW - dt.timedelta(days=days)).isoformat()
        return dict(id=f"PR_{number}", mergedAt=merged, updatedAt=merged,
                    repository={"nameWithOwner": repo})

    def history_stub(self, nodes, *, more=False):
        # Match the production query and require the correct cursor on each page.
        pages = [nodes[i:i + 100] for i in range(0, len(nodes), 100)] or [[]]
        root = shlex.quote(str(self.root))
        script = [
            f"cd {root} || exit 1",
            'case "$*" in *"pullRequests("*"MERGED"*"UPDATED_AT"*"DESC"*) ;; *) exit 1;; esac',
            'for arg do case "$arg" in cursor=*) page=${arg#cursor=};; esac; done',
            'cat "page-${page:-0}"',
        ]
        for index, batch in enumerate(pages):
            another = index + 1 < len(pages) or more
            page = dict(nodes=batch, pageInfo=dict(hasNextPage=another,
                        endCursor=str(index + 1) if another else None))
            (self.root / f"page-{index}").write_text(json.dumps(
                {"data": {"viewer": {"login": "me", "pullRequests": page}}}))
        self.gh("\n".join(script))

    def test_merged_history_includes_two_prs_missing_from_search(self):
        nodes = [self.merged_pr(i, days) for i, days in enumerate(
            [0] * 59 + [3] * 184 + [15] * 1136)]
        nodes.extend([self.merged_pr(2001, 20, "me/one"),
                      self.merged_pr(2002, 28, "me/two")])
        self.history_stub(nodes)
        g = self.report()["github"]
        self.assertEqual([g[k]["mergedPrs"] for k in
            ("last24Hours", "last7Days", "last30Days")], [59, 243, 1381])
        self.assertEqual(g["last30Days"]["topRepositories"][0]["mergedPrs"], 1379)
        self.assertTrue(g["totalsExact"])
        self.assertFalse(g["truncated"])

        # Re-run the same account with the history endpoint unavailable. The
        # search index misses both additional records and caps accessible rows.
        self.rest_stub(nodes[:-2])
        partial = self.report()["github"]
        self.assertFalse(partial["totalsExact"])
        self.assertEqual(partial["last30Days"]["mergedPrs"], 1000)

    def test_incomplete_history_never_confirms_totals(self):
        self.history_stub([self.merged_pr(1)], more=True)
        for failure in ("missing page", "repeated cursor", "malformed record", "graphql error"):
            if failure != "missing page":
                page = json.loads((self.root / "page-0").read_text())
                if failure == "malformed record":
                    page["data"]["viewer"]["pullRequests"]["nodes"][0]["mergedAt"] = None
                elif failure == "graphql error":
                    page["errors"] = [{"message": "incomplete response"}]
                    page["data"]["viewer"]["pullRequests"]["pageInfo"]["hasNextPage"] = False
                (self.root / "page-1").write_text(json.dumps(page))
            report = self.report()
            g = report["github"]
            self.assertFalse(g["totalsExact"], failure)
            self.assertTrue(g["truncated"], failure)
            self.assertEqual(g["last30Days"]["mergedPrs"], 1)
            self.assertIn("partial", " ".join(report["warnings"]))

    def test_history_moving_during_pagination_is_partial(self):
        nodes = [self.merged_pr(i) for i in range(101)]
        self.history_stub(nodes)
        path = self.root / "gh"
        # A different first PR on the final check means the cursor scan may have skipped a PR.
        path.write_text(path.read_text().replace('for arg do',
            'case "$*" in *"size=1") cat page-1; exit;; esac\nfor arg do'))
        g = self.report()["github"]
        self.assertFalse(g["totalsExact"])
        self.assertTrue(g["truncated"])

    def test_overlapping_history_pages_do_not_double_count(self):
        self.history_stub([self.merged_pr(i) for i in range(100)] + [self.merged_pr(99)])
        g = self.report()["github"]
        self.assertEqual(g["last30Days"]["mergedPrs"], 100)
        self.assertFalse(g["totalsExact"])

    def test_shipping_filters_on_merge_time_and_stops_on_update_time(self):
        rows = [self.merged_pr(1, -1), self.merged_pr(2, 45), self.merged_pr(3, 5),
                self.merged_pr(4, 20), self.merged_pr(5, 31)]
        rows[1]["updatedAt"] = TS  # An old PR updated recently must not end the scan.
        self.history_stub(rows, more=True)
        g = self.report()["github"]
        self.assertEqual([g[k]["mergedPrs"] for k in
            ("last24Hours", "last7Days", "last30Days")], [0, 1, 2])
        self.assertTrue(g["totalsExact"])

    def rest_stub(self, rows, *, slow_history=False):
        for i in range(0, len(rows) + 1, 100):
            (self.root / f"rest-{1 + i // 100}").write_text(json.dumps(rows[i:i + 100]))
        history = 'echo $$ > pid; exec sleep 60' if slow_history else 'exit 1'
        self.gh(
            f'cd {shlex.quote(str(self.root))} || exit 1\n'
            f'case "$*" in *"api graphql"*) {history};; *"api user"*) echo me;; '
            '*"search/issues"*) for arg do case "$arg" in page=*) page=${arg#page=};; esac; done; '
            'cat "rest-$page";; *) exit 1;; esac'
        )

    def test_rest_deduplication_and_missing_merge_time(self):
        rows = [self.merged_pr(1)] * 99 + [None, self.merged_pr(2, repo="me/b")]
        self.rest_stub(rows)
        report = self.report()["github"]
        self.assertEqual((report["source"], report["last24Hours"]["mergedPrs"]), ("rest", 2))
        self.assertFalse(report["totalsExact"])
        self.assertTrue(report["truncated"])

    def test_github_timeout_reaps_child_and_allows_rest_fallback(self):
        self.rest_stub([self.merged_pr(1)], slow_history=True)
        self.log(self.projects, [claude(100, costUSD=9)])
        report = self.report()
        self.assertEqual(report["github"]["source"], "rest")
        self.assertFalse(report["github"]["totalsExact"])
        self.assertIn("timed out", " ".join(report["warnings"]))
        self.assertEqual(report["github"]["last30Days"]["mergedPrs"], 1)
        self.assertTrue(report["warnings"])
        self.assertEqual(report["tokens"]["last24Hours"]["total"], 100)
        with self.assertRaises(ProcessLookupError):
            os.kill(int((self.root / "pid").read_text()), 0)

    @unittest.skipUnless(
        shutil.which("tmux"), "tmux required for terminal layout fixtures"
    )
    def test_terminal_layout(self):

        socket = str(self.root / "tmux")

        def tmux(*args):
            return subprocess.check_output(
                ["tmux", "-S", socket, *args],
                env=self.env,
                stderr=subprocess.DEVNULL,
                text=True,
            )

        self.cache.unlink()
        self.log(self.projects, [claude(100, costUSD=9)])
        cmd = shlex.join(COMMAND)
        for width, height in [(80, 24), (100, 24), (104, 36), (140, 36)]:
            if not (self.root / "tmux").exists():
                tmux("new-session", "-d", "-x", str(width), "-y", str(height), cmd)
                self.addCleanup(
                    subprocess.run,
                    ["tmux", "-S", socket, "kill-server"],
                    capture_output=True,
                )
            else:
                tmux("resize-window", "-x", str(width), "-y", str(height))
            end = time.monotonic() + 5
            while True:
                screen = tmux("capture-pane", "-p")
                if (
                    "GitHub unavailable" in screen
                    and "$9.00" in screen
                    and "quit" in screen
                    and "warning" in screen
                ):
                    break
                if time.monotonic() > end:
                    self.fail(f"{width}x{height}\n{screen}")
                time.sleep(0.05)
            self.assertGreaterEqual(screen.count("$9.00"), 2, screen)
            self.assertRegex(screen, "[█▀▄]")
            self.assertNotIn("No merged", screen)
            self.assertRegex(screen, r"(?m)^\s*garu\s")
            self.assertIn("COST", screen)
            if width == 140 and not IS_BUN:
                output = self.root / "frames"
                tmux("pipe-pane", "cat > " + shlex.quote(str(output)))
                self.until(output.exists)
                time.sleep(0.25)
                before = output.stat().st_size
                time.sleep(0.5)
                self.assertEqual(
                    output.stat().st_size, before, "idle dashboard wrote another frame"
                )
                tmux("send-keys", "2")
                self.until(lambda: "showing 7 days" in tmux("capture-pane", "-p"))
                self.assertGreater(output.stat().st_size, before)
                tmux("send-keys", "1")
        self.history_stub([self.merged_pr(i, repo=f"org/r{i}") for i in range(10)])
        tmux("resize-window", "-x", "100", "-y", "24")
        tmux("send-keys", "r")
        end = time.monotonic() + 5
        while True:
            screen = tmux("capture-pane", "-p")
            if "org/r0" in screen:
                break
            if time.monotonic() > end:
                self.fail(screen)
            time.sleep(0.05)
        if not IS_BUN:
            self.assertTrue("org/r9" in screen or "more · see --json" in screen, screen)
        tmux("send-keys", "q")

    @unittest.skipUnless(shutil.which("tmux"), "tmux needed for popup fixture")
    def test_compact_dashboard(self):
        self.log(self.projects, [claude(100, costUSD=9)])
        tmux = self.terminal([*COMMAND, "--compact"])

        def screen():
            return subprocess.check_output([*tmux, "capture-pane", "-p"], text=True)

        def send(*args):
            subprocess.run([*tmux, *args], check=True)

        self.until(lambda: "c expand" in screen() and "syncing" not in screen())
        labels = ("PRs merged", "Total tokens", "Output tokens", "Estimated cost")
        for width, height in [(64, 14), (32, 6), (60, 2)]:
            send("resize-window", "-x", str(width), "-y", str(height))

            def resized():
                pane = screen()
                return (
                    len(pane.splitlines()) == height
                    and all(label in pane for label in labels)
                    and ("█" if height == 14 else "$9.00") in pane
                )

            self.until(resized)
            self.assertNotIn("Shipping ·", screen())
        send("send-keys", "2")
        send("resize-window", "-x", "100", "-y", "24")
        self.until(lambda: "c expand" in screen() and "7 days" in screen())
        send("send-keys", "c")
        self.until(lambda: "Shipping · 7 days" in screen())
        send("resize-window", "-x", "64", "-y", "14")
        self.until(lambda: "Shipping ·" not in screen())
        send("resize-window", "-x", "100", "-y", "24")
        self.until(lambda: "Shipping · 7 days" in screen())
        send("send-keys", "c")
        self.until(lambda: "c expand" in screen() and "Shipping ·" not in screen())
        send("send-keys", "q")

    @unittest.skipUnless(shutil.which("tmux"), "tmux needed for metric units")
    def test_unscaled_card_units(self):
        self.history_stub([self.merged_pr(1)])
        self.log(self.projects, [claude(100, costUSD=9)])
        tmux = self.terminal([*COMMAND, "--compact"])
        subprocess.run([*tmux, "resize-window", "-x", "32", "-y", "6"], check=True)
        def screen():
            return subprocess.check_output([*tmux, "capture-pane", "-p"], text=True)
        self.until(lambda: "$9.00" in screen())
        self.assertIn("100 tokens", screen())
        self.assertIn("0 tokens", screen())
        self.assertIn("1 PR", screen())
        subprocess.run([*tmux, "resize-window", "-x", "12", "-y", "1"], check=True)
        self.until(lambda: "Widen" in screen())

    @unittest.skipUnless(shutil.which("tmux"), "tmux needed for refresh fixture")
    def test_month_refresh_preserves_verified_count_and_accepts_new_totals(self):
        self.history_stub([self.merged_pr(0)], more=True)
        tmux = self.terminal([*COMMAND, "--compact"])

        def send(*args):
            subprocess.run([*tmux, *args], check=True)

        def screen():
            return subprocess.check_output([*tmux, "capture-pane", "-p"], text=True)

        send("resize-window", "-x", "40", "-y", "6")
        send("send-keys", "3")
        self.until(lambda: "1 PR (partial)" in screen())
        self.history_stub([self.merged_pr(i) for i in range(1373)])
        send("send-keys", "r")
        self.until(lambda: "1,373 PRs" in screen())
        (self.root / "page-1").unlink()
        send("send-keys", "r")
        self.until(lambda: "1,373 PRs (stale)" in screen())
        self.history_stub([self.merged_pr(i) for i in range(1372)])
        send("send-keys", "r")
        self.until(lambda: "1,372 PRs" in screen() and "(stale)" not in screen())
        send("send-keys", "q")

    @unittest.skipUnless(
        shutil.which("tmux"), "tmux needed for startup failure fixture"
    )
    def test_startup_restores_raw_mode(self):
        if IS_BUN:
            self.skipTest("Rust terminal guard")
        # The shell and CLI share a controlling TTY. Close stdout's reader
        # before launch to fail the first alternate-screen write.
        runner = self.root / "startup.py"
        runner.write_text("""import os, subprocess, sys, termios, json
flags = lambda: repr(termios.tcgetattr(0))
before = flags()
r,w = os.pipe()
os.close(r)
run = subprocess.run(sys.argv[2:], stdout=w, stderr=subprocess.PIPE)
os.close(w)
with open(sys.argv[1],"w") as out:
    json.dump([before == flags(),run.returncode,run.stderr.decode()],out)
""")
        result = self.root / "startup-result"
        self.terminal([sys.executable, str(runner), str(result), *COMMAND])
        self.until(result.exists)
        restored, code, error = json.loads(result.read_text())
        self.assertNotEqual(code, 0)
        self.assertIn("pipe", error.lower())
        self.assertTrue(restored)

    def terminal(self, command):
        socket = str(self.root / "tmux")
        tmux = ["tmux", "-S", socket]
        subprocess.run(
            [*tmux, "new-session", "-d", "-x", "100", "-y", "24", shlex.join(command)],
            env=self.env,
            check=True,
        )
        self.addCleanup(subprocess.run, [*tmux, "kill-server"], capture_output=True)
        return tmux

    def until(self, condition, timeout=5):
        end = time.monotonic() + timeout
        while not condition():
            if time.monotonic() >= end:
                self.fail("timed out waiting for terminal fixture")
            time.sleep(0.04)

    @unittest.skipUnless(shutil.which("tmux"), "tmux needed for quit fixture")
    def test_quit_during_collection(self):
        pidfile = self.root / "pid"
        self.gh('echo $$ > "' + str(pidfile) + '"; exec sleep 60')
        tmux = self.terminal(COMMAND)
        self.until(pidfile.exists)
        self.until(lambda: "garu   /   sync" in subprocess.check_output(
            [*tmux, "capture-pane", "-p"], text=True
        ))
        pid = int(pidfile.read_text())
        subprocess.run([*tmux, "send-keys", "q"], check=True)
        self.until(
            lambda: (
                subprocess.run([*tmux, "has-session"], capture_output=True).returncode
                != 0
            ),
            timeout=2,
        )
        with self.assertRaises(ProcessLookupError):
            os.kill(pid, 0)


if __name__ == "__main__":
    unittest.main()
