// Outbound email. In production it sends over SMTP (configured via env); in the
// test suite it captures messages in an in-memory outbox; with no SMTP set up it
// falls back to logging so local dev still works without credentials.
import nodemailer from 'nodemailer';

// Tests import this to read what "would have been sent" without a real server.
export const outbox = [];

const MODE = (() => {
  if (process.env.SC_MAIL_TRANSPORT === 'memory') return 'memory';
  if (process.env.SMTP_HOST) return 'smtp';
  return 'ethereal'; // dev: a real test relay with a viewable preview link
})();

let transporter = null;
function smtpTransport() {
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT) || 587,
      // true for port 465 (implicit TLS), false for 587 (STARTTLS).
      secure: process.env.SMTP_SECURE === 'true' || Number(process.env.SMTP_PORT) === 465,
      auth: process.env.SMTP_USER
        ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
        : undefined,
    });
  }
  return transporter;
}

// Ethereal: nodemailer's built-in test service. Creates a throwaway account on
// first use and sends through a real SMTP server; mail isn't delivered to real
// inboxes but is viewable at a preview URL we print to the console.
let etherealTransport = null;
async function getEtherealTransport() {
  if (!etherealTransport) {
    const acct = await nodemailer.createTestAccount();
    etherealTransport = nodemailer.createTransport({
      host: 'smtp.ethereal.email',
      port: 587,
      secure: false,
      auth: { user: acct.user, pass: acct.pass },
    });
    console.log(`✉  Email: using Ethereal test inbox (${acct.user}). Open the preview links below to read sent mail.`);
  }
  return etherealTransport;
}

const FROM = process.env.MAIL_FROM || 'Sound-Check <no-reply@sound-check.local>';

async function send({ to, subject, text, html, meta }) {
  if (MODE === 'memory') {
    outbox.push({ to, subject, text, html, ...meta });
    return;
  }
  if (MODE === 'smtp') {
    await smtpTransport().sendMail({ from: FROM, to, subject, text, html });
    return;
  }
  // Ethereal (dev). Fall back to logging if the test relay can't be reached.
  try {
    const info = await getEtherealTransport().then((t) =>
      t.sendMail({ from: FROM, to, subject, text, html })
    );
    console.log(`✉  Sent "${subject}" to ${to} — preview: ${nodemailer.getTestMessageUrl(info)}`);
  } catch (err) {
    console.log(`✉  [dev fallback — mail unreachable: ${err.message}] to ${to}: ${subject}\n   ${text}`);
  }
}

export async function sendVerificationEmail({ to, code, username }) {
  const subject = 'Your Sound-Check verification code';
  const text =
    `Hi ${username},\n\nYour Sound-Check verification code is ${code}. ` +
    `It expires in 10 minutes.\n\nIf you didn't create an account, you can ignore this email.`;
  const html = `
    <div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:440px;margin:auto">
      <h2 style="margin:0 0 8px">Verify your email</h2>
      <p style="color:#444;margin:0 0 16px">Hi ${username}, enter this code to verify your Sound-Check account:</p>
      <div style="font-size:32px;font-weight:800;letter-spacing:8px;padding:16px 0;text-align:center;background:#f4f4f5;border-radius:10px">${code}</div>
      <p style="color:#888;font-size:13px;margin:16px 0 0">This code expires in 10 minutes. If you didn't sign up, you can ignore this email.</p>
    </div>`;
  // `meta.code` lets the in-memory (test) transport read the code back easily.
  await send({ to, subject, text, html, meta: { code } });
}

export async function sendPasswordResetEmail({ to, code, username }) {
  const subject = 'Reset your Sound-Check password';
  const text =
    `Hi ${username},\n\nUse this code to reset your Sound-Check password: ${code}. ` +
    `It expires in 15 minutes.\n\nIf you didn't request a reset, you can safely ignore this email — ` +
    `your password won't change.`;
  const html = `
    <div style="font-family:system-ui,Segoe UI,Arial,sans-serif;max-width:440px;margin:auto">
      <h2 style="margin:0 0 8px">Reset your password</h2>
      <p style="color:#444;margin:0 0 16px">Hi ${username}, enter this code to set a new Sound-Check password:</p>
      <div style="font-size:32px;font-weight:800;letter-spacing:8px;padding:16px 0;text-align:center;background:#f4f4f5;border-radius:10px">${code}</div>
      <p style="color:#888;font-size:13px;margin:16px 0 0">This code expires in 15 minutes. If you didn't request a reset, you can ignore this email — your password won't change.</p>
    </div>`;
  await send({ to, subject, text, html, meta: { code } });
}
