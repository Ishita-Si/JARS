import hmac
from datetime import timedelta
from typing import Optional
from uuid import uuid4

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import func, update
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, select

import config
import mailer
from auth_utils import (
    create_access_token,
    decode_access_token,
    hash_password,
    hash_token,
    new_secret,
    utcnow,
    verify_password,
)
from database import engine, get_session
from models import AuthSession, PasswordResetToken, User
from rate_limit import limiter
from schemas import AuthResponse, ForgotPassword, Message, ResetPassword, UserCreate, UserLogin, UserRead

MINUTE = 60
HOUR = 60 * MINUTE
# Tabs share one refresh cookie. If two refresh at once, the slower one sends the
# token the faster one just replaced; that is not theft within this window.
ROTATION_GRACE = timedelta(seconds=60)

bearer_scheme = HTTPBearer(auto_error=False)


def check_origin(request: Request) -> None:
    """CSRF guard: these endpoints set or use a cookie, so browsers may only call
    them from our own frontend. Non-browser clients send no Origin."""
    origin = request.headers.get("origin")
    if request.method == "POST" and origin and origin.rstrip("/") not in config.ALLOWED_ORIGINS:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Origin not allowed")


def no_store(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(dependencies=[Depends(check_origin), Depends(no_store)])


def _unauthorized(detail: str) -> HTTPException:
    return HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED, detail=detail, headers={"WWW-Authenticate": "Bearer"}
    )


def get_current_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
    session: Session = Depends(get_session),
) -> User:
    if credentials is None:
        raise _unauthorized("Not authenticated")
    payload = decode_access_token(credentials.credentials)
    if not payload:
        raise _unauthorized("Invalid or expired token")
    # Checked on every request, so logout and password reset take effect immediately.
    auth_session = session.get(AuthSession, payload["sid"])
    if not _is_live(auth_session) or auth_session.user_id != int(payload["sub"]):
        raise _unauthorized("Your session has ended. Please log in again.")
    user = session.get(User, auth_session.user_id)
    if not user:
        raise _unauthorized("Your session has ended. Please log in again.")
    return user


# ---- helpers ----
def _client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


def _find_user(session: Session, email: str) -> Optional[User]:
    # Schemas lowercase incoming emails; older rows may have been stored mixed-case.
    return session.exec(select(User).where(func.lower(User.email) == email).order_by(User.id)).first()


def _is_live(auth_session: Optional[AuthSession]) -> bool:
    return bool(auth_session and auth_session.revoked_at is None and auth_session.expires_at > utcnow())


def _set_refresh_cookie(response: Response, auth_session: AuthSession, secret: str) -> None:
    response.set_cookie(
        config.REFRESH_COOKIE,
        f"{auth_session.id}.{secret}",
        max_age=max(0, int((auth_session.expires_at - utcnow()).total_seconds())),
        path=config.REFRESH_COOKIE_PATH,
        httponly=True,
        secure=config.COOKIE_SECURE,
        samesite=config.COOKIE_SAMESITE,
    )


def _clear_refresh_cookie(response: Response) -> None:
    response.delete_cookie(
        config.REFRESH_COOKIE,
        path=config.REFRESH_COOKIE_PATH,
        httponly=True,
        secure=config.COOKIE_SECURE,
        samesite=config.COOKIE_SAMESITE,
    )


def _auth_response(user: User, auth_session: AuthSession) -> AuthResponse:
    return AuthResponse(
        access_token=create_access_token(user.id, auth_session.id),
        expires_in=config.ACCESS_TOKEN_MINUTES * 60,
        user=UserRead.model_validate(user, from_attributes=True),
    )


def _revoke_from_cookie(request: Request, session: Session) -> None:
    """Ends the session this browser's cookie belongs to, if the cookie is genuine."""
    sid, _, secret = request.cookies.get(config.REFRESH_COOKIE, "").partition(".")
    auth_session = session.get(AuthSession, sid) if sid and secret else None
    if auth_session and auth_session.revoked_at is None:
        presented = hash_token(secret)
        if presented in (auth_session.token_hash, auth_session.previous_hash):
            auth_session.revoked_at = utcnow()
            session.add(auth_session)
            session.commit()


def _start_session(user: User, request: Request, response: Response, session: Session) -> AuthResponse:
    _revoke_from_cookie(request, session)  # don't leave the replaced session alive
    now = utcnow()
    for old in session.exec(
        select(AuthSession).where(AuthSession.user_id == user.id, AuthSession.expires_at < now)
    ).all():
        session.delete(old)
    secret = new_secret()
    auth_session = AuthSession(
        id=uuid4().hex,
        user_id=user.id,
        token_hash=hash_token(secret),
        created_at=now,
        rotated_at=now,
        expires_at=now + timedelta(days=config.REFRESH_TOKEN_DAYS),
    )
    session.add(auth_session)
    session.commit()
    _set_refresh_cookie(response, auth_session, secret)
    return _auth_response(user, auth_session)


# ---- endpoints ----
@router.post("/signup", response_model=AuthResponse, status_code=status.HTTP_201_CREATED)
def signup(payload: UserCreate, request: Request, response: Response, session: Session = Depends(get_session)):
    limiter.check(f"signup:{_client_ip(request)}", 20, HOUR)
    taken = HTTPException(
        status_code=status.HTTP_409_CONFLICT, detail="An account with this email already exists. Try logging in."
    )
    if _find_user(session, payload.email):
        raise taken
    user = User(email=payload.email, hashed_password=hash_password(payload.password), created_at=utcnow())
    session.add(user)
    try:
        session.commit()
    except IntegrityError:  # another request registered the same email in between
        session.rollback()
        raise taken
    session.refresh(user)
    return _start_session(user, request, response, session)


@router.post("/login", response_model=AuthResponse)
def login(payload: UserLogin, request: Request, response: Response, session: Session = Depends(get_session)):
    ip = _client_ip(request)
    account_key = f"login:{ip}:{payload.email}"
    limiter.check(f"login:{ip}", 60, 15 * MINUTE)
    limiter.check(account_key, 8, 15 * MINUTE)
    user = _find_user(session, payload.email)
    if not verify_password(payload.password, user.hashed_password if user else None):
        raise _unauthorized("Incorrect email or password")
    limiter.reset(account_key)
    return _start_session(user, request, response, session)


@router.post("/refresh", response_model=AuthResponse)
def refresh(request: Request, response: Response, session: Session = Depends(get_session)):
    """Exchanges the refresh cookie for a new access token and rotates the cookie."""
    ended = _unauthorized("Your session has ended. Please log in again.")
    sid, _, secret = request.cookies.get(config.REFRESH_COOKIE, "").partition(".")
    auth_session = session.get(AuthSession, sid) if sid and secret else None
    if not _is_live(auth_session):
        raise ended
    user = session.get(User, auth_session.user_id)
    if not user:
        raise ended

    now = utcnow()
    presented = hash_token(secret)
    if hmac.compare_digest(presented, auth_session.token_hash):
        replacement = new_secret()
        expires_at = min(
            now + timedelta(days=config.REFRESH_TOKEN_DAYS),
            auth_session.created_at + timedelta(days=config.SESSION_MAX_DAYS),
        )
        # Conditional update: of two simultaneous refreshes only one rotates.
        rotated = session.execute(
            update(AuthSession)
            .where(
                AuthSession.id == sid,
                AuthSession.token_hash == presented,
                AuthSession.revoked_at.is_(None),
            )
            .values(token_hash=hash_token(replacement), previous_hash=presented, rotated_at=now, expires_at=expires_at)
            .execution_options(synchronize_session=False)
        ).rowcount
        session.commit()
        session.refresh(auth_session)
        if rotated:
            _set_refresh_cookie(response, auth_session, replacement)
            return _auth_response(user, auth_session)

    if (
        _is_live(auth_session)
        and auth_session.previous_hash
        and hmac.compare_digest(presented, auth_session.previous_hash)
        and now - auth_session.rotated_at <= ROTATION_GRACE
    ):
        return _auth_response(user, auth_session)  # the other tab already set the new cookie

    # A long-replaced token came back: someone holds a copy. End the session.
    if auth_session.revoked_at is None:
        auth_session.revoked_at = now
        session.add(auth_session)
        session.commit()
    raise ended


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(request: Request, response: Response, session: Session = Depends(get_session)):
    """Always succeeds, even with an expired or missing cookie."""
    _revoke_from_cookie(request, session)
    _clear_refresh_cookie(response)


@router.get("/me", response_model=UserRead)
def me(current_user: User = Depends(get_current_user)):
    return current_user


def _issue_reset(email: str) -> None:
    with Session(engine) as session:
        user = _find_user(session, email)
        if not user:
            return
        # Only the newest link works.
        for old in session.exec(select(PasswordResetToken).where(PasswordResetToken.user_id == user.id)).all():
            session.delete(old)
        token = new_secret()
        session.add(
            PasswordResetToken(
                token_hash=hash_token(token),
                user_id=user.id,
                expires_at=utcnow() + timedelta(minutes=config.RESET_TOKEN_MINUTES),
            )
        )
        session.commit()
        to = user.email
    # In the fragment, so the token never reaches server logs or Referer headers.
    mailer.send_password_reset(to, f"{config.FRONTEND_URL}/reset-password#token={token}")


@router.post("/forgot-password", response_model=Message, status_code=status.HTTP_202_ACCEPTED)
def forgot_password(payload: ForgotPassword, request: Request, background: BackgroundTasks):
    """Same answer whether or not the account exists; the lookup runs after the
    response is sent so timing doesn't tell either."""
    limiter.check(f"forgot:{_client_ip(request)}", 10, HOUR)
    if not limiter.allow(f"forgot-email:{payload.email}", 3, HOUR):
        background.add_task(_issue_reset, payload.email)
    return Message(message="If that email has an account, a reset link is on its way.")


@router.post("/reset-password", response_model=Message)
def reset_password(
    payload: ResetPassword, request: Request, response: Response, session: Session = Depends(get_session)
):
    limiter.check(f"reset:{_client_ip(request)}", 20, HOUR)
    invalid = HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST, detail="This reset link is invalid or has expired. Request a new one."
    )
    record = session.get(PasswordResetToken, hash_token(payload.token))
    user = session.get(User, record.user_id) if record and record.expires_at > utcnow() else None
    if not user:
        raise invalid
    if payload.password.lower() == user.email.lower():
        raise HTTPException(status_code=422, detail="Password can't be the same as your email")

    # Claim the token atomically so it can't be used twice in parallel.
    claimed = session.execute(
        PasswordResetToken.__table__.delete().where(PasswordResetToken.token_hash == record.token_hash)
    ).rowcount
    if not claimed:
        raise invalid
    user.hashed_password = hash_password(payload.password)
    session.add(user)
    session.execute(
        update(AuthSession)
        .where(AuthSession.user_id == user.id, AuthSession.revoked_at.is_(None))
        .values(revoked_at=utcnow())
        .execution_options(synchronize_session=False)
    )
    session.commit()
    _clear_refresh_cookie(response)
    return Message(message="Password updated. Log in with your new password.")
