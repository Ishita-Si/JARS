import hashlib
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional

from jose import JWTError, jwt
from passlib.context import CryptContext

from config import ACCESS_TOKEN_MINUTES, JWT_SECRET

ALGORITHM = "HS256"

pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")


def utcnow() -> datetime:
    """Naive UTC, matching how the existing datetime columns are stored."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


def hash_password(password: str) -> str:
    return pwd_context.hash(password)


# Checked when the email is unknown, so both failures cost one bcrypt round and
# response time doesn't reveal which emails have accounts.
_DUMMY_HASH = hash_password(secrets.token_hex(16))


def verify_password(plain: str, hashed: Optional[str]) -> bool:
    try:
        matches = pwd_context.verify(plain, hashed or _DUMMY_HASH)
    except ValueError:  # e.g. NUL byte in the password, or a malformed hash
        return False
    return matches and hashed is not None


def create_access_token(user_id: int, session_id: str) -> str:
    now = datetime.now(timezone.utc)
    claims = {
        "sub": str(user_id),
        "sid": session_id,
        "type": "access",
        "iat": now,
        "exp": now + timedelta(minutes=ACCESS_TOKEN_MINUTES),
    }
    return jwt.encode(claims, JWT_SECRET, algorithm=ALGORITHM)


def decode_access_token(token: str) -> Optional[dict]:
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[ALGORITHM], options={"require_exp": True})
    except JWTError:
        return None
    if payload.get("type") != "access" or not payload.get("sid") or not str(payload.get("sub", "")).isdigit():
        return None
    return payload


def new_secret() -> str:
    return secrets.token_urlsafe(32)


def hash_token(token: str) -> str:
    """Refresh/reset tokens are 256-bit random, so a plain fast hash is enough at rest."""
    return hashlib.sha256(token.encode()).hexdigest()
