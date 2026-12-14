"""Builds the package, installs it in a clean virtual environment OUTSIDE the repository, and checks it from there.

    python scripts/verify_package.py [--keep]

Needs: ``build`` and ``setuptools==80.9.0`` in the interpreter that runs this script (development tools, see README), Node on PATH (or
ACL_NODE) for the shared conformance kit, and ``mypy`` (optional but reported when missing). Nothing is published and the repository is not
written to: the source is copied to a temporary directory first. Prints one JSON document; exit status 1 if any step failed.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import zipfile
from typing import Any

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REPO = os.path.dirname(ROOT)
NODE = os.environ.get("ACL_NODE") or shutil.which("node")
steps: list[dict[str, Any]] = []


def step(name: str, ok: bool, detail: str = "") -> bool:
    steps.append({"step": name, "ok": bool(ok), "detail": detail})
    return bool(ok)


def run(command: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
    return subprocess.run(command, capture_output=True, text=True, **kwargs)


def venv_python(directory: str) -> str:
    return os.path.join(directory, "Scripts" if os.name == "nt" else "bin", "python.exe" if os.name == "nt" else "python")


def main() -> int:
    keep = "--keep" in sys.argv
    work = tempfile.mkdtemp(prefix="acl-sdk-python-")
    try:
        assert not os.path.abspath(work).lower().startswith(os.path.abspath(REPO).lower() + os.sep), "the work directory must be outside the repository"
        source = os.path.join(work, "source")
        os.makedirs(source)
        for name in ("pyproject.toml", "README.md", "LICENSE", "NOTICE"):
            shutil.copy(os.path.join(ROOT, name), source)
        shutil.copytree(os.path.join(ROOT, "src"), os.path.join(source, "src"), ignore=shutil.ignore_patterns("__pycache__", "*.egg-info"))
        dist = os.path.join(work, "dist")
        built = run([sys.executable, "-m", "build", "--sdist", "--wheel", "--no-isolation", "--outdir", dist, source])
        if not step("build wheel and sdist (setuptools, no isolation, in a temporary copy)", built.returncode == 0, built.stderr[-400:] if built.returncode else "ok"):
            return 1
        wheel = next(f for f in os.listdir(dist) if f.endswith(".whl"))
        sdist = next(f for f in os.listdir(dist) if f.endswith(".tar.gz"))
        step("artifacts", True, f"{wheel} ({os.path.getsize(os.path.join(dist, wheel))} bytes), {sdist}")

        with zipfile.ZipFile(os.path.join(dist, wheel)) as archive:
            names = archive.namelist()
            metadata = archive.read(next(n for n in names if n.endswith("METADATA"))).decode("utf-8")
        package_files = sorted(n for n in names if not n.endswith((".dist-info/WHEEL", "RECORD", "METADATA", "top_level.txt", "LICENSE")) and ".dist-info/" not in n)
        stray = [n for n in names if n.endswith((".ts", ".mjs", ".pyc")) or "/tests/" in n or n.startswith("tests/") or "examples" in n or "node_modules" in n]
        step("wheel holds only the package", not stray and "agentcrashlab/py.typed" in names, f"{len(package_files)} files; stray: {stray}")
        step("zero runtime dependencies", "Requires-Dist" not in metadata, "no Requires-Dist in METADATA")
        step("requires Python 3.11+, not publishable", "Requires-Python: >=3.11" in metadata and "Private :: Do Not Upload" in metadata, "")

        env_dir = os.path.join(work, "venv")
        created = run([sys.executable, "-m", "venv", env_dir])
        if not step("fresh virtual environment outside the repository", created.returncode == 0, env_dir):
            return 1
        py = venv_python(env_dir)
        installed = run([py, "-m", "pip", "install", "--no-index", "--no-deps", "--disable-pip-version-check", os.path.join(dist, wheel)])
        if not step("pip install of the wheel (no index, no dependencies)", installed.returncode == 0, installed.stdout[-200:] + installed.stderr[-300:]):
            return 1
        listing = json.loads(run([py, "-m", "pip", "list", "--format", "json", "--disable-pip-version-check"]).stdout)
        step("nothing else is installed with it", sorted(p["name"].lower() for p in listing if p["name"].lower() not in ("pip", "setuptools")) == ["agentcrashlab"], json.dumps([p["name"] for p in listing]))

        cwd = os.path.join(work, "elsewhere")
        os.makedirs(cwd)
        probe = textwrap.dedent(
            """
            import importlib.metadata as md, inspect, os, sys
            import agentcrashlab as a
            location = os.path.dirname(os.path.abspath(a.__file__))
            assert "site-packages" in location, location
            assert not any("sdk" + os.sep + "python" in p for p in sys.path), sys.path
            assert md.requires("agentcrashlab") is None, md.requires("agentcrashlab")
            assert md.version("agentcrashlab") == a.__version__ == a.SDK_VERSION
            assert os.path.exists(os.path.join(location, "py.typed"))
            for forbidden in ("fetch", "sleep", "transport", "TESTING_HOOKS"):
                assert not hasattr(a, forbidden)
            sig = inspect.signature(a.AclLab.__init__)
            assert sorted(sig.parameters) == ["allow_insecure_loopback", "api_key", "base_url", "max_response_bytes", "self", "timeout_ms"], sig
            print(a.__version__, location)
            """
        )
        result = run([py, "-c", probe], cwd=cwd)
        step("imports from site-packages, version, no extra requirement, typed, constrained signature", result.returncode == 0, (result.stdout + result.stderr).strip()[-300:])

        # the SDK's own test-suite, against the INSTALLED package (not the source tree)
        env = {**os.environ, "ACL_TEST_INSTALLED": "1", "PYTHONDONTWRITEBYTECODE": "1"}
        env.pop("PYTHONPATH", None)
        tests = run([py, os.path.join(ROOT, "scripts", "run_tests.py")], cwd=cwd, env=env, timeout=900)
        tail = (tests.stderr.strip().splitlines() or [""])[-1] + " " + (tests.stderr.strip().splitlines() or ["", ""])[-3:][0]
        step("the SDK test-suite against the installed package (incl. the shared kit)", tests.returncode == 0, tail)

        # the example runs against a stand-in lab with the installed package
        example = textwrap.dedent(
            f"""
            import os, runpy, sys
            sys.path.insert(0, {os.path.join(ROOT, "tests")!r})
            from support import FakeLab
            with FakeLab() as lab:
                os.environ.update(ACL_BASE_URL=lab.base_url, ACL_RUNNER_KEY=lab.api_key, ACL_CAMPAIGN_ID=lab.campaign_id)
                try:
                    runpy.run_path({os.path.join(REPO, "examples", "python", "quickstart.py")!r}, run_name="__main__")
                except SystemExit as stop:
                    assert stop.code == 0, stop.code
                assert lab.count("tool") == 1 and lab.count("abort") == 1, (lab.count("tool"), lab.count("abort"))  # the quick start plays one call, then gives the open run up
            """
        )
        shown = run([py, "-c", example], cwd=cwd)
        step("the example runs end to end from the installed package", shown.returncode == 0, (shown.stdout + shown.stderr).strip()[-300:])

        if NODE:
            cli = os.path.join(REPO, "javascript", "kit", "cli.ts")
            kit_ok = True
            detail = []
            for mode in ("sequential", "concurrent"):
                completed = run([NODE, "--experimental-strip-types", "--no-warnings", cli, "--json", "--", py, "-m", "agentcrashlab._conformance_adapter", "--mode", mode], cwd=cwd, timeout=300)
                try:
                    verdict = json.loads(completed.stdout)
                    ok = verdict["verdict"] == "pass" and len(verdict["results"]) == 20
                    detail.append(f"{mode}: {verdict['verdict']} {len(verdict['results'])} rules")
                except ValueError:
                    ok = False
                    detail.append(f"{mode}: no result ({completed.stderr[-200:]})")
                kit_ok = kit_ok and ok
            step("shared conformance kit C-01..C-20 against the installed package, both modes", kit_ok, "; ".join(detail))
        else:
            step("shared conformance kit", False, "Node not found (set ACL_NODE)")

        consumer = os.path.join(work, "consumer.py")
        with open(consumer, "w", encoding="utf-8") as handle:
            handle.write(textwrap.dedent(
                """
                from agentcrashlab import AclLab, AnsweredResult, QuotaRetry

                lab = AclLab(base_url="https://lab.example.com", api_key="acl_" + "k" * 43, timeout_ms=5000)
                run = lab.claim("00000000-0000-4000-8000-000000000001", quota_retry=QuotaRetry(attempts=2, delay_ms=10))
                outcome = run.attempt_tool("purchase", {"idempotencyKey": "k"})
                if isinstance(outcome, AnsweredResult):
                    status: int = outcome.status
                reveal: str = run.state
                bad_option = AclLab(base_url="x", api_key="y", fetch=None)  # type: ignore[call-arg]
                bad_mode = run.call_tools([], "parallel")  # type: ignore[arg-type]
                """
            ))
        try:
            import mypy  # noqa: F401
        except ImportError:
            step("typed consumer (mypy strict)", False, "mypy is not installed in this interpreter (development tool)")
        else:
            typed = run([sys.executable, "-m", "mypy", "--strict", "--warn-unused-ignores", "--python-executable", py, consumer], cwd=cwd)
            step("typed consumer (mypy --strict) against the installed package, incl. two intended type errors", typed.returncode == 0, (typed.stdout + typed.stderr).strip()[-300:])
    finally:
        failed = [s for s in steps if not s["ok"]]
        print(json.dumps({"ok": not failed, "steps": steps}, indent=2))
        if not keep:
            shutil.rmtree(work, ignore_errors=True)
    return 0 if all(s["ok"] for s in steps) else 1


if __name__ == "__main__":
    sys.exit(main())
