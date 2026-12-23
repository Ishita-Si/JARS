"""Outgoing auth email. Without SMTP settings, development prints the link instead."""
import smtplib
import ssl
from email.message import EmailMessage

import config


def send_password_reset(to: str, link: str) -> None:
    if not config.SMTP_HOST:
        if config.IS_PRODUCTION:
            # Never log a live reset link in production.
            config.logger.error("Password reset requested but SMTP_HOST is not configured; no email was sent.")
        else:
            config.logger.warning("SMTP is not configured. Password reset link: %s", link)
        return

    msg = EmailMessage()
    msg["Subject"] = "Reset your JARS password"
    msg["From"] = config.MAIL_FROM
    msg["To"] = to
    msg.set_content(
        "Someone asked to reset the password for your JARS account.\n\n"
        f"Choose a new password here:\n{link}\n\n"
        f"The link works once and expires in {config.RESET_TOKEN_MINUTES} minutes. "
        "If this wasn't you, ignore this email and your password stays the same.\n"
    )
    try:
        context = ssl.create_default_context()
        if config.SMTP_PORT == 465:
            smtp = smtplib.SMTP_SSL(config.SMTP_HOST, config.SMTP_PORT, timeout=15, context=context)
        else:
            smtp = smtplib.SMTP(config.SMTP_HOST, config.SMTP_PORT, timeout=15)
        with smtp:
            if config.SMTP_PORT != 465:
                smtp.starttls(context=context)
            if config.SMTP_USER:
                smtp.login(config.SMTP_USER, config.SMTP_PASSWORD)
            smtp.send_message(msg)
    except (OSError, smtplib.SMTPException):
        config.logger.exception("Could not send the password reset email")
