"""Build outside both workspaces, then run the relocated binary without a PATH."""

import json
import os
import plistlib
from pathlib import Path
import shutil
import subprocess
import tempfile
import time


SDK = Path(__file__).resolve().parents[1]


def build(root):
    project = root / "consumer"
    (project / "src").mkdir(parents=True)
    (project / "Cargo.toml").write_text(
        f"""[package]
name = "word-count"
version = "1.0.0"
edition = "2024"

[dependencies]
serde = {{ version = "1", features = ["derive"] }}
wharfie-app = {{ path = {json.dumps(str(SDK))} }}
wharfie-resident = {{ path = {json.dumps(str(SDK / 'resident'))} }}
"""
    )
    guide = (SDK.parents[1] / "docs/guides/rust-applications.md").read_text()
    for language, filename in [("rust", "main.rs"), ("json", "app.json")]:
        example = guide.split(f"```{language}\n", 1)[1].split("```", 1)[0]
        (project / "src" / filename).write_text(example)
    subprocess.run(
        ["cargo", "build", "--offline", "--release"], cwd=project, check=True,
        env={**os.environ, "CARGO_TARGET_DIR": str(project / "target")},
    )
    binary = root / "relocated & runnable"
    (project / "target/release/word-count").rename(binary)
    shutil.rmtree(project)
    return binary


def verify(binary, root):
    env = {"WHARFIE_DATA_ROOT": str(root / "data"), "PATH": "", "HOME": str(root)}

    def run(*args):
        return subprocess.check_output(
            [binary, *args], env=env, cwd=root, timeout=30, text=True,
        )

    assert run("one", "two").strip() == "2"
    start = ("wharfie", "start", "--name", "example", "--", "one", "two")
    accepted = json.loads(run(*start))
    # Exercise the generated job's real argument vector in the relocated
    # installation without registering a login item on the test machine.
    job = plistlib.loads(run("wharfie", "service", "launch-agent").encode())
    assert job["Label"] == "io.wharfie.count-words"
    assert job["EnvironmentVariables"] == {"WHARFIE_DATA_ROOT": env["WHARFIE_DATA_ROOT"]}
    assert job["ProgramArguments"] == [
        str(binary), "wharfie", "service", "run", "--revision", accepted["revisionId"],
    ]
    worker = subprocess.Popen(job["ProgramArguments"], env=env, cwd=root)
    try:
        end = time.monotonic() + 30
        while True:
            view = json.loads(run("wharfie", "inspect", "--name", "example"))
            if view["status"] == "COMPLETED":
                break
            assert worker.poll() is None and time.monotonic() < end, view
            time.sleep(0.1)
        assert view["runId"] == accepted["runId"]
        assert view["completedActivities"] == 1
        assert json.loads(run("wharfie", "output", "--name", "example"))["output"] == 2
        assert json.loads(run(*start)) == view
    finally:
        worker.terminate()
        assert worker.wait(timeout=30) == 0
    assert json.loads(run("wharfie", "worker-status"))["status"] == "IDLE"
    print("Verified standalone Cargo consumer, CLI, mapper, service, output and replay.")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp).resolve()
        verify(build(root), root)
