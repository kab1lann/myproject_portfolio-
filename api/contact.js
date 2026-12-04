const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RATE_LIMIT_MAX = 3;
const CALLMEBOT_TIMEOUT_MS = 10_000;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// In-memory rate limit store (per-instance on serverless)
const ipHits = new Map();

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  const realIp = req.headers['x-real-ip'];
  if (typeof realIp === 'string' && realIp.trim()) {
    return realIp.trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(ip, now = Date.now()) {
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  const timestamps = (ipHits.get(ip) || []).filter((ts) => ts > cutoff);
  if (timestamps.length >= RATE_LIMIT_MAX) {
    ipHits.set(ip, timestamps);
    return true;
  }
  timestamps.push(now);
  ipHits.set(ip, timestamps);
  return false;
}

function sanitizeLine(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim();
}

function sanitizeMessage(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();
}

async function parseJsonBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return req.body;
  }
  if (typeof req.body === 'string') {
    return req.body ? JSON.parse(req.body) : {};
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  }

  let body;
  try {
    body = await parseJsonBody(req);
  } catch {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({ error: 'Invalid request payload.' });
  }

  // Honeypot check: silently succeed without sending anything
  const honeypot = typeof body.company === 'string' ? body.company.trim() : '';
  if (honeypot) {
    return res.status(200).json({ ok: true });
  }

  const clientIp = getClientIp(req);
  if (isRateLimited(clientIp)) {
    return res.status(429).json({
      error: 'Too many requests. Please wait a few minutes and try again.'
    });
  }

  const name = sanitizeLine(body.name);
  const email = sanitizeLine(body.email);
  const phone = sanitizeLine(body.phone);
  const message = sanitizeMessage(body.message);

  if (!name) {
    return res.status(400).json({ error: 'Please enter your name.' });
  }
  if (name.length > 100) {
    return res.status(400).json({ error: 'Name must be 100 characters or fewer.' });
  }

  if (!email || !EMAIL_RE.test(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  if (email.length > 150) {
    return res.status(400).json({ error: 'Email must be 150 characters or fewer.' });
  }

  if (phone && phone.length > 30) {
    return res.status(400).json({ error: 'Phone number must be 30 characters or fewer.' });
  }

  if (!message) {
    return res.status(400).json({ error: 'Please enter a message.' });
  }
  if (message.length > 2000) {
    return res.status(400).json({ error: 'Message must be 2000 characters or fewer.' });
  }

  const waPhone = process.env.WA_PHONE?.trim();
  const apiKey = process.env.CALLMEBOT_KEY?.trim();

  if (!waPhone) {
    console.error('Server configuration error: missing environment variable WA_PHONE');
    return res.status(500).json({ error: 'Contact service is temporarily unavailable.' });
  }
  if (!apiKey) {
    console.error('Server configuration error: missing environment variable CALLMEBOT_KEY');
    return res.status(500).json({ error: 'Contact service is temporarily unavailable.' });
  }

  const text = [
    'New portfolio message',
    `Name: ${name}`,
    `Email: ${email}`,
    `Phone: ${phone || 'Not provided'}`,
    `Message: ${message}`
  ].join('\n');

  const url =
    `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(waPhone)}` +
    `&text=${encodeURIComponent(text)}` +
    `&apikey=${encodeURIComponent(apiKey)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALLMEBOT_TIMEOUT_MS);

  try {
    const upstream = await fetch(url, {
      method: 'GET',
      signal: controller.signal
    });

    if (!upstream.ok) {
      console.error(`CallMeBot upstream returned HTTP ${upstream.status}`);
      return res.status(502).json({ error: 'Failed to deliver message. Please try again.' });
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    if (err?.name === 'AbortError') {
      console.error('CallMeBot request timed out after 10s');
    } else {
      console.error('CallMeBot request failed:', err?.message || 'Unknown error');
    }
    return res.status(502).json({ error: 'Failed to deliver message. Please try again.' });
  } finally {
    clearTimeout(timer);
  }
}
