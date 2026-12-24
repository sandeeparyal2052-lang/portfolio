import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

app.set('trust proxy', 1);
app.use(express.json({ limit: '16kb' }));

const isProduction = process.env.NODE_ENV === 'production';
const staticDir = isProduction && fs.existsSync(path.join(__dirname, 'dist', 'index.html'))
  ? path.join(__dirname, 'dist')
  : __dirname;

const CONTACT_TO_EMAIL = (process.env.CONTACT_TO_EMAIL || 'er.sandeeparyal@gmail.com').trim();
const EMAIL_REGEX = /^[^\s@<>()[\]\\,;:"']+@[^\s@<>()[\]\\,;:"']+\.[^\s@<>()[\]\\,;:"']{2,}$/;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_MAX = 5;
const submissionTimestampsByIp = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const recent = (submissionTimestampsByIp.get(ip) || []).filter((ts) => ts > windowStart);
  if (recent.length >= RATE_LIMIT_MAX) {
    submissionTimestampsByIp.set(ip, recent);
    return true;
  }
  recent.push(now);
  submissionTimestampsByIp.set(ip, recent);

  if (submissionTimestampsByIp.size > 1000) {
    for (const [key, timestamps] of submissionTimestampsByIp.entries()) {
      if (!timestamps.some((ts) => ts > windowStart)) {
        submissionTimestampsByIp.delete(key);
      }
    }
  }
  return false;
}

function cleanSingleLine(value) {
  return String(value).replace(/[\r\n]+/g, ' ').trim();
}

function validateContactPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Invalid request body.' };
  }

  // Honeypot trap for automated spam bots
  if (typeof body.website === 'string' && body.website.trim().length > 0) {
    return { spam: true };
  }

  const rawName = typeof body.name === 'string' ? body.name : '';
  const rawEmail = typeof body.email === 'string' ? body.email : '';
  const rawMessage = typeof body.message === 'string' ? body.message : '';

  const name = cleanSingleLine(rawName);
  const email = cleanSingleLine(rawEmail);
  const message = rawMessage.trim();

  if (!name || name.length > 120) {
    return { error: 'Please enter your name (120 characters max).' };
  }
  if (!email || email.length > 254 || !EMAIL_REGEX.test(email)) {
    return { error: 'Please enter a valid email address.' };
  }
  if (!message || message.length > 4000) {
    return { error: 'Please enter a message (4,000 characters max).' };
  }

  return { data: { name, email, message } };
}

async function sendViaResend({ name, email, message }) {
  const apiKey = process.env.RESEND_API_KEY;
  const fromEmail = (process.env.RESEND_FROM_EMAIL || 'Portfolio Contact <onboarding@resend.dev>').trim();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [CONTACT_TO_EMAIL],
        reply_to: email,
        subject: `Portfolio inquiry from ${name}`,
        text: `Name: ${name}\nEmail: ${email}\n\n${message}`,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      return { ok: false, status: 502, message: 'Could not deliver message right now. Please try again later.' };
    }
    return { ok: true, message: 'Your message has been sent. Thank you for reaching out!' };
  } finally {
    clearTimeout(timer);
  }
}

async function sendViaFormSubmit({ name, email, message }, req) {
  const targetUrl = `https://formsubmit.co/ajax/${encodeURIComponent(CONTACT_TO_EMAIL)}`;
  const rawHost = req.get('x-forwarded-host') || req.get('host') || '';
  const safeHost = /^[a-zA-Z0-9.-]+(?::\d+)?$/.test(rawHost) ? rawHost : '';
  const originHeader = safeHost ? `https://${safeHost}` : undefined;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (originHeader) {
      headers.Origin = originHeader;
      headers.Referer = `${originHeader}/`;
    }

    const response = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name,
        email,
        message,
        _subject: `Portfolio inquiry from ${name}`,
        _replyto: email,
        _template: 'table',
        _captcha: 'false',
      }),
      signal: controller.signal,
    });

    const result = await response.json().catch(() => null);
    const succeeded = response.ok && result && (result.success === true || result.success === 'true');
    if (succeeded) {
      return { ok: true, message: 'Your message has been sent. Thank you for reaching out!' };
    }

    const providerMsg = typeof result?.message === 'string' ? result.message : '';
    if (/activat/i.test(providerMsg)) {
      return {
        ok: false,
        needsActivation: true,
        status: 202,
        message: 'A one-time confirmation email was just sent to activate this contact form. Please check the inbox and click Activate Form, then resubmit.',
      };
    }

    return {
      ok: false,
      status: 502,
      message: 'Could not deliver message right now. Please try again or email directly.',
    };
  } finally {
    clearTimeout(timer);
  }
}

app.post('/api/contact', async (req, res) => {
  const clientIp = req.ip || 'unknown';
  if (isRateLimited(clientIp)) {
    return res.status(429).json({
      ok: false,
      message: 'Too many messages sent recently. Please wait a few minutes and try again.',
    });
  }

  const validation = validateContactPayload(req.body);
  if (validation.spam) {
    return res.status(200).json({ ok: true, message: 'Your message has been sent. Thank you for reaching out!' });
  }
  if (validation.error) {
    return res.status(400).json({ ok: false, message: validation.error });
  }

  try {
    const result = process.env.RESEND_API_KEY
      ? await sendViaResend(validation.data)
      : await sendViaFormSubmit(validation.data, req);

    if (result.ok) {
      return res.status(200).json({ ok: true, message: result.message });
    }
    return res.status(result.status || 502).json({
      ok: false,
      needsActivation: Boolean(result.needsActivation),
      message: result.message,
    });
  } catch (err) {
    console.error('[contact] Delivery error:', err?.name || 'Error');
    return res.status(502).json({
      ok: false,
      message: 'Unable to reach the email service right now. Please try again or email directly.',
    });
  }
});

// Explicitly serve uploaded images directory and public assets directory
app.use('/images', express.static(path.join(__dirname, 'images')));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(staticDir));

app.get('*', (req, res) => {
  res.sendFile(path.join(staticDir, 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://0.0.0.0:${PORT}`);
});
