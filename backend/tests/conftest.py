import os
import sys
import tempfile
from pathlib import Path

# Set before the app is imported (shell values win over backend/.env), so tests
# never touch the real database, secret or mail server.
_db = Path(tempfile.mkdtemp(prefix="jars-test-")) / "test.db"
os.environ.update(
    DATABASE_URL=f"sqlite:///{_db.as_posix()}",
    JWT_SECRET="test-secret-" + "x" * 40,
    JARS_ENV="development",
    FRONTEND_URL="http://localhost:3000",
    ALLOWED_ORIGINS="http://localhost:3000",
    COOKIE_SAMESITE="lax",
    SMTP_HOST="",
)
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import pytest
from fastapi.testclient import TestClient
from sqlmodel import SQLModel

import mailer
from database import engine
from main import app
from rate_limit import limiter


@pytest.fixture(autouse=True)
def clean_state():
    SQLModel.metadata.drop_all(engine)
    SQLModel.metadata.create_all(engine)
    limiter.clear()


@pytest.fixture
def new_client():
    """Each call is a separate browser (its own cookie jar)."""
    return lambda: TestClient(app)


@pytest.fixture
def client(new_client):
    return new_client()


@pytest.fixture
def outbox(monkeypatch):
    sent = []
    monkeypatch.setattr(mailer, "send_password_reset", lambda to, link: sent.append((to, link)))
    return sent
