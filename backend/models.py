from datetime import datetime
from typing import Optional

from sqlmodel import Field, SQLModel


class User(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    email: str = Field(index=True, unique=True)
    hashed_password: str
    created_at: datetime = Field(default_factory=datetime.utcnow)


class AuthSession(SQLModel, table=True):
    """One signed-in browser. The refresh cookie is `{id}.{secret}`; only hashes
    of the secret are stored, so a leaked database can't be used to sign in."""

    id: str = Field(primary_key=True)
    user_id: int = Field(foreign_key="user.id", index=True)
    token_hash: str
    previous_hash: Optional[str] = Field(default=None)
    created_at: datetime
    rotated_at: datetime
    expires_at: datetime
    revoked_at: Optional[datetime] = Field(default=None)


class PasswordResetToken(SQLModel, table=True):
    """A pending reset link. Deleted when used or replaced."""

    token_hash: str = Field(primary_key=True)
    user_id: int = Field(foreign_key="user.id", index=True)
    expires_at: datetime


class ExecutionSession(SQLModel, table=True):
    """A saved visualization: the source code plus metadata, so a user can
    reopen and replay it later. The trace itself is regenerated client-side
    by re-running the interpreter on `code` — only the code + settings need
    to be persisted."""

    id: Optional[int] = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id", index=True)
    title: str
    code: str
    language: str = Field(default="javascript")
    detected_patterns: str = Field(default="")  # comma-separated, denormalized for quick listing
    created_at: datetime = Field(default_factory=datetime.utcnow)
