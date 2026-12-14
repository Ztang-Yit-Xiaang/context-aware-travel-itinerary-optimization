"""Trip-config paths: a missing explicit path raises, and defaults do not depend on the CWD."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

from itinerary_system.config import DEFAULT_TRIP_CONFIG_PATH, load_trip_config

REPO_ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO_ROOT / "scripts"))
import run_research_pipeline  # noqa: E402


def test_missing_explicit_config_path_raises_instead_of_using_defaults(tmp_path):
    with pytest.raises(FileNotFoundError, match="trip config not found"):
        load_trip_config(tmp_path / "missing.yaml")


def test_default_config_loads_from_any_directory(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    config = load_trip_config()
    assert Path(config.source_path) == DEFAULT_TRIP_CONFIG_PATH
    assert DEFAULT_TRIP_CONFIG_PATH == REPO_ROOT / "configs" / "default_trip_config.yaml"
    assert config.to_dict() == load_trip_config(REPO_ROOT / "configs" / "default_trip_config.yaml").to_dict()


def test_research_pipeline_defaults_resolve_against_the_repository(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    args = run_research_pipeline.parse_args([])
    assert Path(args.config) == REPO_ROOT / "configs" / "default_trip_config.yaml"
    assert Path(args.output_root) == REPO_ROOT / "runs"
    assert Path(args.artifact_dir) == REPO_ROOT / "results" / "outputs"
    assert Path(args.config).is_file()
