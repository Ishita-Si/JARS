from datetime import datetime
from typing import Annotated, List, Optional

from pydantic import AfterValidator, BaseModel, EmailStr, Field, model_validator


# ---- auth ----
# Keep these rules in step with frontend/lib/authValidation.ts.
COMMON_PASSWORDS = {
    "password", "password1", "password12", "password123", "passw0rd", "12345678", "123456789",
    "1234567890", "11111111", "00000000", "87654321", "qwertyui", "qwerty123", "qwertyuiop",
    "1q2w3e4r", "iloveyou", "abcd1234", "abc12345", "admin123", "letmein1", "welcome1", "sunshine",
    "football", "baseball", "princess", "trustno1",
}


def _check_new_password(value: str) -> str:
    if len(value) < 8:
        raise ValueError("Password must be at least 8 characters")
    if len(value.encode("utf-8", "surrogatepass")) > 72:
        # bcrypt silently ignores everything past 72 bytes
        raise ValueError("Password is too long (72 bytes at most)")
    if "\x00" in value or any(0xD800 <= ord(c) <= 0xDFFF for c in value):
        raise ValueError("Password contains an unsupported character")
    if not value.strip():
        raise ValueError("Password can't be only spaces")
    if value.lower() in COMMON_PASSWORDS:
        raise ValueError("That password is too common. Choose something harder to guess")
    return value


Email = Annotated[EmailStr, AfterValidator(str.lower)]
NewPassword = Annotated[str, AfterValidator(_check_new_password)]


class UserCreate(BaseModel):
    email: Email
    password: NewPassword

    @model_validator(mode="after")
    def password_is_not_email(self):
        if self.password.lower() == self.email:
            raise ValueError("Password can't be the same as your email")
        return self


class UserLogin(BaseModel):
    email: Email
    # No strength rules here: they would lock out accounts older than the rules.
    password: str = Field(min_length=1, max_length=1024)


class ForgotPassword(BaseModel):
    email: Email


class ResetPassword(BaseModel):
    token: str = Field(min_length=1, max_length=200)
    password: NewPassword


class Message(BaseModel):
    message: str


class UserRead(BaseModel):
    id: int
    email: EmailStr
    created_at: datetime


class AuthResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int  # seconds
    user: UserRead


# ---- sessions ----
class SessionCreate(BaseModel):
    title: str
    code: str
    language: str = "javascript"
    detected_patterns: List[str] = []


class SessionRead(BaseModel):
    id: int
    title: str
    code: str
    language: str
    detected_patterns: str
    created_at: datetime


# ---- insights ----
class InsightRequest(BaseModel):
    code: str
    question: str
    # Optional context from the current trace step, so the model can
    # answer questions like "why did this variable change" precisely.
    current_line: Optional[int] = None
    scope_snapshot: Optional[dict] = None


class InsightResponse(BaseModel):
    answer: str
