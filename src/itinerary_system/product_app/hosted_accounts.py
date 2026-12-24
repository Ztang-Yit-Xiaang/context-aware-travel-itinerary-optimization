"""Username sign-in with expiring, revocable PostgreSQL sessions."""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import secrets
import time
from collections import deque
from uuid import uuid4

from fastapi import Request
from fastapi.responses import JSONResponse
from starlette.requests import ClientDisconnect

from .persistence import run_blocking_to_completion

SESSION_SECONDS = 12 * 3600
USERNAME = re.compile(r"[a-z0-9][a-z0-9_-]{2,31}", re.ASCII)


class TravelerAccounts:
    """Bind random, revocable sessions to server-generated private workspace IDs."""

    def __init__(self, connect, origins):
        from argon2 import PasswordHasher

        self.connect = connect
        self.origins = origins
        self.hasher = PasswordHasher(memory_cost=19456, time_cost=2, parallelism=1)
        self.dummy_hash = self.hasher.hash(secrets.token_urlsafe(32))
        self.lookups = asyncio.Semaphore(4)
        self.attempts = deque()
        self.lock = asyncio.Lock()

    def _authenticate(self, action, name, password, digest):
        from argon2.exceptions import VerifyMismatchError

        with self.connect() as conn:
            if action == "register":
                row = conn.execute(
                    "INSERT INTO itinerary_private.traveler_accounts (account_id, username, password_hash) "
                    "VALUES (%s, %s, %s) ON CONFLICT (username) DO NOTHING RETURNING account_id",
                    (uuid4(), name, self.hasher.hash(password)),
                ).fetchone()
            else:
                row = conn.execute(
                    "SELECT account_id, password_hash FROM itinerary_private.traveler_accounts WHERE username = %s",
                    (name,),
                ).fetchone()
                try:
                    self.hasher.verify(row[1] if row else self.dummy_hash, password)
                except VerifyMismatchError:
                    return None
            if not row:
                return None
            # Registering an account and issuing its first session must commit together.
            conn.execute("DELETE FROM itinerary_private.traveler_sessions WHERE expires_at <= now()")
            conn.execute(
                "INSERT INTO itinerary_private.traveler_sessions (token_digest, account_id, expires_at) "
                "VALUES (%s, %s, now() + %s * interval '1 second')",
                (digest, row[0], SESSION_SECONDS),
            )
            return str(row[0])

    def _lookup(self, digest, revoke):
        with self.connect() as conn:
            if revoke:
                conn.execute("DELETE FROM itinerary_private.traveler_sessions WHERE token_digest = %s", (digest,))
                return None
            row = conn.execute(
                "SELECT account_id FROM itinerary_private.traveler_sessions WHERE token_digest = %s AND expires_at > now()",
                (digest,),
            ).fetchone()
            return str(row[0]) if row else None

    async def verified_uid(self, authorization, *, revoke=False):
        if not re.fullmatch(r"Bearer trip_[a-zA-Z0-9_-]{43}", authorization):
            return None
        digest = hashlib.sha256(authorization[7:].encode()).digest()
        async with self.lookups:
            return await run_blocking_to_completion(self._lookup, digest, revoke)

    async def handle(self, action: str, request: Request):
        if request.headers.get("origin") not in self.origins:
            return JSONResponse({"detail": "origin_not_allowed"}, 403)
        if action == "logout":
            try:
                await self.verified_uid(request.headers.get("authorization", ""), revoke=True)
            except Exception:
                return JSONResponse({"detail": "account_service_unavailable"}, 503)
            return JSONResponse({"ok": True})
        if action not in {"register", "login"} or request.headers.get("content-type") != "application/json":
            return JSONResponse({"detail": "invalid_request"}, 400)
        body = bytearray()
        try:
            async for chunk in request.stream():
                if len(body) + len(chunk) > 2048:
                    return JSONResponse({"detail": "invalid_request"}, 413)
                body.extend(chunk)
        except ClientDisconnect:
            return JSONResponse({"detail": "request_body_disconnected"}, 499)
        try:
            data = json.loads(body.decode("utf-8"))
            if not isinstance(data, dict) or set(data) != {"username", "password"}:
                raise ValueError
            name, password = data["username"], data["password"]
            if not isinstance(name, str) or not name.isascii() or not USERNAME.fullmatch(name.lower()):
                raise ValueError
            name = name.lower()
            if not isinstance(password, str) or not 15 <= len(password) <= 128 or not password.strip():
                raise ValueError
            password.encode("utf-8")
        except (ValueError, RecursionError):
            return JSONResponse({"detail": "invalid_credentials"}, 400)

        # Bound both CPU and memory without trusting client-provided forwarding headers.
        now = time.monotonic()
        while self.attempts and self.attempts[0][0] <= now - 60:
            self.attempts.popleft()
        if len(self.attempts) >= 60 or sum(n == name for _, n in self.attempts) >= 8:
            return JSONResponse({"detail": "try_later"}, 429, headers={"Retry-After": "60"})
        self.attempts.append((now, name))
        async with self.lock:
            try:
                token = "trip_" + secrets.token_urlsafe(32)
                digest = hashlib.sha256(token.encode()).digest()
                uid = await run_blocking_to_completion(self._authenticate, action, name, password, digest)
            except Exception:
                return JSONResponse({"detail": "account_service_unavailable"}, 503)
            if not uid:
                if action == "register":
                    return JSONResponse({"detail": "username_unavailable"}, 409)
                return JSONResponse({"detail": "invalid_credentials"}, 401)

            return JSONResponse({"account_id": uid, "username": name, "access_token": token})
