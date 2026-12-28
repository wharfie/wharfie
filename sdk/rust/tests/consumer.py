"""Build outside both workspaces, then run the relocated binary without a PATH."""

import argparse
import json
import os
import plistlib
from pathlib import Path
import shutil
import subprocess
import tempfile
import time


SDK = Path(__file__).resolve().parents[1]


def build(root, login_fixture):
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

    def compile_app():
        subprocess.run(
            ["cargo", "build", "--offline", "--release"], cwd=project, check=True,
            env={**os.environ, "CARGO_TARGET_DIR": str(project / "target")},
        )
        return project / "target/release/word-count"

    binary = root / "relocated & runnable"
    compile_app().rename(binary)
    if login_fixture:
        # Build the guide's optional trigger example for the disposable
        # service-manager test. Keep the portable example above unchanged.
        manifest = project / "src/app.json"
        app = json.loads(manifest.read_text())
        app.update(json.loads(guide.split("```json\n", 2)[2].split("```", 1)[0]))
        # Keep a real calendar occurrence from racing the test at 08:30.
        later = (time.gmtime().tm_mon + 5) % 12 + 1
        app["schedules"]["morning"].update(runAtLogin=True, cron=f"30 8 1 {later} *")
        manifest.write_text(json.dumps(app))
        shutil.copy2(compile_app(), login_fixture)
    shutil.rmtree(project)
    return binary


def verify(binary, root):
    env = {"WHARFIE_DATA_ROOT": str(root / "data"), "PATH": "", "HOME": str(root)}

    def run(*args):
        return subprocess.check_output(
            [binary, *args], env=env, cwd=root, timeout=30, text=True,
        )

    assert run("one", "two").strip() == "2"
    # The second --result-only is an ordinary argument for the mapper.
    foreground = ("wharfie", "run", "--name", "count")
    words = ("--", "one", "--result-only")
    assert run(*foreground, "--result-only", *words) == "2\n"
    summary = json.loads(run(*foreground, *words))
    assert summary["status"] == "COMPLETED" and summary["output"] == 2
    assert run(*foreground, "--result-only", *words) == "2\n"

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
    parser = argparse.ArgumentParser()
    parser.add_argument("--login-fixture", type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp).resolve()
        verify(build(root, args.login_fixture), root)
