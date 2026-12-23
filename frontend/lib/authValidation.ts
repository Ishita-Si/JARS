// Mirrors the rules in backend/schemas.py so people get feedback before a
// round trip. The backend stays the authority.

export const PASSWORD_HINT = "At least 8 characters";

const COMMON_PASSWORDS = new Set([
  "password", "password1", "password12", "password123", "passw0rd", "12345678", "123456789",
  "1234567890", "11111111", "00000000", "87654321", "qwertyui", "qwerty123", "qwertyuiop",
  "1q2w3e4r", "iloveyou", "abcd1234", "abc12345", "admin123", "letmein1", "welcome1", "sunshine",
  "football", "baseball", "princess", "trustno1",
]);

export function validateEmail(email: string): string | null {
  const value = email.trim();
  if (!value) return "Enter your email address";
  if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(value)) return "Enter a valid email address, like you@example.com";
  return null;
}

export function validateNewPassword(password: string, email = ""): string | null {
  if (!password) return "Choose a password";
  if ([...password].length < 8) return "Password must be at least 8 characters";
  if (new TextEncoder().encode(password).length > 72) return "Password is too long (72 bytes at most)";
  if (!password.trim()) return "Password can't be only spaces";
  if (COMMON_PASSWORDS.has(password.toLowerCase())) return "That password is too common. Choose something harder to guess";
  if (email && password.toLowerCase() === email.trim().toLowerCase()) return "Password can't be the same as your email";
  return null;
}
