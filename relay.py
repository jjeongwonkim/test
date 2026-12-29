"""Collect newsletter tracking requests and expose a feed for the sender."""
from __future__ import annotations

import logging
import os
import sqlite3
from base64 import b64decode
from contextlib import contextmanager
from datetime import datetime, timezone
from hmac import compare_digest
from pathlib import Path
from typing import Annotated
from urllib.parse import urlsplit
from uuid import UUID

from fastapi import FastAPI, HTTPException, Query, Request, Response
from fastapi.responses import RedirectResponse
from pydantic import BaseModel, Field, field_validator

LOGGER = logging.getLogger(__name__)
PIXEL = b64decode("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7")
SCHEMA = """
CREATE TABLE IF NOT EXISTS targets (
    token TEXT PRIMARY KEY,
    destination TEXT
);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('open', 'click')),
    token TEXT NOT NULL REFERENCES targets(token),
    occurred_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS events_one_open_per_token ON events(token) WHERE kind = 'open';
"""


class Target(BaseModel):
    token: UUID
    destination: str | None = Field(default=None, max_length=4096)

    @field_validator("destination")
    @classmethod
    def validate_destination(cls, destination: str | None) -> str | None:
        if destination is None:
            return None
        if any(ord(char) <= 32 or ord(char) == 127 for char in destination) or "\\" in destination:
            raise ValueError("Invalid article URL")
        url = urlsplit(destination)
        if url.scheme not in {"https", "http"} or not url.hostname or url.username or url.password:
            raise ValueError("An HTTP(S) article URL is required")
        return destination


class Registrations(BaseModel):
    targets: list[Target] = Field(min_length=1, max_length=256)


def automatic_request(request: Request) -> bool:
    purpose = " ".join(request.headers.get(name, "").lower() for name in (
        "purpose", "sec-purpose", "x-purpose", "x-moz",
    ))
    agent = request.headers.get("user-agent", "").lower()
    return any(marker in agent for marker in (
        "bot", "crawler", "scanner", "safelinks", "proofpoint", "mimecast",
    )) or any(marker in purpose for marker in ("prefetch", "prerender", "preview"))


def create_app(db_path: Path | None = None, api_token: str | None = None) -> FastAPI:
    path = db_path or Path(os.environ["RELAY_DB_PATH"])
    token = api_token or os.environ["RELAY_API_TOKEN"]
    if len(token) < 32:
        raise ValueError("RELAY_API_TOKEN must contain at least 32 characters")

    @contextmanager
    def database():
        connection = sqlite3.connect(path, timeout=5)
        connection.execute("PRAGMA foreign_keys = ON")
        connection.row_factory = sqlite3.Row
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    with database() as db:
        db.execute("PRAGMA journal_mode = WAL")
        db.executescript(SCHEMA)

    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)

    def authorize(request: Request) -> None:
        supplied = request.headers.get("authorization", "").encode("utf-8")
        expected = f"Bearer {token}".encode("utf-8")
        if not compare_digest(supplied, expected):
            raise HTTPException(status_code=401, detail="Unauthorized")

    @app.get("/health")
    def health() -> dict[str, str]:
        with database() as db:
            db.execute("SELECT 1 FROM targets LIMIT 1").fetchone()
        return {"status": "ok"}

    @app.post("/v1/targets", status_code=204)
    def register(payload: Registrations, request: Request) -> Response:
        authorize(request)
        with database() as db:
            for target in payload.targets:
                key = str(target.token)
                db.execute(
                    "INSERT INTO targets (token, destination) VALUES (?, ?) ON CONFLICT(token) DO NOTHING",
                    (key, target.destination),
                )
                row = db.execute("SELECT destination FROM targets WHERE token = ?", (key,)).fetchone()
                if row["destination"] != target.destination:
                    raise HTTPException(status_code=409, detail="Token already has another target")
        return Response(status_code=204)

    @app.get("/v1/events")
    def events(
        request: Request,
        response: Response,
        after: Annotated[int, Query(ge=0, le=2**63 - 1)] = 0,
        limit: Annotated[int, Query(ge=1, le=500)] = 500,
    ) -> dict[str, list[dict]]:
        authorize(request)
        response.headers["Cache-Control"] = "no-store"
        with database() as db:
            rows = db.execute(
                "SELECT id, kind, token, occurred_at FROM events WHERE id > ? ORDER BY id LIMIT ?",
                (after, limit),
            ).fetchall()
        return {"events": [dict(row) for row in rows]}

    @app.get("/r/{click_token}")
    @app.head("/r/{click_token}")
    def redirect_article(click_token: UUID, request: Request) -> RedirectResponse:
        with database() as db:
            row = db.execute("SELECT destination FROM targets WHERE token = ?", (str(click_token),)).fetchone()
        if not row or not row["destination"]:
            raise HTTPException(status_code=404, detail="Article link not found")
        if (
            request.method == "GET"
            and "mozilla/5.0" in request.headers.get("user-agent", "").lower()
            and request.headers.get("sec-fetch-mode", "navigate") == "navigate"
            and request.headers.get("sec-fetch-dest", "document") == "document"
            and not automatic_request(request)
        ):
            try:
                with database() as db:
                    db.execute(
                        "INSERT INTO events (kind, token, occurred_at) VALUES ('click', ?, ?)",
                        (str(click_token), datetime.now(timezone.utc).isoformat()),
                    )
            except sqlite3.Error:
                LOGGER.warning("Unable to record a click")
        return RedirectResponse(row["destination"], status_code=302, headers={
            "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        })

    @app.get("/o/{open_token}.gif")
    @app.head("/o/{open_token}.gif")
    def open_pixel(open_token: UUID, request: Request) -> Response:
        if request.method == "GET" and not automatic_request(request):
            try:
                with database() as db:
                    db.execute(
                        """INSERT OR IGNORE INTO events (kind, token, occurred_at)
                           SELECT 'open', token, ? FROM targets WHERE token = ? AND destination IS NULL""",
                        (datetime.now(timezone.utc).isoformat(), str(open_token)),
                    )
            except sqlite3.Error:
                LOGGER.warning("Unable to record an open")
        return Response(PIXEL, media_type="image/gif", headers={"Cache-Control": "private, no-store"})

    return app
