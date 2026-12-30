"""Build two external Git consumers, discard the build tree and test their CLIs."""

import argparse
import asyncio
from dataclasses import dataclass
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time


REPO = Path(__file__).resolve().parents[3]
PUBLIC = "https://github.com/wharfie/wharfie.git"
MCP = "mcp-greetings"
SCHEDULE = "recurring"


@dataclass(frozen=True)
class Source:
    url: str
    commit: str
    tag: str = ""

    def manifest(self, name):
        pin = f'tag = "{self.tag}"' if self.tag else f'rev = "{self.commit}"'
        git = f'git = "{self.url}", {pin}'
        feature = ', features = ["mcp"]' if name == MCP else ""
        text = f"""[package]
name = "{name}"
version = "1.0.0"
edition = "2024"

[dependencies]
wharfie-app = {{ {git} }}
wharfie-resident = {{ {git}{feature} }}
"""
        if name == MCP:
            text += 'serde = { version = "1", features = ["derive"] }\nserde_json = "1"\n'
        return text

    def verify(self, metadata, mcp):
        # Frozen metadata describes the graph Cargo will actually build from
        # this consumer's lock, including the resident's own wharfie-app edge.
        pin = f"tag={self.tag}" if self.tag else f"rev={self.commit}"
        expected = f"git+{self.url}?{pin}#{self.commit}"
        for name in ("wharfie-app", "wharfie-resident"):
            packages = [p for p in metadata["packages"] if p["name"] == name]
            sources = [p["source"] for p in packages]
            if sources != [expected]:
                raise ValueError(f"{name}: expected only {expected}, got {sources}")
            if name == "wharfie-resident":
                nodes = metadata["resolve"]["nodes"]
                node = next(n for n in nodes if n["id"] == packages[0]["id"])
                if ("mcp" in node["features"]) != mcp:
                    raise ValueError(f"Unexpected resident features: {node['features']}")
            print(f"{name}: {expected}", flush=True)


def clone_head(repo, dest, env):
    def git(*args, cwd=repo):
        return subprocess.check_output(["git", *args], cwd=cwd, env=env, text=True).strip()

    if git("rev-parse", "--is-shallow-repository") != "false":
        raise ValueError("Use a full checkout: Cargo must be able to fetch the commit.")
    head = git("rev-parse", "HEAD")
    git(
        "-c", "advice.detachedHead=false", "clone", "--quiet", "--no-local",
        "--single-branch", "--no-tags", repo, dest,
    )
    git("remote", "remove", "origin", cwd=dest)
    if git("remote", cwd=dest) or git("rev-parse", "HEAD", cwd=dest) != head:
        raise ValueError("Expected an independent clone of the checked-out commit")
    return Source(dest.as_uri(), head)


def build(root, install, public):
    # Do not inherit Cargo overrides or Git URL rewrites. Only vendoring uses
    # the caller's registry cache. Neither consumer inherits a lock or checkout.
    keep = ("PATH", "HOME", "TMPDIR", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN", "SDKROOT")
    env = {k: os.environ[k] for k in keep if k in os.environ}
    env.update(
        GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull,
        GIT_ALLOW_PROTOCOL="https" if public else "file",
        GIT_TERMINAL_PROMPT="0", CARGO_NET_GIT_FETCH_WITH_CLI="true",
    )
    home = root / "cargo"
    home.mkdir()
    if public:
        source, examples = public, REPO
    else:
        examples = root / "source"
        source = clone_head(REPO, examples, env)
        # --offline also forbids an initial file:// Git fetch. Replace only
        # crates.io, with the exact locked SDK graph, before resolving Git.
        vendor = root / "vendor"
        subprocess.run(
            ["cargo", "vendor", "--locked", "--offline", "--quiet", vendor],
            cwd=examples / "sdk/rust", check=True,
            env={**env, "CARGO_HOME": os.environ.get("CARGO_HOME", str(Path.home() / ".cargo"))},
        )
        (home / "config.toml").write_text(
            '[source.crates-io]\nreplace-with = "sdk-cache"\n'
            f'[source.sdk-cache]\ndirectory = {json.dumps(str(vendor))}\n'
        )

    target = root / "target"
    env.update(CARGO_HOME=str(home), CARGO_TARGET_DIR=str(target))
    for name in (MCP, SCHEDULE):
        print(f"Building external {name}", flush=True)
        project = root / name
        src = project / "src"
        src.mkdir(parents=True)
        if name == MCP:
            example = examples / "sdk/rust/resident/examples/mcp-greetings.rs"
            shutil.copyfile(example, src / "main.rs")
        else:
            fixture = examples / "experiments/rust-runtime/apps/src/bin/recurring"
            for file in ("main.rs", "wharfie.app.json"):
                shutil.copyfile(fixture / file, src / file)
        (project / "Cargo.toml").write_text(source.manifest(name))
        # Fetch creates a new Cargo.lock; never compile an unverified pin.
        subprocess.run(["cargo", "fetch"], cwd=project, env=env, check=True)
        metadata = subprocess.check_output(
            ["cargo", "metadata", "--frozen", "--format-version=1"], cwd=project, env=env,
        )
        source.verify(json.loads(metadata), name == MCP)
        subprocess.run(
            ["cargo", "build", "--frozen", "--release"], cwd=project, env=env, check=True,
        )
        shutil.copy2(target / "release" / name, install / name)


class App:
    def __init__(self, install, name):
        self.command = [install / name, "wharfie"]
        self.data = install / f"{name}-data"
        self.cwd = install
        self.env = {"HOME": str(install), "PATH": "", "WHARFIE_DATA_ROOT": str(self.data)}

    def run(self, *args, codes=(0,)):
        result = subprocess.run(
            [*self.command, *args], cwd=self.cwd, env=self.env,
            capture_output=True, text=True, timeout=30,
        )
        assert result.returncode in codes, result
        return result


async def calls(app, enabled):
    env = dict(app.env)
    if enabled:
        env["WHARFIE_USAGE"] = "1"
    server = await asyncio.create_subprocess_exec(
        *app.command, "mcp", env=env, cwd=app.cwd,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
    )

    async def call(number, tool, arguments):
        params = {
            "name": tool, "arguments": arguments,
            "_meta": {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
                "com.example/locale": "metadata-canary",
            },
        }
        request = {"jsonrpc": "2.0", "method": "tools/call", "id": number, "params": params}
        server.stdin.write((json.dumps(request) + "\n").encode())
        reply = json.loads(await asyncio.wait_for(server.stdout.readline(), 30))
        assert reply["id"] == number and "result" in reply, reply
        return reply["result"]

    try:
        success = await call(1, "hello", {"name": "name-canary"})
        assert success["structuredContent"] == {"message": "Hello, name-canary!"}, success
        failure = await call(2, "find_greeting", {"language": "error-canary"})
        assert failure["isError"] and "error-canary" in failure["content"][0]["text"], failure
        # EOF cancels outstanding calls. Close only after both replies, then
        # let the server drain its recorder before inspecting the store.
        server.stdin.close()
        code = await asyncio.wait_for(server.wait(), 30)
        assert code == 0, code
    finally:
        if server.returncode is None:
            server.kill()
            await server.wait()


def usage(app):
    def report():
        return json.loads(app.run("usage", "--since", "7d", "--json").stdout)

    asyncio.run(calls(app, False))
    assert report()["total"] == 0 and not (app.data / "usage").exists()
    asyncio.run(calls(app, True))
    data = report()
    assert data["total"] == 2 and data["dropped"] == 0, data
    assert sorted((r["tool"], r["handler"], r["outcome"], r["count"]) for r in data["rows"]) == [
        ("find_greeting", "in_process", "tool_error", 1),
        ("hello", "supervised", "success", 1),
    ], data
    for row in data["rows"]:
        for metric in ("service_ms", "queue_ms"):
            assert sum(row[metric]["buckets"]) == 1 and row[metric]["p95"] > 0, row
        assert row["client_ms"]["p95"] is None, row
    assert "canary" not in json.dumps(data)
    assert (app.data / "usage/app-mcp-greetings.sqlite3").is_file()
    assert not (app.data / "wharfie/app-mcp-greetings.sqlite3").exists()
    for file in app.data.rglob("*"):
        if file.is_file():
            assert b"canary" not in file.read_bytes(), file
    assert json.loads(app.run("usage", "purge").stdout)["purged"] is True
    assert report()["total"] == 0
    print("Verified MCP default-off, calls, errors, latency, payload canaries and purge.", flush=True)


def schedules(app):
    app.data.mkdir(mode=0o700)
    broken = app.data / "failing.broken"
    broken.touch()
    worker = subprocess.Popen([*app.command, "worker"], env=app.env, cwd=app.cwd)

    def wait_for(failures, state):
        end = time.monotonic() + 100
        while True:
            assert worker.poll() is None, f"Worker exited {worker.returncode}"
            # While the worker binds its first schedules the store can be absent.
            result = app.run("trigger-status", codes=(0, 1) if failures == 1 else (0,))
            if result.returncode == 0:
                view = json.loads(result.stdout)
                assert "check" not in view and "secret-host" not in result.stdout, view
                health = {s["scheduleId"]: s["health"] for s in view["schedules"]}
                failing = health.get("failing", {})
                if (
                    failing.get("state") == state
                    and failing["consecutiveFailures"] == failures
                    and health["steady"]["lastSuccess"] is not None
                ):
                    return failing
            assert time.monotonic() < end, (failures, state, result)
            time.sleep(2)

    try:
        flag = "--max-consecutive-failures"
        check = ("trigger-status", flag, "3")
        print("Waiting for three failed slots and one recovery (about four minutes).", flush=True)
        for count in (1, 2, 3):
            health = wait_for(count, "failed")
            assert health["lastTerminal"]["errorCategory"] == "activity-failed", health
            assert health["lastSuccess"] is None
            result = app.run(*check, codes=(2,) if count == 3 else (0,))
            issues = json.loads(result.stdout)["check"]["issues"]
            expected = {
                "scheduleId": "failing", "code": "consecutive-failures", "consecutiveFailures": 3,
            }
            assert issues == ([expected] if count == 3 else []), result
        assert json.loads(app.run("doctor", "--require-worker").stdout)["healthy"] is True
        assert json.loads(app.run(*check, "--schedule", "steady").stdout)["check"]["healthy"] is True
        # The first of three distinct failed minutes is now over a minute old.
        age = ("trigger-status", "--schedule", "failing", "--max-success-age", "1m")
        expired = json.loads(app.run(*age, codes=(2,)).stdout)
        assert expired["check"]["issues"] == [
            {"scheduleId": "failing", "code": "no-recent-success", "lastSuccess": None},
        ], expired
        invalid = app.run("trigger-status", flag, "0", codes=(1,))
        assert "positive whole number" in invalid.stderr, invalid
        broken.unlink()
        recovered = wait_for(0, "succeeded")
        assert recovered["lastSuccess"] is not None and recovered["recent"]["failed"] == 3, recovered
        assert json.loads(app.run(*check).stdout)["check"]["issues"] == []
        assert json.loads(app.run(*age).stdout)["check"]["healthy"] is True
        app.run("worker-stop", "--epoch", "1")
        assert worker.wait(timeout=30) == 0
    finally:
        if worker.poll() is None:
            worker.kill()
            worker.wait()
    print("Verified schedule threshold, healthy worker, invalid input and recovery.")


def arguments(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--public-rev", help="fetch from GitHub; require this full commit ID")
    parser.add_argument("--tag", help="use the published Git tag; must resolve to --public-rev")
    args = parser.parse_args(argv)
    if args.tag is not None and not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", args.tag):
        parser.error("expected a tag like v0.0.21")
    if args.tag is not None or args.public_rev is not None:
        if not re.fullmatch("[0-9a-f]{40}", args.public_rev or ""):
            parser.error("expected --public-rev with a full lowercase commit ID")
        return Source(PUBLIC, args.public_rev, args.tag or "")


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run without Python optimization so checks are enabled")
    public = arguments()
    with tempfile.TemporaryDirectory() as temp:
        install = Path(temp).resolve()
        with tempfile.TemporaryDirectory() as build_dir:
            build(Path(build_dir).resolve(), install, public)
        usage(App(install, MCP))
        schedules(App(install, SCHEDULE))
