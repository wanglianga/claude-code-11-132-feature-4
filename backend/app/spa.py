"""Serve the built SPA (single service entry) alongside the API."""
from pathlib import Path

from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

DIST = Path(__file__).resolve().parents[2] / "frontend" / "dist"


def mount_spa(app):
    if not (DIST / "index.html").exists():
        return False
    app.mount("/assets", StaticFiles(directory=DIST / "assets"), name="assets")

    @app.get("/")
    def index():
        return FileResponse(DIST / "index.html")

    @app.get("/{full_path:path}")
    def spa(full_path: str):
        target = DIST / full_path
        if target.is_file():
            return FileResponse(target)
        return FileResponse(DIST / "index.html")

    return True
