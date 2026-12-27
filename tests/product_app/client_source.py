"""Read actual browser modules for markup and source-boundary checks."""

from pathlib import Path

JS = Path(__file__).resolve().parents[2] / "src/itinerary_system/product_app/static/js"


def client_source(*names: str) -> str:
    paths = [JS / f"{name}.js" for name in names] if names else sorted(JS.glob("*.js"))
    return "\n".join(path.read_text(encoding="utf-8") for path in paths)
