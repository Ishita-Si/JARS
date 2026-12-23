"""Environment-driven settings. Import this before anything that reads env vars:
importing it loads backend/.env (variables already set in the shell win)."""
import logging
import os
import secrets
from pathlib import Path

from dotenv import load_dotenv

load_dotenv(Path(__file__).resolve().parent / ".env")

logger = logging.getLogger("uvicorn.error")

IS_PRODUCTION = os.getenv("JARS_ENV", "development").strip().lower() == "production"

# Values that have been published in this repo, so anyone could sign tokens with them.
_PUBLIC_SECRETS = {"", "dev-secret-change-me", "change-me-to-a-random-secret"}


def _load_jwt_secret() -> str:
    secret = os.getenv("JWT_SECRET", "").strip()
    if secret not in _PUBLIC_SECRETS and len(secret) >= 32:
        return secret
    if IS_PRODUCTION:
        raise RuntimeError(
            "JWT_SECRET must be set to a private random value of at least 32 characters. "
            "Generate one with: openssl rand -hex 32"
        )
    # Sign-ins survive a restart anyway: refresh tokens live in the database and
    # do not depend on this key.
    logger.warning("JWT_SECRET is missing, too short or a published placeholder; using a random one for this run.")
    return secrets.token_hex(32)


JWT_SECRET = _load_jwt_secret()

FRONTEND_URL = os.getenv("FRONTEND_URL", "http://localhost:3000").strip().rstrip("/")
ALLOWED_ORIGINS = [
    o.strip().rstrip("/") for o in os.getenv("ALLOWED_ORIGINS", FRONTEND_URL).split(",") if o.strip()
]

ACCESS_TOKEN_MINUTES = 15
REFRESH_TOKEN_DAYS = 7  # sliding: extended each time the session is refreshed
SESSION_MAX_DAYS = 30  # absolute: sign in again after this, however active
RESET_TOKEN_MINUTES = 30

REFRESH_COOKIE = "jars_refresh"
REFRESH_COOKIE_PATH = "/api/auth"
# "lax" works when frontend and API share a site (localhost:3000 + localhost:8000,
# app.example.com + api.example.com). Use "none" only for unrelated domains.
COOKIE_SAMESITE = os.getenv("COOKIE_SAMESITE", "lax").strip().lower()
if COOKIE_SAMESITE not in ("lax", "strict", "none"):
    raise RuntimeError("COOKIE_SAMESITE must be lax, strict or none")
COOKIE_SECURE = IS_PRODUCTION or COOKIE_SAMESITE == "none"

SMTP_HOST = os.getenv("SMTP_HOST", "").strip()
SMTP_PORT = int(os.getenv("SMTP_PORT") or 587)
SMTP_USER = os.getenv("SMTP_USER", "").strip()
SMTP_PASSWORD = os.getenv("SMTP_PASSWORD", "")
MAIL_FROM = os.getenv("MAIL_FROM", "").strip() or SMTP_USER or "no-reply@localhost"
