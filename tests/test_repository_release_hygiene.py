"""Release hygiene: the Pages deploy is gated, CI runs the database tests, and README links resolve."""

from __future__ import annotations

import ast
import os
import re
import shutil
import subprocess
import textwrap
from functools import cache
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS = REPO_ROOT / ".github" / "workflows"


def _workflow(name: str) -> str:
    return (WORKFLOWS / name).read_text(encoding="utf-8").replace("\r\n", "\n")


@cache
def _gnu_bash() -> str:
    bash = shutil.which("bash")
    # Windows' WSL launcher can report GNU bash but lose "$@" and the native
    # environment when running a multiline command. Prefer Git for Windows.
    if os.name == "nt" and (git := shutil.which("git")):
        native = Path(git).resolve().parents[1] / "bin" / "bash.exe"
        if native.is_file():
            bash = str(native)
    if bash is None:
        pytest.skip("bash is not available")
    version = subprocess.run([bash, "--version"], capture_output=True, check=False).stdout
    if not version.startswith(b"GNU bash"):
        pytest.skip("bash on PATH is not GNU bash")
    return bash


def test_product_build_id_matches_across_git_line_endings(tmp_path: Path) -> None:
    from itinerary_system.product_app.runtime import _build_candidates, product_build_id

    if not (REPO_ROOT / ".git").exists():
        pytest.skip("Testing Git checkout filters requires a working copy")
    paths = [path.relative_to(REPO_ROOT).as_posix() for path in _build_candidates(REPO_ROOT)]
    tour = "docs/portfolio-previews/california-coast.html"
    paths.append(tour)
    builds = []
    for autocrlf in ("false", "true"):
        checkout = tmp_path / autocrlf
        subprocess.run(
            [
                "git",
                "-c",
                f"core.autocrlf={autocrlf}",
                "checkout-index",
                f"--prefix={checkout.as_posix()}/",
                "-z",
                "--stdin",
            ],
            cwd=REPO_ROOT,
            input=("\0".join(paths) + "\0").encode(),
            check=True,
        )
        assert b"\r\n" not in (checkout / tour).read_bytes()
        builds.append(product_build_id(checkout))
    assert builds[0] == builds[1]


def test_pages_deploy_runs_only_from_main_before_any_other_step() -> None:
    workflow = _workflow("deploy-dashboard-pages.yml")
    steps = workflow.index("    steps:\n")
    first_step = workflow.index("      - name:", steps)
    assert workflow[first_step:].startswith("      - name: Require the main branch\n")
    check = workflow[first_step : workflow.index("      - name:", first_step + 1)]
    assert '[ "$GITHUB_REF" != "refs/heads/main" ]' in check and "exit 1" in check
    assert first_step < workflow.index("gh run list") < workflow.index("export_product_pages.py")


@pytest.mark.parametrize(
    ("value", "expected_trial", "expected_exit"),
    [(None, False, 0), ("", False, 0), ("false", False, 0), ("true", True, 0), ("yes", False, 1)],
)
@pytest.mark.parametrize("accounts", [None, "", "false", "true", "yes"])
def test_pages_deploy_passes_independent_trial_and_account_flags(
    value, expected_trial, expected_exit, accounts
) -> None:
    workflow = _workflow("deploy-dashboard-pages.yml")
    step = workflow.split("      - name: Export only against the matching ready backend\n", 1)[1].split(
        "      - name:", 1
    )[0]
    settings, script = step.split("        run: |\n", 1)
    assert "PUBLIC_TRIAL: ${{ vars.PUBLIC_TRIAL }}" in settings
    assert "USERNAME_ACCOUNTS: ${{ vars.HOSTED_USERNAME_ACCOUNTS }}" in settings
    script = textwrap.dedent(script)
    # Replace the exporter with a stub that prints its arguments.
    stub = "python() { printf '%s\\n' \"$@\"; }\n"
    env = {key: item for key, item in os.environ.items() if key not in {"PUBLIC_TRIAL", "USERNAME_ACCOUNTS"}}
    env.update(API_ORIGIN="https://api.example", SUPABASE_URL="https://x.supabase.co", PUBLIC_KEY="sb_publishable_x")
    if value is not None:
        env["PUBLIC_TRIAL"] = value
    if accounts is not None:
        env["USERNAME_ACCOUNTS"] = accounts
    result = subprocess.run([_gnu_bash(), "-c", stub + script], capture_output=True, text=True, env=env, check=False)
    if accounts == "yes":
        expected_exit = 1
    assert result.returncode == expected_exit, result.stderr
    if expected_exit == 0:
        arguments = result.stdout.split()
        assert "scripts/export_product_pages.py" in arguments and "--output" in arguments
        assert ("--public-trial" in arguments) is expected_trial
        assert ("--username-accounts" in arguments) is (accounts == "true")
    else:
        assert not result.stdout


def test_quality_ci_separates_quick_reviews_from_complete_release_checks():
    import yaml

    workflow = yaml.load(_workflow("quality.yml"), Loader=yaml.BaseLoader)
    events = workflow["on"]
    assert events["push"]["branches"] == ["main"]
    assert {"pull_request", "schedule", "workflow_dispatch"} <= events.keys()
    concurrency = workflow["concurrency"]
    assert concurrency["cancel-in-progress"] == "true"
    assert all(key in concurrency["group"] for key in ("github.ref", "nightly", "full", "quick"))
    steps = workflow["jobs"]["test-and-lint"]["steps"]
    fast = next(step for step in steps if "python -m pytest" in step.get("run", ""))
    assert "pull_request" in fast["if"] and "push" in fast["if"]
    assert "test_frontend_node_suites.py" in fast["run"] and "test_map_trip_planning.py" in fast["run"]
    assert "test_e2e1_runtime_gate_coverage.py" in fast["run"]
    assert any(".[product-test]" in step.get("run", "") for step in steps[: steps.index(fast)])
    for suite in (
        "test_e2e1_preview_geography_fault_verifier.py",
        "test_chat_closure_session_wire.py",
        "test_geography_v2_api.py",
        "test_frozen_delta_tampering_blocks_loading",
        "test_evaluated_role_frontend_contract.py",
        "test_confirmed_waypoint_frontend_contract.py",
        "test_copilot_memory.py",
    ):
        assert suite in fast["run"]
    full = next(step for step in steps if "coverage run" in step.get("run", ""))
    assert "schedule" in full["if"] and "workflow_dispatch" in full["if"]
    assert full["run"] == "coverage run -m pytest --durations=30 --basetemp=tmp/p"


def test_quality_ci_runs_every_postgres_test_against_a_local_database_and_fails_on_skips() -> None:
    workflow = _workflow("quality.yml")
    job = workflow[workflow.index("  postgres-integration:\n") :]
    assert "image: postgres:16-alpine" in job and "pg_isready" in job
    dsn = re.search(r"ITINERARY_TEST_POSTGRES_DSN: (\S+)", job).group(1)
    # The integration fixtures accept only a local, disposable itinerary_state_test_* database.
    assert re.fullmatch(r"postgresql://[^@]+@127\.0\.0\.1:5432/itinerary_state_test_\w+", dsn)
    assert "psycopg" in job and "set -o pipefail" in job
    assert 'grep -q "SKIPPED"' in job and "exit 1" in job
    selection = re.search(r'-k "([^"]+)"', job).group(1).split(" or ")
    # Every test that needs the database must match the job's -k selection.
    database_tests = []
    on_request = []
    for path in sorted((REPO_ROOT / "tests").rglob("test_*.py")):
        source = path.read_text(encoding="utf-8")
        if path.resolve() == Path(__file__).resolve() or "ITINERARY_TEST_POSTGRES_DSN" not in source:
            continue
        name = path.relative_to(REPO_ROOT).as_posix()
        if name.startswith("tests/product_app/browser/"):
            # A browser journey runs on request: no job of this workflow has a browser. It
            # must skip without a database address, and it stays out of this job, where a
            # skip is a failure.
            assert name not in job and "pytest.skip(" in source, name
            on_request.append(name)
            continue
        assert name in job
        for node in ast.walk(ast.parse(source)):
            if isinstance(node, ast.FunctionDef) and node.name.startswith("test_"):
                body = ast.get_source_segment(source, node)
                uses_database = "ITINERARY_TEST_POSTGRES_DSN" in body or any(
                    argument.arg == "local_postgres" for argument in node.args.args
                )
                if uses_database:
                    database_tests.append(node.name)
                    assert any(term in node.name for term in selection), node.name
    assert len(database_tests) >= 3
    # The exemption is this one file. Another database test in the browser folder is a decision.
    assert on_request == ["tests/product_app/browser/test_hosted_process_restart.py"]


def test_pages_deploy_refuses_a_commit_without_a_passing_quality_run() -> None:
    workflow = (REPO_ROOT / ".github" / "workflows" / "deploy-dashboard-pages.yml").read_text(encoding="utf-8")
    gate = workflow.index("gh run list")
    gate_step = workflow[gate : workflow.index("- uses: actions/checkout", gate)]
    assert "for event in push workflow_dispatch" in workflow[:gate]
    assert '--branch main --event "$event"' in gate_step
    for required in ("--workflow quality.yml", '--commit "$GITHUB_SHA"', "--status success", "exit 1"):
        assert required in gate_step
    assert re.search(r"^permissions:\n(?:  .+\n)*  actions: read$", workflow.replace("\r\n", "\n"), re.M)
    # The gate runs before anything is exported or pushed.
    assert gate < workflow.index("export_product_pages.py") < workflow.index("git push")


def test_pages_write_job_keeps_the_environment_and_follows_read_only_checks() -> None:
    import yaml

    workflow = yaml.load(_workflow("deploy-dashboard-pages.yml"), Loader=yaml.BaseLoader)
    assert set(workflow["on"]) == {"workflow_dispatch"}
    assert all(scope == "read" for scope in workflow["permissions"].values())
    verify = workflow["jobs"]["verify"]
    assert "environment" not in verify and "permissions" not in verify
    assert "legacy gh-pages /" in verify["steps"][-1]["run"]
    deploy = workflow["jobs"]["deploy"]
    assert deploy["needs"] == "verify" and deploy["environment"] == "github-pages"
    assert deploy["permissions"] == {"contents": "write", "pages": "write"}
    push, build = deploy["steps"][-2:]
    assert push["run"].index("commits/main") < push["run"].index("git push")
    assert '!= "$GITHUB_SHA"' in push["run"] and "--force" not in push["run"]
    assert build["working-directory"] == "/tmp/itinerary-pages-branch"
    assert "timeout-minutes" in build


@pytest.mark.parametrize(
    ("current", "next_build", "receipt", "should_request", "success"),
    [
        ("old built", "new built", "match", True, True),
        ("new errored", "new built", "match", True, True),
        ("new built", "new built", "match", False, True),
        ("new building", "new built", "match", False, True),
        ("new queued", "new errored", "match", False, False),
        ("old built", "old built", "match", True, False),
        ("new built", "new built", "stale", False, False),
    ],
)
def test_pages_build_requires_the_exact_commit_and_live_receipt(
    tmp_path, current, next_build, receipt, should_request, success
) -> None:
    import yaml

    deploy = yaml.load(_workflow("deploy-dashboard-pages.yml"), Loader=yaml.BaseLoader)["jobs"]["deploy"]
    # Exercise the actual polling loop with no GitHub credentials, network or waiting.
    stub = r"""
        GITHUB_REPOSITORY=owner/project
        git() { [[ "$*" == "rev-parse HEAD" ]] && echo new; }
        gh() {
          case "$*" in
            "api repos/owner/project/pages/builds/latest "*)
              if [[ -f polled ]]; then echo "$NEXT_BUILD"; else touch polled; echo "$CURRENT"; fi ;;
            "api --method POST repos/owner/project/pages/builds --silent") touch requested ;;
            "api repos/owner/project/pages --jq .html_url") echo https://example.test/project/ ;;
            *) exit 2 ;;
          esac
        }
        curl() { [[ "$*" == *"https://example.test/project/release.json?commit=new" ]] && printf %s "$RECEIPT"; }
        sleep() { :; }
    """
    (tmp_path / "release.json").write_bytes(b"match")
    result = subprocess.run(
        [_gnu_bash(), "-c", textwrap.dedent(stub) + deploy["steps"][-1]["run"]],
        cwd=tmp_path,
        env=dict(os.environ, CURRENT=current, NEXT_BUILD=next_build, RECEIPT=receipt),
        capture_output=True,
        timeout=15,
    )
    assert (tmp_path / "requested").exists() == should_request
    assert result.returncode == (0 if success else 1), result.stderr


def test_readme_local_links_resolve_and_pages_links_use_the_current_repository() -> None:
    readme = (REPO_ROOT / "README.md").read_text(encoding="utf-8")
    targets = [
        match.group(1) or match.group(2)
        for match in re.finditer(r"\]\(([^)\s]+)\)|(?:src|srcset|href)=\"([^\"]+)\"", readme)
    ]
    local = [target.split("#", 1)[0] for target in targets if not target.startswith(("http", "#", "mailto:"))]
    assert local
    assert [target for target in local if not (REPO_ROOT / target).exists()] == []
    pages = [target for target in targets if "github.io" in target or "github.com/Ztang-Yit-Xiaang/" in target]
    assert pages
    tour = "https://ztang-yit-xiaang.github.io/context-aware-travel-itinerary-optimization/demo/"
    assert tour in pages and tour + "#compare" in pages
    assert tour + "#walkthrough" in pages
    tour_html = (REPO_ROOT / "docs/portfolio-previews/california-coast.html").read_text(encoding="utf-8")
    assert "location.hash==='#walkthrough'" in tour_html and "openMedia(-1)" in tour_html
    assert [target for target in pages if "context-aware-travel-itinerary-optimization" not in target] == []
