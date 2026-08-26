// Sends transactional email via Resend's HTTP API (https://resend.com).
// Requires RESEND_API_KEY in backend/.env. RESEND_FROM should be a
// sender on a domain you've verified in the Resend dashboard — until
// then, Resend's shared "onboarding@resend.dev" sender works with zero
// setup, but will only actually deliver to the email address on the
// Resend account itself (a sandbox restriction, not a bug here).

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const RESEND_FROM = process.env.RESEND_FROM || 'Masari <onboarding@resend.dev>';

async function sendLoginCodeEmail(to, code) {
  if (!RESEND_API_KEY) {
    console.warn(`RESEND_API_KEY not set — 2FA email not sent. Code for ${to}: ${code}`);
    return { ok: false, error: 'Email sending is not configured on the server yet.' };
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: RESEND_FROM,
        to,
        subject: `${code} is your Masari verification code`,
        text: `Your Masari verification code is ${code}. It expires in 10 minutes. If you didn't request this, you can ignore this email.`,
        html: '<p>Your Masari verification code is:</p>' +
          '<p style="font-size:28px;font-weight:700;letter-spacing:6px">' + code + '</p>' +
          '<p>It expires in 10 minutes. If you didn\'t request this, you can ignore this email.</p>'
      })
    });
    if (!res.ok) {
      console.error('Resend API error', res.status, await res.text().catch(() => ''));
      return { ok: false, error: 'Could not send the verification email.' };
    }
    return { ok: true };
  } catch (e) {
    console.error('Resend request failed', e);
    return { ok: false, error: 'Could not reach the email service.' };
  }
}

async function sendPasswordResetEmail(to, resetUrl) {
  if (!RESEND_API_KEY) {
    console.warn(`RESEND_API_KEY not set — password reset email not sent. Link for ${to}: ${resetUrl}`);
    return { ok: false, error: 'Email sending is not configured on the server yet.' };
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: RESEND_FROM,
        to,
        subject: 'Reset your Masari password',
        text: `Someone requested a password reset for your Masari account. Reset it here: ${resetUrl}\nThis link expires in 30 minutes. If you didn't request this, you can ignore this email.`,
        html: '<p>Someone requested a password reset for your Masari account.</p>' +
          '<p><a href="' + resetUrl + '">Reset your password</a></p>' +
          '<p>This link expires in 30 minutes. If you didn\'t request this, you can ignore this email.</p>'
      })
    });
    if (!res.ok) {
      console.error('Resend API error', res.status, await res.text().catch(() => ''));
      return { ok: false, error: 'Could not send the reset email.' };
    }
    return { ok: true };
  } catch (e) {
    console.error('Resend request failed', e);
    return { ok: false, error: 'Could not reach the email service.' };
  }
}

module.exports = { sendLoginCodeEmail, sendPasswordResetEmail };
