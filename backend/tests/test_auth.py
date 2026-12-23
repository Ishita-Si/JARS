import os
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from jose import jwt
from sqlmodel import Session, select

import config
from auth_utils import hash_password, utcnow
from database import engine
from models import AuthSession, PasswordResetToken, User

EMAIL = "ada@example.com"
PASSWORD = "correct horse"
COOKIE = config.REFRESH_COOKIE


def signup(client, email=EMAIL, password=PASSWORD):
    res = client.post("/api/auth/signup", json={"email": email, "password": password})
    assert res.status_code == 201, res.text
    return res.json()


def login(client, email=EMAIL, password=PASSWORD):
    return client.post("/api/auth/login", json={"email": email, "password": password})


def bearer(token):
    return {"Authorization": f"Bearer {token}"}


def set_cookie(client, value):
    client.cookies.clear()
    client.cookies.set(COOKIE, value, domain="testserver.local", path="/api/auth")


def edit_session(**values):
    with Session(engine) as s:
        row = s.exec(select(AuthSession)).one()
        for k, v in values.items():
            setattr(row, k, v)
        s.add(row)
        s.commit()


# ---- signup / login ----
def test_signup_signs_in_and_never_exposes_the_hash(client):
    body = signup(client)
    assert body["user"]["email"] == EMAIL and "hashed_password" not in body["user"]
    assert client.get("/api/auth/me", headers=bearer(body["access_token"])).json()["email"] == EMAIL


def test_cookie_flags(client):
    res = client.post("/api/auth/signup", json={"email": EMAIL, "password": PASSWORD})
    cookie = res.headers["set-cookie"].lower()
    assert "httponly" in cookie and "samesite=lax" in cookie and "path=/api/auth" in cookie
    assert res.headers["cache-control"] == "no-store"
    secret = client.cookies[COOKIE].split(".")[1]
    with Session(engine) as s:
        assert secret != s.exec(select(AuthSession)).one().token_hash


def test_email_is_case_insensitive(client):
    signup(client, "Ada@Example.com")
    assert login(client, "ADA@example.COM").status_code == 200
    assert client.post("/api/auth/signup", json={"email": EMAIL, "password": PASSWORD}).status_code == 409


def test_legacy_mixed_case_row_can_log_in(client):
    with Session(engine) as s:
        s.add(User(email="Old@example.com", hashed_password=hash_password("short")))
        s.commit()
    assert login(client, "old@example.com", "short").status_code == 200


@pytest.mark.parametrize(
    "email,password,expected",
    [
        ("nope", PASSWORD, "email"),
        (EMAIL, "short", "at least 8"),
        (EMAIL, "x" * 73, "too long"),
        (EMAIL, "é" * 40, "too long"),
        (EMAIL, "Password123", "too common"),
        (EMAIL, " " * 10, "only spaces"),
        (EMAIL, "abc\x00defgh", "unsupported"),
        (EMAIL, EMAIL.upper(), "same as your email"),
    ],
)
def test_signup_validation(client, email, password, expected):
    res = client.post("/api/auth/signup", json={"email": email, "password": password})
    assert res.status_code == 422
    assert expected in res.json()["detail"][0]["msg"]


def test_login_failures_look_identical(client):
    signup(client)
    wrong, unknown, nul = login(client, password="wrong"), login(client, "who@example.com"), login(client, password="a\x00b")
    assert wrong.status_code == unknown.status_code == nul.status_code == 401
    assert wrong.json() == unknown.json() == nul.json()


def test_login_is_rate_limited_per_account(client):
    signup(client)
    signup(client, "bob@example.com")
    for _ in range(8):
        assert login(client, password="wrong").status_code == 401
    blocked = login(client)
    assert blocked.status_code == 429 and int(blocked.headers["retry-after"]) > 0
    assert login(client, "bob@example.com").status_code == 200


# ---- access control ----
@pytest.mark.parametrize(
    "method,path",
    [
        ("GET", "/api/auth/me"),
        ("GET", "/api/sessions"),
        ("POST", "/api/sessions"),
        ("GET", "/api/sessions/1"),
        ("DELETE", "/api/sessions/1"),
        ("POST", "/api/insights"),
    ],
)
def test_protected_endpoints_reject_anonymous_and_bad_tokens(client, method, path):
    body = {"title": "t", "code": "c", "question": "q"}
    for headers in ({}, bearer("garbage"), {"Authorization": "Basic abc"}):
        assert client.request(method, path, headers=headers, json=body).status_code == 401


def test_forged_and_expired_tokens_are_rejected(client):
    good = signup(client)["access_token"]
    claims = jwt.get_unverified_claims(good)
    old = {**claims, "exp": datetime.now(timezone.utc) - timedelta(seconds=5)}
    no_sid = {k: v for k, v in claims.items() if k != "sid"}
    for token in (
        jwt.encode(claims, "dev-secret-change-me", algorithm="HS256"),
        jwt.encode(old, config.JWT_SECRET, algorithm="HS256"),
        jwt.encode(no_sid, config.JWT_SECRET, algorithm="HS256"),
        jwt.encode({**claims, "sub": "999"}, config.JWT_SECRET, algorithm="HS256"),
        jwt.encode(claims, config.JWT_SECRET, algorithm="HS512"),
    ):
        assert client.get("/api/auth/me", headers=bearer(token)).status_code == 401
    assert client.get("/api/auth/me", headers=bearer(good)).status_code == 200


def test_users_cannot_reach_each_others_sessions(new_client):
    a, b = new_client(), new_client()
    ta, tb = signup(a)["access_token"], signup(b, "bob@example.com")["access_token"]
    sid = a.post("/api/sessions", headers=bearer(ta), json={"title": "t", "code": "c"}).json()["id"]
    assert b.get(f"/api/sessions/{sid}", headers=bearer(tb)).status_code == 404
    assert b.delete(f"/api/sessions/{sid}", headers=bearer(tb)).status_code == 404
    assert b.get("/api/sessions", headers=bearer(tb)).json() == []
    assert a.get(f"/api/sessions/{sid}", headers=bearer(ta)).status_code == 200


def test_foreign_origins_are_refused(client):
    for path in ("signup", "login", "refresh", "logout", "forgot-password", "reset-password"):
        assert client.post(f"/api/auth/{path}", headers={"Origin": "https://evil.example"}, json={}).status_code == 403
    ok = client.post(
        "/api/auth/signup", headers={"Origin": "http://localhost:3000"}, json={"email": EMAIL, "password": PASSWORD}
    )
    assert ok.status_code == 201
    assert ok.headers["access-control-allow-credentials"] == "true"


# ---- refresh / logout ----
def test_refresh_rotates_the_cookie(client):
    signup(client)
    before = client.cookies[COOKIE]
    res = client.post("/api/auth/refresh")
    assert res.status_code == 200 and client.cookies[COOKIE] != before
    assert client.get("/api/auth/me", headers=bearer(res.json()["access_token"])).status_code == 200
    assert client.post("/api/auth/refresh").status_code == 200


def test_just_replaced_token_is_tolerated_then_treated_as_theft(client):
    signup(client)
    old = client.cookies[COOKIE]
    client.post("/api/auth/refresh")
    current = client.cookies[COOKIE]

    set_cookie(client, old)  # second tab, racing
    res = client.post("/api/auth/refresh")
    assert res.status_code == 200 and "set-cookie" not in res.headers

    edit_session(rotated_at=utcnow() - timedelta(minutes=5))
    set_cookie(client, old)
    assert client.post("/api/auth/refresh").status_code == 401
    set_cookie(client, current)
    assert client.post("/api/auth/refresh").status_code == 401


def test_refresh_without_or_with_bad_cookie(client):
    assert client.post("/api/auth/refresh").status_code == 401
    for value in ("junk", "a.b", ".", "x."):
        set_cookie(client, value)
        assert client.post("/api/auth/refresh").status_code == 401


def test_session_expiry_and_absolute_cap(client):
    token = signup(client)["access_token"]
    edit_session(created_at=utcnow() - timedelta(days=29))
    client.post("/api/auth/refresh")
    with Session(engine) as s:
        assert s.exec(select(AuthSession)).one().expires_at < utcnow() + timedelta(days=1, minutes=1)
    edit_session(expires_at=utcnow() - timedelta(seconds=1))
    assert client.post("/api/auth/refresh").status_code == 401
    assert client.get("/api/auth/me", headers=bearer(token)).status_code == 401


def test_logout_revokes_immediately_and_only_this_browser(new_client):
    a, b = new_client(), new_client()
    ta = signup(a)["access_token"]
    tb = login(b).json()["access_token"]
    stolen = a.cookies[COOKIE]
    assert a.post("/api/auth/logout").status_code == 204
    assert COOKIE not in a.cookies
    assert a.get("/api/auth/me", headers=bearer(ta)).status_code == 401
    set_cookie(a, stolen)
    assert a.post("/api/auth/refresh").status_code == 401
    assert b.get("/api/auth/me", headers=bearer(tb)).status_code == 200
    assert new_client().post("/api/auth/logout").status_code == 204


# ---- password reset ----
def request_reset(client, outbox, email=EMAIL):
    res = client.post("/api/auth/forgot-password", json={"email": email})
    assert res.status_code == 202
    return res.json(), (outbox[-1][1].split("#token=")[1] if outbox else None)


def test_reset_flow(new_client, outbox):
    client, other = new_client(), new_client()
    signup(client)
    other_token = login(other).json()["access_token"]
    _, token = request_reset(client, outbox)
    with Session(engine) as s:
        assert s.exec(select(PasswordResetToken)).one().token_hash != token

    weak = client.post("/api/auth/reset-password", json={"token": token, "password": "short"})
    assert weak.status_code == 422  # and the link still works afterwards
    done = client.post("/api/auth/reset-password", json={"token": token, "password": "brand new pass"})
    assert done.status_code == 200, done.text

    assert login(client).status_code == 401
    assert login(client, password="brand new pass").status_code == 200
    assert other.get("/api/auth/me", headers=bearer(other_token)).status_code == 401
    assert other.post("/api/auth/refresh").status_code == 401
    again = client.post("/api/auth/reset-password", json={"token": token, "password": "another pass"})
    assert again.status_code == 400


def test_forgot_password_does_not_reveal_accounts(client, outbox):
    signup(client)
    known, _ = request_reset(client, outbox)
    unknown, _ = request_reset(client, outbox, "nobody@example.com")
    assert known == unknown and [to for to, _ in outbox] == [EMAIL]


def test_only_newest_unexpired_link_works(client, outbox):
    signup(client)
    _, first = request_reset(client, outbox)
    _, second = request_reset(client, outbox)
    body = {"password": "brand new pass"}
    assert client.post("/api/auth/reset-password", json={**body, "token": first}).status_code == 400
    with Session(engine) as s:
        row = s.exec(select(PasswordResetToken)).one()
        row.expires_at = utcnow() - timedelta(seconds=1)
        s.add(row)
        s.commit()
    assert client.post("/api/auth/reset-password", json={**body, "token": second}).status_code == 400


def test_reset_emails_are_limited_silently(client, outbox):
    signup(client)
    for _ in range(5):
        request_reset(client, outbox)
    assert len(outbox) == 3


# ---- configuration ----
@pytest.mark.parametrize("secret", ["", "dev-secret-change-me", "change-me-to-a-random-secret", "short"])
def test_production_refuses_weak_jwt_secret(secret):
    env = {**os.environ, "JARS_ENV": "production", "JWT_SECRET": secret}
    cwd = Path(__file__).resolve().parent.parent
    run = subprocess.run([sys.executable, "-c", "import config"], cwd=cwd, env=env, capture_output=True, text=True)
    assert run.returncode != 0 and "JWT_SECRET must be set" in run.stderr
