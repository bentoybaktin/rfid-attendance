const express = require('express');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const path = require('path');
const crypto = require('crypto');
const {
  db,
  ready,
  usePostgres,
  nowManila,
  allSettings,
  getSetting,
  setSetting,
  isAfterTime,
  isValidTime,
  DEFAULTS,
  addDays,
  holidaySet,
  isSchoolDay,
  schoolDaysBetween,
} = require('./db');
const { processTap } = require('./attendance');
const { computeRisk } = require('./risk');
const { sendAbsentNotices } = require('./notify');

const PORT = process.env.PORT || 3000;
const DEVICE_KEY = process.env.DEVICE_KEY;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ADMIN_USERNAME = process.env.ADMIN_EMAIL || process.env.ADMIN_USERNAME || 'admin@jhs.local';
const USER_USERNAME = process.env.USER_EMAIL || process.env.USER_USERNAME || 'user@jhs.local';
const USER_PASSWORD = process.env.USER_PASSWORD;

for (const name of ['ADMIN_PASSWORD', 'USER_PASSWORD', 'DEVICE_KEY']) {
  if (!process.env[name] || !process.env[name].trim()) {
    throw new Error(`${name} must be configured before starting the server`);
  }
}

if (process.env.VERCEL || process.env.NODE_ENV === 'production') {
  if (!process.env.AUTH_SECRET) {
    throw new Error('AUTH_SECRET must be configured for production deployments');
  }
  if (!process.env.ADMIN_EMAIL && !process.env.ADMIN_USERNAME) {
    throw new Error('ADMIN_EMAIL must be configured for production deployments');
  }
  if (!process.env.USER_EMAIL && !process.env.USER_USERNAME) {
    throw new Error('USER_EMAIL must be configured for production deployments');
  }
}

function passwordHash(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function isValidEmail(email) {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

if (process.env.ADMIN_EMAIL && !isValidEmail(process.env.ADMIN_EMAIL.trim())) {
  throw new Error('ADMIN_EMAIL must be a valid email address');
}
if (process.env.USER_EMAIL && !isValidEmail(process.env.USER_EMAIL.trim())) {
  throw new Error('USER_EMAIL must be a valid email address');
}

async function initializeAccount(role, username, password) {
  if (await db.prepare('SELECT id FROM auth_users WHERE role=?').get(role)) return;
  const salt = crypto.randomBytes(16).toString('hex');
  await db.prepare('INSERT INTO auth_users(username,role,salt,password_hash) VALUES(?,?,?,?) ON CONFLICT(role) DO NOTHING')
    .run(username, role, salt, passwordHash(password, salt));
}

const appReady = ready.then(async () => {
  await initializeAccount('admin', ADMIN_USERNAME, ADMIN_PASSWORD);
  await initializeAccount('user', USER_USERNAME, USER_PASSWORD);
});

const app = express();
app.disable('x-powered-by');
if (process.env.VERCEL) {
  app.set('trust proxy', 1);
} else if (process.env.TRUST_PROXY_HOPS) {
  const proxyHops = Number(process.env.TRUST_PROXY_HOPS);
  if (!Number.isSafeInteger(proxyHops) || proxyHops < 1) {
    throw new Error('TRUST_PROXY_HOPS must be a positive integer');
  }
  app.set('trust proxy', proxyHops);
}

const allowedOrigins = new Set(
  String(process.env.CORS_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map((origin) => {
      let parsed;
      try {
        parsed = new URL(origin);
      } catch {
        throw new Error(`Invalid CORS origin: ${origin}`);
      }
      if (parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol)) {
        throw new Error(`CORS origins must be exact HTTP(S) origins: ${origin}`);
      }
      return parsed.origin;
    })
);

app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': "default-src 'self'; base-uri 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self'; style-src 'self'",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), geolocation=(), microphone=()',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  if (process.env.VERCEL || process.env.NODE_ENV === 'production') {
    res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use('/api', (req, res, next) => {
  res.set({
    'Cache-Control': 'no-store',
    Pragma: 'no-cache',
  });
  const origin = req.get('origin');
  if (origin) {
    let sameOrigin = false;
    try {
      sameOrigin = new URL(origin).origin === new URL(`${req.protocol}://${req.get('host')}`).origin;
    } catch {
      sameOrigin = false;
    }
    if (!sameOrigin && !allowedOrigins.has(origin)) {
      return res.status(403).json({ error: 'Origin is not allowed' });
    }
    if (!sameOrigin) {
      res.set('Access-Control-Allow-Origin', origin);
      res.vary('Origin');
    }
  }
  if (req.method === 'OPTIONS') {
    const requestedHeaders = String(req.get('access-control-request-headers') || '')
      .split(',')
      .map((header) => header.trim().toLowerCase())
      .filter(Boolean);
    const allowedHeaders = new Set(['authorization', 'content-type', 'x-device-key']);
    if (requestedHeaders.some((header) => !allowedHeaders.has(header))) {
      return res.status(403).json({ error: 'Requested CORS headers are not allowed' });
    }
    res.set({
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Device-Key',
      'Access-Control-Max-Age': '600',
    });
    return res.sendStatus(204);
  }
  next();
});

function createRateLimiter({ windowMs, limit, message }) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: message },
  });
}

app.use('/api', createRateLimiter({
  windowMs: 15 * 60 * 1000,
  limit: 3000,
  message: 'Too many API requests. Try again later.',
}));
app.use(express.json({ limit: '64kb' }));

// ---------- auth ----------
const AUTH_SECRET = process.env.AUTH_SECRET || crypto.randomBytes(32).toString('hex');
const STUDENT_REF_KEY = crypto.createHash('sha256').update(AUTH_SECRET).update(':student-reference').digest();
function encodeStudentRef(id) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', STUDENT_REF_KEY, iv);
  const ciphertext = Buffer.concat([cipher.update(String(id)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}
function decodeStudentRef(reference) {
  try {
    const token = Buffer.from(String(reference || ''), 'base64url');
    if (token.length < 29) return null;
    const decipher = crypto.createDecipheriv('aes-256-gcm', STUDENT_REF_KEY, token.subarray(0, 12));
    decipher.setAuthTag(token.subarray(12, 28));
    const id = Number(Buffer.concat([
      decipher.update(token.subarray(28)),
      decipher.final(),
    ]).toString());
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}
const signToken = (account, rememberMe = false) => {
  const payload = Buffer.from(JSON.stringify({
    userId: account.id,
    role: account.role,
    username: account.username,
    version: crypto.createHash('sha256').update(account.password_hash).digest('hex'),
    rememberMe,
    expiresAt: Date.now() + (rememberMe ? 30 * 24 * 3600 * 1000 : 12 * 3600 * 1000),
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
};
function readToken(token) {
  const [payload, signature] = String(token || '').split('.');
  if (!payload || !signature) return null;
  const expected = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest();
  let given;
  try { given = Buffer.from(signature, 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const auth = JSON.parse(Buffer.from(payload, 'base64url').toString());
    return auth.expiresAt > Date.now() ? auth : null;
  } catch {
    return null;
  }
}
const recoveryQuestions = {
  first_school: 'What was the name of your first school?',
  first_pet: 'What was the name of your first pet?',
  birth_city: 'In what city were you born?',
  childhood_nickname: 'What was your childhood nickname?',
  favorite_teacher: 'What was the name of a favorite teacher?',
  memorable_place: 'What was the name of a place important to your childhood?',
};
const recoveryQuestionIds = new Set(Object.keys(recoveryQuestions));
const normalizeRecoveryAnswer = (answer) =>
  String(answer || '').normalize('NFKC').trim().toLocaleLowerCase('en-US');
function recoveryRateLimit(req, res, next) {
  (async () => {
    const now = Date.now();
    const windowMs = 15 * 60 * 1000;
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const ipHash = crypto.createHmac('sha256', AUTH_SECRET).update(ip).digest('hex');
    await db.prepare('DELETE FROM recovery_rate_limits WHERE window_start<=?').run(now - 24 * 3600 * 1000);
    const limit = await db.prepare(
      `INSERT INTO recovery_rate_limits(ip_hash,window_start,request_count) VALUES(?,?,1)
       ON CONFLICT(ip_hash) DO UPDATE SET
         window_start=CASE WHEN recovery_rate_limits.window_start<=? THEN excluded.window_start ELSE recovery_rate_limits.window_start END,
         request_count=CASE WHEN recovery_rate_limits.window_start<=? THEN 1 ELSE recovery_rate_limits.request_count+1 END
       RETURNING window_start,request_count`
    ).get(ipHash, now, now - windowMs, now - windowMs);
    const resetAt = Number(limit.window_start) + windowMs;
    res.set('RateLimit-Limit', '5');
    res.set('RateLimit-Remaining', String(Math.max(0, 5 - Number(limit.request_count))));
    res.set('RateLimit-Reset', String(Math.ceil(resetAt / 1000)));
    if (Number(limit.request_count) > 5) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((resetAt - now) / 1000))));
      return res.status(429).json({ error: 'Too many recovery attempts. Try again in 15 minutes.' });
    }
    next();
  })().catch(next);
}

function loginRateLimit(req, res, next) {
  (async () => {
    const now = Date.now();
    const windowMs = 15 * 60 * 1000;
    const ip = ipKeyGenerator(req.ip || req.socket.remoteAddress || 'unknown');
    const ipHash = crypto.createHmac('sha256', AUTH_SECRET).update(ip).digest('hex');
    await db.prepare('DELETE FROM login_rate_limits WHERE window_start<=?').run(now - 24 * 3600 * 1000);
    const limit = await db.prepare(
      `INSERT INTO login_rate_limits(ip_hash,window_start,request_count) VALUES(?,?,1)
       ON CONFLICT(ip_hash) DO UPDATE SET
         window_start=CASE WHEN login_rate_limits.window_start<=? THEN excluded.window_start ELSE login_rate_limits.window_start END,
         request_count=CASE WHEN login_rate_limits.window_start<=? THEN 1 ELSE login_rate_limits.request_count+1 END
       RETURNING window_start,request_count`
    ).get(ipHash, now, now - windowMs, now - windowMs);
    const resetAt = Number(limit.window_start) + windowMs;
    const remaining = Math.max(0, 10 - Number(limit.request_count));
    res.set({
      'RateLimit-Policy': '10;w=900',
      'RateLimit-Limit': '10',
      'RateLimit-Remaining': String(remaining),
      'RateLimit-Reset': String(Math.max(1, Math.ceil((resetAt - now) / 1000))),
    });
    if (Number(limit.request_count) > 10) {
      res.set('Retry-After', String(Math.max(1, Math.ceil((resetAt - now) / 1000))));
      return res.status(429).json({ error: 'Too many sign-in attempts. Try again in 15 minutes.' });
    }
    next();
  })().catch(next);
}

app.post('/api/login', loginRateLimit, async (req, res) => {
  const email = String(req.body.email ?? req.body.username ?? '').trim();
  const account = await db.prepare('SELECT id,username,role,salt,password_hash FROM auth_users WHERE lower(username)=lower(?)').get(email);
  const given = passwordHash(String(req.body.password || ''), account ? account.salt : 'invalid-account-salt');
  const ok = account && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(account.password_hash));
  if (!ok) return res.status(401).json({ error: 'Invalid email or password' });
  const token = signToken(account, req.body.remember_me === true);
  res.json({ token, role: account.role, username: account.username });
});

app.post('/api/admin/recovery/challenge', recoveryRateLimit, async (req, res) => {
  const email = String(req.body.email ?? req.body.username ?? '').trim();
  const account = await db.prepare('SELECT id FROM auth_users WHERE lower(username)=lower(?) AND role=?')
    .get(email, 'admin');
  const recovery = account && await db.prepare('SELECT question1,question2 FROM admin_recovery WHERE id=1').get();
  if (!recovery) {
    return res.status(400).json({
      error: 'Recovery is unavailable. Check the email address or contact your system administrator.',
    });
  }

  const challenge = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  await db.prepare('DELETE FROM recovery_challenges WHERE expires_at<=?').run(now);
  await db.prepare('INSERT INTO recovery_challenges(token_hash,expires_at) VALUES(?,?)')
    .run(crypto.createHash('sha256').update(challenge).digest('hex'), now + 10 * 60 * 1000);
  res.json({
    challenge,
    questions: [recovery.question1, recovery.question2].map((id) => ({
      id,
      question: recoveryQuestions[id],
    })),
  });
});

app.post('/api/admin/recovery/reset', recoveryRateLimit, async (req, res) => {
  const email = String(req.body.email ?? req.body.username ?? '').trim();
  const challenge = String(req.body.challenge || '');
  const question1 = String(req.body.question1 || '');
  const question2 = String(req.body.question2 || '');
  const answer1 = normalizeRecoveryAnswer(req.body.answer1);
  const answer2 = normalizeRecoveryAnswer(req.body.answer2);
  const newPassword = String(req.body.new_password || '');
  if (!/^[a-f0-9]{64}$/.test(challenge) ||
      !recoveryQuestionIds.has(question1) ||
      !recoveryQuestionIds.has(question2) ||
      question1 === question2 ||
      answer1.length < 4 || answer1.length > 200 ||
      answer2.length < 4 || answer2.length > 200 ||
      newPassword.length < 12 || newPassword.length > 256) {
    return res.status(400).json({ error: 'Recovery details are invalid or incomplete. Request a new recovery challenge.' });
  }

  const result = await db.transaction(async () => {
    const challengeHash = crypto.createHash('sha256').update(challenge).digest('hex');
    const activeChallenge = await db.prepare(
      'DELETE FROM recovery_challenges WHERE token_hash=? AND expires_at>? RETURNING expires_at'
    ).get(challengeHash, Date.now());
    if (!activeChallenge) {
      return { error: 'Recovery challenge expired or already used. Request a new one.' };
    }

    const account = await db.prepare('SELECT id,username,role FROM auth_users WHERE lower(username)=lower(?) AND role=?')
      .get(email, 'admin');
    const recovery = await db.prepare('SELECT * FROM admin_recovery WHERE id=1').get();
    if (!account || !recovery ||
        recovery.question1 !== question1 || recovery.question2 !== question2) {
      return { error: 'Recovery answers did not match.' };
    }

    const given1 = Buffer.from(passwordHash(answer1, recovery.salt1));
    const expected1 = Buffer.from(recovery.answer_hash1);
    const given2 = Buffer.from(passwordHash(answer2, recovery.salt2));
    const expected2 = Buffer.from(recovery.answer_hash2);
    if (given1.length !== expected1.length || given2.length !== expected2.length ||
        !crypto.timingSafeEqual(given1, expected1) ||
        !crypto.timingSafeEqual(given2, expected2)) {
      return { error: 'Recovery answers did not match.' };
    }

    const salt = crypto.randomBytes(16).toString('hex');
    const password_hash = passwordHash(newPassword, salt);
    await db.prepare('UPDATE auth_users SET salt=?,password_hash=? WHERE id=?')
      .run(salt, password_hash, account.id);
    await db.prepare('DELETE FROM recovery_challenges').run();
    return { ok: true };
  });
  if (result.error) return res.status(400).json({ error: result.error });
  res.json({ ok: true });
});

// RFID readers authenticate with a device key instead of the admin login.
app.post('/api/tap', createRateLimiter({
  windowMs: 60 * 1000,
  limit: 120,
  message: 'Too many device requests. Try again in one minute.',
}), async (req, res) => {
  if (req.get('x-device-key') !== DEVICE_KEY) return res.status(401).json({ error: 'bad device key' });
  let when = null;
  const ts = req.body.ts; // optional: readers replaying taps queued while offline
  if (typeof ts === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(ts)) {
    when = { date: ts.slice(0, 10), time: ts.slice(11, 19), ts };
  }
  const r = await processTap(req.body.uid, when);
  res.status(r.http || 200).json(r);
});

const userPermissions = new Set([
  'GET /user/latest',
  'GET /classes',
  'POST /user/tap',
  'POST /user/students',
]);

app.use('/api', (req, res, next) => {
  (async () => {
    const auth = readToken((req.get('authorization') || '').replace('Bearer ', ''));
    if (!auth) return res.status(401).json({ error: 'unauthorized' });
    const account = await db.prepare('SELECT id,username,role,password_hash FROM auth_users WHERE id=? AND role=?').get(auth.userId, auth.role);
    if (!account || account.username !== auth.username ||
        crypto.createHash('sha256').update(account.password_hash).digest('hex') !== auth.version) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    req.auth = auth;
    const userAllowedRequest = userPermissions.has(`${req.method} ${req.path}`);
    if (auth.role !== 'admin' && !(auth.role === 'user' && userAllowedRequest)) {
      return res.status(403).json({ error: 'Admin access required' });
    }
    next();
  })().catch(next);
});

app.get('/api/admin/recovery', async (req, res) => {
  const recovery = await db.prepare('SELECT question1,question2 FROM admin_recovery WHERE id=1').get();
  res.json({
    configured: Boolean(recovery),
    questions: recovery
      ? [recovery.question1, recovery.question2].map((id) => ({
        id,
        question: recoveryQuestions[id],
      }))
      : [],
  });
});

app.put('/api/admin/recovery', async (req, res) => {
  const admin = await db.prepare('SELECT id,salt,password_hash FROM auth_users WHERE id=? AND role=?')
    .get(req.auth.userId, 'admin');
  if (!admin) return res.status(404).json({ error: 'Admin account not found' });

  const currentPassword = String(req.body.current_password || '');
  const currentHash = Buffer.from(passwordHash(currentPassword, admin.salt));
  const storedHash = Buffer.from(admin.password_hash);
  if (currentHash.length !== storedHash.length || !crypto.timingSafeEqual(currentHash, storedHash)) {
    return res.status(400).json({ error: 'Current admin password is incorrect' });
  }

  const question1 = String(req.body.question1 || '');
  const question2 = String(req.body.question2 || '');
  const answer1 = normalizeRecoveryAnswer(req.body.answer1);
  const answer2 = normalizeRecoveryAnswer(req.body.answer2);
  if (!question1 && !question2 && !answer1 && !answer2) {
    await db.prepare('DELETE FROM admin_recovery WHERE id=1').run();
    await db.prepare('DELETE FROM recovery_challenges').run();
    return res.json({ configured: false });
  }
  if (!recoveryQuestionIds.has(question1) || !recoveryQuestionIds.has(question2) ||
      question1 === question2 || answer1.length < 4 || answer1.length > 200 ||
      answer2.length < 4 || answer2.length > 200) {
    return res.status(400).json({
      error: 'Choose two different questions and provide answers between 4 and 200 characters.',
    });
  }

  const salt1 = crypto.randomBytes(16).toString('hex');
  const salt2 = crypto.randomBytes(16).toString('hex');
  await db.prepare(
    `INSERT INTO admin_recovery(id,question1,salt1,answer_hash1,question2,salt2,answer_hash2)
     VALUES(1,?,?,?,?,?,?)
     ON CONFLICT(id) DO UPDATE SET
       question1=excluded.question1,salt1=excluded.salt1,answer_hash1=excluded.answer_hash1,
       question2=excluded.question2,salt2=excluded.salt2,answer_hash2=excluded.answer_hash2`
  ).run(question1, salt1, passwordHash(answer1, salt1), question2, salt2, passwordHash(answer2, salt2));
  await db.prepare('DELETE FROM recovery_challenges').run();
  res.json({ configured: true });
});

// ---------- helpers ----------
const csvCell = (c) => {
  c = c == null ? '' : String(c);
  if (/^[\u0000-\u0020]*[=+\-@]/.test(c)) c = `'${c}`;
  return /[",\r\n]/.test(c) ? '"' + c.replace(/"/g, '""') + '"' : c;
};
const toCsv = (rows) => '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
const sendCsv = (res, name, rows) => {
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${name}"`);
  res.send(toCsv(rows));
};
const normUid = (u) => String(u || '').replace(/[^0-9a-f]/gi, '').toUpperCase() || null;
const isValidRfidUid = (uid) => /^(?:[0-9A-F]{8}|[0-9A-F]{10}|[0-9A-F]{12}|[0-9A-F]{14}|[0-9A-F]{16}|[0-9A-F]{18}|[0-9A-F]{20})$/.test(uid || '');
const fullStudentName = (student) =>
  student.surname && student.first_name
    ? `${student.surname}, ${student.first_name}${student.middle_name ? ` ${student.middle_name}` : ''}${student.name_extension ? ` ${student.name_extension}` : ''}`
    : student.name;
const displayStudentName = (student) =>
  student.surname && student.first_name
    ? `${student.surname}, ${student.first_name}${student.middle_name ? ` ${student.middle_name.trim().charAt(0).toUpperCase()}.` : ''}${student.name_extension ? ` ${student.name_extension}` : ''}`
    : student.name;

app.get('/api/user/latest', async (req, res) => {
  await cleanupExpiredScanLogs();
  const afterId = Number(req.query.after) || 0;
  const attemptAfterId = Number(req.query.attempt_after) || 0;
  const afternoonLateTime = await getSetting('afternoon_late_time');
  const [latestScan, latestAttempt, scanCursor, attemptCursor] = await Promise.all([
    db.prepare(
      `SELECT sc.id AS scan_id,s.name,s.lrn,s.grade,s.section,s.surname,s.first_name,
              s.middle_name,s.name_extension,sc.date,sc.ts,sc.type,
              CASE
                WHEN sc.type='MORNING_IN' THEN
                  CASE WHEN sc.ts=(a.date || 'T' || a.morning_in) THEN a.status ELSE 'present' END
                WHEN sc.type='AFTERNOON_IN' AND ?<>'' AND
                  CAST(substr(sc.ts,12,5) AS TEXT)>? THEN 'late'
                ELSE 'present'
              END AS status,
              NULL AS code,NULL AS message
       FROM scans sc
       JOIN students s ON s.id=sc.student_id AND s.active=1
       LEFT JOIN attendance a ON a.student_id=sc.student_id AND a.date=sc.date
       WHERE sc.id>?
       ORDER BY sc.id DESC
       LIMIT 1`
    ).get(afternoonLateTime, afternoonLateTime, afterId),
    db.prepare(
      `SELECT a.id AS attempt_id,a.date,a.ts,a.code,a.message,a.expected_type,
              CASE WHEN a.code='UNKNOWN_CARD' THEN a.uid ELSE NULL END AS uid,
              s.name,s.grade,s.section,s.surname,s.first_name,s.middle_name,s.name_extension
       FROM scan_attempts a
       LEFT JOIN students s ON s.id=a.student_id
       WHERE a.id>?
       ORDER BY a.id DESC
       LIMIT 1`
    ).get(attemptAfterId),
    db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM scans').get(),
    db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM scan_attempts').get(),
  ]);
  let latest = latestScan;
  if (latestAttempt && (!latest || latestAttempt.ts >= latest.ts)) {
    latest = { ...latestAttempt, scan_id: null, type: null };
  }
  if (latest && latest.name) {
    latest.display_name = displayStudentName(latest);
    latest.full_name = fullStudentName(latest);
  }
  const today = nowManila().date;
  res.json({
    school_name: (await allSettings()).school_name,
    holiday: await db.prepare(
      'SELECT date,end_date,name,reason FROM holidays WHERE date<=? AND COALESCE(end_date,date)>=? ORDER BY date DESC LIMIT 1'
    ).get(today, today) || null,
    latest,
    scan_cursor: Number(scanCursor.id),
    attempt_cursor: Number(attemptCursor.id),
  });
});

app.post('/api/user/tap', createRateLimiter({
  windowMs: 60 * 1000,
  limit: 120,
  message: 'Too many scans. Try again in one minute.',
}), async (req, res) => {
  const uid = String(req.body.uid || '').trim();
  if (!uid || uid.length > 64 || !/[0-9a-f]/i.test(uid)) {
    return res.status(400).json({ error: 'Enter a valid card UID' });
  }
  const result = await processTap(uid);
  res.status(result.http || 200).json(result);
});

app.put('/api/account', async (req, res) => {
  const account = await db.prepare('SELECT * FROM auth_users WHERE id=? AND role=?').get(req.auth.userId, 'admin');
  if (!account) return res.status(404).json({ error: 'Admin account not found' });

  const currentPassword = String(req.body.current_password || '');
  const currentHash = passwordHash(currentPassword, account.salt);
  if (!crypto.timingSafeEqual(Buffer.from(currentHash), Buffer.from(account.password_hash))) {
    return res.status(400).json({ error: 'Current password is incorrect' });
  }

  const email = String(req.body.email ?? req.body.username ?? '').trim().toLowerCase();
  const newPassword = String(req.body.new_password || '');
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: 'Enter a valid admin email address' });
  }
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  }

  const existing = await db.prepare('SELECT id FROM auth_users WHERE lower(username)=lower(?) AND id<>?').get(email, account.id);
  if (existing) return res.status(409).json({ error: 'That email address is already in use' });

  const salt = crypto.randomBytes(16).toString('hex');
  const password_hash = passwordHash(newPassword, salt);
  await db.prepare('UPDATE auth_users SET username=?,salt=?,password_hash=? WHERE id=?')
    .run(email, salt, password_hash, account.id);

  const token = signToken({ id: account.id, role: 'admin', username: email, password_hash }, req.auth.rememberMe === true);
  res.json({ token, email, username: email });
});

app.put('/api/account/user-password', async (req, res) => {
  const admin = await db.prepare('SELECT id,salt,password_hash FROM auth_users WHERE id=? AND role=?')
    .get(req.auth.userId, 'admin');
  if (!admin) return res.status(404).json({ error: 'Admin account not found' });

  const currentPassword = String(req.body.current_password || '');
  const currentHash = passwordHash(currentPassword, admin.salt);
  if (!crypto.timingSafeEqual(Buffer.from(currentHash), Buffer.from(admin.password_hash))) {
    return res.status(400).json({ error: 'Current admin password is incorrect' });
  }

  const newPassword = String(req.body.new_password || '');
  if (newPassword.length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  }

  const user = await db.prepare('SELECT id FROM auth_users WHERE role=?').get('user');
  if (!user) return res.status(404).json({ error: 'User account not found' });

  const salt = crypto.randomBytes(16).toString('hex');
  const password_hash = passwordHash(newPassword, salt);
  await db.prepare('UPDATE auth_users SET salt=?,password_hash=? WHERE id=?')
    .run(salt, password_hash, user.id);

  res.json({ ok: true });
});

app.get('/api/accounts', async (req, res) => {
  const accounts = await db.prepare('SELECT role,username FROM auth_users WHERE role IN (?,?)')
    .all('admin', 'user');
  const emails = Object.fromEntries(accounts.map((account) => [`${account.role}_email`, account.username]));
  if (!emails.admin_email || !emails.user_email) {
    return res.status(404).json({ error: 'Admin or user account not found' });
  }
  res.json({
    ...emails,
    admin_username: emails.admin_email,
    user_username: emails.user_email,
  });
});

app.put('/api/accounts', async (req, res) => {
  const admin = await db.prepare('SELECT id,username,salt,password_hash FROM auth_users WHERE id=? AND role=?')
    .get(req.auth.userId, 'admin');
  if (!admin) return res.status(404).json({ error: 'Admin account not found' });

  const currentPassword = String(req.body.current_admin_password || '');
  const currentHash = passwordHash(currentPassword, admin.salt);
  if (!crypto.timingSafeEqual(Buffer.from(currentHash), Buffer.from(admin.password_hash))) {
    return res.status(400).json({ error: 'Current admin password is incorrect' });
  }

  const adminEmail = String(req.body.admin_email ?? req.body.admin_username ?? '').trim().toLowerCase();
  const userEmail = String(req.body.user_email ?? req.body.user_username ?? '').trim().toLowerCase();
  const adminNewPassword = String(req.body.admin_new_password || '');
  const userNewPassword = String(req.body.user_new_password || '');
  for (const email of [adminEmail, userEmail]) {
    if (!isValidEmail(email)) {
      return res.status(400).json({ error: 'Enter valid email addresses for both accounts' });
    }
  }
  if (adminEmail === userEmail) {
    return res.status(400).json({ error: 'Admin and user email addresses must be different' });
  }
  for (const password of [adminNewPassword, userNewPassword]) {
    if (password && password.length < 8) {
      return res.status(400).json({ error: 'New passwords must be at least 8 characters' });
    }
  }

  const user = await db.prepare('SELECT id,salt,password_hash FROM auth_users WHERE role=?').get('user');
  if (!user) return res.status(404).json({ error: 'User account not found' });

  const adminSalt = adminNewPassword ? crypto.randomBytes(16).toString('hex') : admin.salt;
  const adminPasswordHash = adminNewPassword ? passwordHash(adminNewPassword, adminSalt) : admin.password_hash;
  const userSalt = userNewPassword ? crypto.randomBytes(16).toString('hex') : user.salt;
  const userPasswordHash = userNewPassword ? passwordHash(userNewPassword, userSalt) : user.password_hash;
  const temporaryAdminUsername = `tmpadmin_${crypto.randomBytes(12).toString('hex')}`;
  const temporaryUserUsername = `tmpuser_${crypto.randomBytes(12).toString('hex')}`;
  await db.transaction(async () => {
    await db.prepare('UPDATE auth_users SET username=? WHERE id=?').run(temporaryAdminUsername, admin.id);
    await db.prepare('UPDATE auth_users SET username=? WHERE id=?').run(temporaryUserUsername, user.id);
    await db.prepare('UPDATE auth_users SET username=?,salt=?,password_hash=? WHERE id=?')
      .run(adminEmail, adminSalt, adminPasswordHash, admin.id);
    await db.prepare('UPDATE auth_users SET username=?,salt=?,password_hash=? WHERE id=?')
      .run(userEmail, userSalt, userPasswordHash, user.id);
  });

  const token = signToken(
    { id: admin.id, role: 'admin', username: adminEmail, password_hash: adminPasswordHash },
    req.auth.rememberMe === true
  );
  res.json({
    token,
    admin_email: adminEmail,
    user_email: userEmail,
    admin_username: adminEmail,
    user_username: userEmail,
  });
});

app.delete('/api/data', async (req, res) => {
  if (!usePostgres) await db.pragma('secure_delete = ON');
  const deleted = await db.transaction(async () => {
    const deleted = {};
    for (const table of [
      'students',
      'attendance',
      'scans',
      'scan_attempts',
      'tap_state',
      'unknown_scans',
      'notifications',
      'absence_notices',
      'holidays',
      'sections',
      'settings',
      'admin_recovery',
      'recovery_challenges',
      'recovery_rate_limits',
      'login_rate_limits',
      'auth_users',
    ]) {
      deleted[table] = Number((await db.prepare(`DELETE FROM ${table}`).run()).changes);
    }
    if (!usePostgres) await db.prepare("DELETE FROM sqlite_sequence WHERE name IN ('students','scans','scan_attempts','notifications','auth_users')").run();
    await initializeAccount('admin', ADMIN_USERNAME, ADMIN_PASSWORD);
    await initializeAccount('user', USER_USERNAME, USER_PASSWORD);
    return deleted;
  });

  let vacuumed = false;
  let walTruncated = false;
  if (!usePostgres) {
    await db.exec('VACUUM');
    const checkpoint = await db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    if (checkpoint.busy) throw new Error('Database was cleared, but its write-ahead log could not be truncated');
    vacuumed = true;
    walTruncated = true;
  }
  const admin = await db.prepare('SELECT id,username,role,password_hash FROM auth_users WHERE role=?').get('admin');
  const token = signToken(admin, req.auth.rememberMe === true);
  res.json({ ok: true, deleted, token, username: admin.username, vacuumed, wal_truncated: walTruncated });
});

// ---------- settings & holidays ----------
app.get('/api/settings', async (req, res) => res.json(await allSettings()));
app.put('/api/settings', async (req, res) => {
  if (req.body.late_time !== undefined && !isValidTime(req.body.late_time)) {
    return res.status(400).json({ error: 'Late cutoff must be a valid 24-hour time (HH:MM)' });
  }
  const scheduleKeys = [
    'morning_late_time',
    'morning_end_time',
    'afternoon_late_time',
    'afternoon_end_time',
  ];
  if (scheduleKeys.some((key) => req.body[key] !== undefined)) {
    const current = await allSettings();
    const schedule = Object.fromEntries(scheduleKeys.map((key) => [key, req.body[key] ?? current[key]]));
    if (Object.values(schedule).some((time) => !isValidTime(time))) {
      return res.status(400).json({ error: 'Set all four class times before saving the attendance schedule' });
    }
    const orderedTimes = scheduleKeys.map((key) => schedule[key].slice(0, 5));
    if (!(orderedTimes[0] < orderedTimes[1] &&
          orderedTimes[1] < orderedTimes[2] &&
          orderedTimes[2] < orderedTimes[3])) {
      return res.status(400).json({
        error: 'Times must be ordered: morning late cutoff, morning finish, afternoon late cutoff, afternoon finish',
      });
    }
  }
  await db.transaction(async () => {
    for (const k of Object.keys(DEFAULTS)) {
      if (req.body[k] !== undefined) await setSetting(k, req.body[k]);
    }
  });
  res.json(await allSettings());
});
app.get('/api/holidays', async (req, res) =>
  res.json(await db.prepare('SELECT * FROM holidays ORDER BY date DESC').all())
);
app.post('/api/holidays', async (req, res) => {
  const { date, name, reason } = req.body;
  const endDate = req.body.end_date || date;
  const isValidDate = (value) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsedDate = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(parsedDate.getTime()) && parsedDate.toISOString().slice(0, 10) === value;
  };
  if (!isValidDate(date) || !isValidDate(endDate)) return res.status(400).json({ error: 'Invalid date range' });
  if (endDate < date) return res.status(400).json({ error: 'Until date must be on or after the start date' });
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const cleanReason = typeof reason === 'string' ? reason.trim() : '';
  if (!cleanName || cleanName.length > 120) return res.status(400).json({ error: 'Enter a holiday or suspension name up to 120 characters' });
  if (!cleanReason || cleanReason.length > 2000) return res.status(400).json({ error: 'Enter a suspension reason up to 2000 characters' });
  await db.prepare('INSERT INTO holidays(date,name,reason,end_date) VALUES(?,?,?,?) ON CONFLICT(date) DO UPDATE SET name=excluded.name,reason=excluded.reason,end_date=excluded.end_date')
    .run(date, cleanName, cleanReason, endDate);
  res.json({ ok: true });
});
app.delete('/api/holidays/:date', async (req, res) => {
  await db.prepare('DELETE FROM holidays WHERE date=?').run(req.params.date);
  res.json({ ok: true });
});

// ---------- students ----------
app.get('/api/classes', async (req, res) =>
  res.json(await db.prepare(
    `SELECT sec.grade,sec.section,COUNT(st.id) AS student_count
     FROM sections sec
     LEFT JOIN students st ON st.grade=sec.grade AND st.section=sec.section AND st.active=1
     GROUP BY sec.grade,sec.section
     ORDER BY sec.grade,sec.section`
  ).all())
);
app.post('/api/classes', async (req, res) => {
  const grade = Number(req.body.grade);
  const section = String(req.body.section || '').trim();
  if (!Number.isInteger(grade) || grade < 7 || grade > 12) {
    return res.status(400).json({ error: 'Grade must be between 7 and 12' });
  }
  if (!section || section.length > 100 || section.includes('::')) {
    return res.status(400).json({ error: 'Enter a section name up to 100 characters' });
  }
  try {
    await db.prepare('INSERT INTO sections(grade,section) VALUES(?,?)').run(grade, section);
    res.json({ ok: true });
  } catch (error) {
    if (error.errcode === 1555 || error.errcode === 2067 || error.code === '23505') {
      return res.status(409).json({ error: 'That grade and section already exists' });
    }
    throw error;
  }
});
app.put('/api/classes', async (req, res) => {
  const grade = Number(req.body.grade);
  const oldSection = typeof req.body.old_section === 'string' ? req.body.old_section.trim() : '';
  const section = typeof req.body.section === 'string' ? req.body.section.trim() : '';
  if (!Number.isInteger(grade) || grade < 7 || grade > 12) {
    return res.status(400).json({ error: 'Grade must be between 7 and 12' });
  }
  if (!oldSection || oldSection.length > 100 || oldSection.includes('::') ||
      !section || section.length > 100 || section.includes('::')) {
    return res.status(400).json({ error: 'Enter a section name up to 100 characters' });
  }
  try {
    const updated = await db.transaction(async () => {
      const existing = await db.prepare('SELECT section FROM sections WHERE grade=? AND section=?').get(grade, oldSection);
      if (!existing) return false;
      const duplicate = await db.prepare('SELECT section FROM sections WHERE grade=? AND section=?').get(grade, section);
      if (duplicate && section !== oldSection) return null;
      await db.prepare('UPDATE students SET section=? WHERE grade=? AND section=?').run(section, grade, oldSection);
      await db.prepare('UPDATE sections SET section=? WHERE grade=? AND section=?').run(section, grade, oldSection);
      return true;
    });
    if (updated === false) return res.status(404).json({ error: 'Section not found' });
    if (updated === null) return res.status(409).json({ error: 'That grade and section already exists' });
    res.json({ ok: true });
  } catch (error) {
    if (error.errcode === 1555 || error.errcode === 2067 || error.code === '23505') {
      return res.status(409).json({ error: 'That grade and section already exists' });
    }
    throw error;
  }
});
app.delete('/api/classes', async (req, res) => {
  const grade = Number(req.body.grade);
  const section = typeof req.body.section === 'string' ? req.body.section.trim() : '';
  if (!Number.isInteger(grade) || grade < 7 || grade > 12 || !section || section.length > 100) {
    return res.status(400).json({ error: 'Choose a valid grade and section' });
  }
  const result = await db.transaction(async () => {
    const existing = await db.prepare('SELECT section FROM sections WHERE grade=? AND section=?').get(grade, section);
    if (!existing) return { status: 404 };
    const assigned = await db.prepare(
      'SELECT COUNT(*) AS count FROM students WHERE grade=? AND section=? AND active=1'
    ).get(grade, section);
    if (Number(assigned.count) > 0) return { status: 409, count: Number(assigned.count) };
    await db.prepare('DELETE FROM sections WHERE grade=? AND section=?').run(grade, section);
    return { status: 200 };
  });
  if (result.status === 404) return res.status(404).json({ error: 'Section not found' });
  if (result.status === 409) {
    const assignedStudents = result.count === 1 ? '1 active student is assigned' : `${result.count} active students are assigned`;
    const nextStep = result.count === 1 ? 'move the student' : 'move the students';
    return res.status(409).json({
      error: `Cannot delete this section while ${assignedStudents} to it. Rename it or ${nextStep} first.`,
    });
  }
  res.json({ ok: true });
});
app.get('/api/students', async (req, res) =>
  res.json((await db.prepare(
    `SELECT id,name,surname,first_name,middle_name,name_extension,grade,section,
            rfid_uid,parent_phone,consent,parent_email,email_consent
     FROM students WHERE active=1 ORDER BY grade,section,surname,first_name,name`
  ).all())
    .map((student) => {
      return {
        id: student.id,
        student_ref: null,
        student_key: encodeStudentRef(student.id),
        name: student.name,
        surname: student.surname,
        first_name: student.first_name,
        middle_name: student.middle_name,
        name_extension: student.name_extension,
        grade: student.grade,
        section: student.section,
        has_rfid_uid: Boolean(student.rfid_uid),
        has_sms_contact: Boolean(student.consent && student.parent_phone),
        has_email_contact: Boolean(student.email_consent && student.parent_email),
        display_name: displayStudentName(student),
        full_name: null,
      };
    })
  )
);

async function readStudent(body) {
  const surname = String(body.surname || '').trim();
  const first_name = String(body.first_name || '').trim();
  const middle_name = String(body.middle_name || '').trim() || null;
  const name_extension = String(body.name_extension || '').trim() || null;
  const parent_email = String(body.parent_email || '').trim() || null;
  const name = `${surname}, ${first_name}${middle_name ? ` ${middle_name.charAt(0).toUpperCase()}.` : ''}${name_extension ? ` ${name_extension}` : ''}`;
  const s = {
    lrn: (body.lrn || '').trim() || null,
    name,
    surname,
    first_name,
    middle_name,
    name_extension,
    grade: parseInt(body.grade, 10),
    section: (body.section || '').trim(),
    rfid_uid: normUid(body.rfid_uid),
    parent_name: (body.parent_name || '').trim() || null,
    parent_phone: (body.parent_phone || '').replace(/[^0-9+]/g, '') || null,
    consent: body.consent ? 1 : 0,
    parent_email,
    email_consent: body.email_consent ? 1 : 0,
  };
  if (!surname || !first_name || !s.grade || !s.section) return { error: 'Surname, first name, grade and section are required' };
  if (surname.length > 100 || first_name.length > 100 || (middle_name && middle_name.length > 100) || (name_extension && name_extension.length > 30)) {
    return { error: 'Name fields are too long' };
  }
  if (s.grade < 7 || s.grade > 12) return { error: 'Grade must be between 7 and 12' };
  if (parent_email && (parent_email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(parent_email))) {
    return { error: 'Enter a valid parent email address' };
  }
  if (!await db.prepare('SELECT 1 FROM sections WHERE grade=? AND section=?').get(s.grade, s.section)) {
    return { error: 'Choose an existing grade and section' };
  }
  return { s };
}

app.post('/api/user/students', async (req, res) => {
  const { s, error } = await readStudent(req.body);
  if (error) return res.status(400).json({ error });
  if (!s.lrn) return res.status(400).json({ error: 'LRN is required to add a student' });
  if (!isValidRfidUid(s.rfid_uid) || req.body.rfid_scanned !== true) {
    return res.status(400).json({ error: 'Scan a valid RFID card before adding a student' });
  }

  const duplicateStudent = await db.prepare(
    `SELECT id FROM students
     WHERE lower(name)=lower(?)
        OR lrn=?
        OR rfid_uid=?
        OR (lower(trim(COALESCE(surname,'')))=lower(?)
          AND lower(trim(COALESCE(first_name,'')))=lower(?)
          AND lower(trim(COALESCE(middle_name,'')))=lower(?)
          AND lower(trim(COALESCE(name_extension,'')))=lower(?))
     LIMIT 1`
  ).get(s.name, s.lrn, s.rfid_uid, s.surname, s.first_name, s.middle_name || '', s.name_extension || '');
  if (duplicateStudent) {
    return res.status(409).json({
      error: "This student's LRN, name, or RFID is already enrolled. Contact the admin to review it.",
    });
  }

  try {
    const result = await db.prepare(
      `INSERT INTO student_enrollment_requests(
         lrn,name,surname,first_name,middle_name,name_extension,grade,section,rfid_uid,
         parent_name,parent_phone,consent,parent_email,email_consent,submitted_by,submitted_at
       )
       VALUES(
         @lrn,@name,@surname,@first_name,@middle_name,@name_extension,@grade,@section,@rfid_uid,
         @parent_name,@parent_phone,@consent,@parent_email,@email_consent,@submitted_by,@submitted_at
       )
       RETURNING id`
    ).get({
      ...s,
      submitted_by: req.auth.userId,
      submitted_at: nowManila().ts,
    });
    res.status(202).json({ request_id: Number(result.id), status: 'pending' });
  } catch (error) {
    if (error.code === '23505' || error.errcode === 1555 || error.errcode === 2067) {
      return res.status(409).json({ error: 'A pending enrollment request already uses this LRN or RFID card.' });
    }
    throw error;
  }
});

app.get('/api/enrollment-requests', async (_req, res) => {
  const requests = await db.prepare(
    `SELECT id,lrn,name,surname,first_name,middle_name,name_extension,grade,section,
            rfid_uid,parent_name,parent_phone,consent,parent_email,email_consent,submitted_at
     FROM student_enrollment_requests
     WHERE status='pending'
     ORDER BY submitted_at,id`
  ).all();
  res.json(requests.map((request) => ({
    ...request,
    id: Number(request.id),
    display_name: displayStudentName(request),
  })));
});

app.post('/api/enrollment-requests/:id', async (req, res) => {
  const requestId = Number(req.params.id);
  if (!Number.isSafeInteger(requestId) || requestId < 1) {
    return res.status(400).json({ error: 'Invalid enrollment request' });
  }
  const action = req.body.action;
  if (action !== 'approve' && action !== 'reject') {
    return res.status(400).json({ error: 'Choose approve or reject' });
  }

  try {
    const outcome = await db.transaction(async () => {
      const request = await db.prepare(
        "SELECT * FROM student_enrollment_requests WHERE id=? AND status='pending'"
      ).get(requestId);
      if (!request) return { status: 404, error: 'Pending enrollment request not found' };

      if (action === 'reject') {
        await db.prepare(
          "UPDATE student_enrollment_requests SET status='rejected',reviewed_by=?,reviewed_at=? WHERE id=? AND status='pending'"
        ).run(req.auth.userId, nowManila().ts, requestId);
        return { status: 200, action };
      }

      const duplicateStudent = await db.prepare(
        `SELECT id FROM students
         WHERE lrn=? OR rfid_uid=? OR lower(name)=lower(?)
            OR (lower(trim(COALESCE(surname,'')))=lower(?)
              AND lower(trim(COALESCE(first_name,'')))=lower(?)
              AND lower(trim(COALESCE(middle_name,'')))=lower(?)
              AND lower(trim(COALESCE(name_extension,'')))=lower(?))
         LIMIT 1`
      ).get(
        request.lrn, request.rfid_uid, request.name, request.surname, request.first_name,
        request.middle_name || '', request.name_extension || ''
      );
      if (duplicateStudent) {
        return { status: 409, error: 'This LRN, name, or RFID is already assigned to an enrolled student' };
      }

      const student = await db.prepare(
        `INSERT INTO students(
           lrn,name,surname,first_name,middle_name,name_extension,grade,section,rfid_uid,
           parent_name,parent_phone,consent,parent_email,email_consent
         )
         VALUES(
           @lrn,@name,@surname,@first_name,@middle_name,@name_extension,@grade,@section,@rfid_uid,
           @parent_name,@parent_phone,@consent,@parent_email,@email_consent
         )
         RETURNING id`
      ).get({
        lrn: request.lrn,
        name: request.name,
        surname: request.surname,
        first_name: request.first_name,
        middle_name: request.middle_name,
        name_extension: request.name_extension,
        grade: request.grade,
        section: request.section,
        rfid_uid: request.rfid_uid,
        parent_name: request.parent_name,
        parent_phone: request.parent_phone,
        consent: request.consent,
        parent_email: request.parent_email,
        email_consent: request.email_consent,
      });
      await db.prepare(
        "UPDATE student_enrollment_requests SET status='approved',reviewed_by=?,reviewed_at=? WHERE id=? AND status='pending'"
      ).run(req.auth.userId, nowManila().ts, requestId);
      await db.prepare('DELETE FROM unknown_scans WHERE uid=?').run(request.rfid_uid);
      return { status: 200, action, student_id: Number(student.id) };
    });
    if (outcome.error) return res.status(outcome.status).json({ error: outcome.error });
    res.status(outcome.status).json({ ok: true, ...outcome });
  } catch (error) {
    if (error.code === '23505' || error.errcode === 1555 || error.errcode === 2067) {
      return res.status(409).json({ error: 'This LRN or RFID card is already assigned to another student' });
    }
    throw error;
  }
});

app.post('/api/students', async (req, res) => {
  const { s, error } = await readStudent(req.body);
  if (error) return res.status(400).json({ error });
  if (!isValidRfidUid(s.rfid_uid) || req.body.rfid_scanned !== true) {
    return res.status(400).json({ error: 'Scan a valid RFID card before adding a student' });
  }
  try {
    const r = await db
      .prepare(
        `INSERT INTO students(lrn,name,surname,first_name,middle_name,name_extension,grade,section,rfid_uid,parent_name,parent_phone,consent,parent_email,email_consent)
         VALUES(@lrn,@name,@surname,@first_name,@middle_name,@name_extension,@grade,@section,@rfid_uid,@parent_name,@parent_phone,@consent,@parent_email,@email_consent)
         RETURNING id`
      )
      .get(s);
    if (s.rfid_uid) await db.prepare('DELETE FROM unknown_scans WHERE uid=?').run(s.rfid_uid);
    res.json({
      id: Number(r.id),
      student_ref: null,
      student_key: encodeStudentRef(Number(r.id)),
    });
  } catch (e) {
    if (e.code !== '23505' && e.errcode !== 1555 && e.errcode !== 2067) throw e;
    res.status(400).json({ error: 'LRN or RFID card is already assigned to another student' });
  }
});

app.delete('/api/students', async (req, res) => {
  const { refs } = req.body;
  if (
    !Array.isArray(refs) ||
    refs.length === 0 ||
    refs.some((reference) => typeof reference !== 'string' || !decodeStudentRef(reference))
  ) {
    return res.status(400).json({ error: 'Select at least one valid student' });
  }

  const uniqueIds = [...new Set(refs.map(decodeStudentRef))];
  const removed = await db.transaction(async () => {
    let removed = 0;
    for (const id of uniqueIds) {
      removed += Number((await db.prepare('UPDATE students SET active=0, rfid_uid=NULL WHERE id=? AND active=1').run(id)).changes);
    }
    return removed;
  });

  res.json({ removed });
});

app.get('/api/students/:id', async (req, res) => {
  const id = decodeStudentRef(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid student reference' });
  const student = await db.prepare(
    `SELECT id,lrn,name,surname,first_name,middle_name,name_extension,grade,section,
            rfid_uid,parent_name,parent_phone,consent,parent_email,email_consent
     FROM students WHERE id=? AND active=1`
  ).get(id);
  if (!student) return res.status(404).json({ error: 'Student not found' });
  res.json({
    ...student,
    display_name: displayStudentName(student),
    full_name: fullStudentName(student),
  });
});

app.put('/api/students/:id', async (req, res) => {
  const id = decodeStudentRef(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid student reference' });
  const { s, error } = await readStudent(req.body);
  if (error) return res.status(400).json({ error });
  try {
    await db.prepare(
      `UPDATE students SET lrn=@lrn,name=@name,surname=@surname,first_name=@first_name,middle_name=@middle_name,name_extension=@name_extension,
       grade=@grade,section=@section,rfid_uid=@rfid_uid,
       parent_name=@parent_name,parent_phone=@parent_phone,consent=@consent,
       parent_email=@parent_email,email_consent=@email_consent WHERE id=@id`
    ).run({ ...s, id });
    if (s.rfid_uid) await db.prepare('DELETE FROM unknown_scans WHERE uid=?').run(s.rfid_uid);
    res.json({ ok: true });
  } catch (e) {
    if (e.code !== '23505' && e.errcode !== 1555 && e.errcode !== 2067) throw e;
    res.status(400).json({ error: 'LRN or RFID card is already assigned to another student' });
  }
});

// Deactivate (keeps attendance history) and free the card for reuse.
app.delete('/api/students/:id', async (req, res) => {
  const id = decodeStudentRef(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid student reference' });
  await db.prepare('UPDATE students SET active=0, rfid_uid=NULL WHERE id=?').run(id);
  res.json({ ok: true });
});

app.get('/api/unknown', async (req, res) =>
  res.json(await db.prepare('SELECT * FROM unknown_scans ORDER BY ts DESC LIMIT 5').all())
);

// ---------- live data ----------
let scanLogCleanupPromise = null;
let lastScanLogCleanupDate = '';
function millisecondsUntilManilaMidnight() {
  const { date } = nowManila();
  const nextDate = new Date(`${date}T00:00:00Z`);
  nextDate.setUTCDate(nextDate.getUTCDate() + 1);
  return Math.max(1, nextDate.getTime() - 8 * 60 * 60 * 1000 - Date.now());
}
async function cleanupExpiredScanLogs() {
  if (scanLogCleanupPromise) return scanLogCleanupPromise;
  const { date } = nowManila();
  if (lastScanLogCleanupDate === date) return;
  scanLogCleanupPromise = Promise.all([
    db.prepare('DELETE FROM scans WHERE date<?').run(date),
    db.prepare('DELETE FROM scan_attempts WHERE date<?').run(date),
  ]).then(() => { lastScanLogCleanupDate = date; });
  try {
    await scanLogCleanupPromise;
  } finally {
    scanLogCleanupPromise = null;
  }
}

app.get('/api/feed', async (req, res) => {
  await cleanupExpiredScanLogs();
  const requestedLimit = Math.floor(Number(req.query.limit)) || 25;
  const requestedOffset = Number(req.query.offset);
  const limit = Math.max(1, Math.min(requestedLimit, 100));
  const offset = Number.isSafeInteger(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
  const afternoonLateTime = await getSetting('afternoon_late_time');
  res.json(
    await db
      .prepare(
        `SELECT sc.id, sc.ts, sc.type, s.name, s.grade, s.section,
                CASE
                  WHEN sc.type='MORNING_IN' AND sc.ts=(a.date || 'T' || a.morning_in) THEN a.status
                  WHEN sc.type='AFTERNOON_IN' AND ?<>'' AND
                    CAST(substr(sc.ts,12,5) AS TEXT)>? THEN 'late'
                  ELSE 'present'
                END AS status
         FROM scans sc
         JOIN students s ON s.id=sc.student_id
         LEFT JOIN attendance a ON a.student_id=sc.student_id AND a.date=sc.date
         ORDER BY sc.ts DESC, sc.id DESC LIMIT ? OFFSET ?`
      )
      .all(afternoonLateTime, afternoonLateTime, limit, offset)
  );
});

app.get('/api/scan-attempts', async (req, res) => {
  await cleanupExpiredScanLogs();
  const requestedLimit = Math.floor(Number(req.query.limit)) || 25;
  const requestedOffset = Number(req.query.offset);
  const limit = Math.max(1, Math.min(requestedLimit, 100));
  const offset = Number.isSafeInteger(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
  res.json(await db.prepare(
    `SELECT a.id,a.ts,a.date,a.code,a.message,a.expected_type,s.name,s.grade,s.section
     FROM scan_attempts a
     LEFT JOIN students s ON s.id=a.student_id
     ORDER BY a.ts DESC,a.id DESC LIMIT ? OFFSET ?`
  ).all(limit, offset));
});

app.delete('/api/feed', async (req, res) => {
  const [scans, attempts] = await Promise.all([
    db.prepare('DELETE FROM scans').run(),
    db.prepare('DELETE FROM scan_attempts').run(),
  ]);
  res.json({ ok: true, deleted: Number(scans.changes) + Number(attempts.changes) });
});

app.get('/api/today', async (req, res) => {
  const { date } = nowManila();
  const students = await db.prepare('SELECT id, grade, section FROM students WHERE active=1').all();
  const attendanceRows = await db.prepare('SELECT * FROM attendance WHERE date=?').all(date);
  const att = new Map(attendanceRows.map((a) => [a.student_id, a]));
  const blank = () => ({ enrolled: 0, present: 0, late: 0, halfDay: 0, notIn: 0, inCampus: 0 });
  const total = blank();
  const byClass = {};
  const current = nowManila();
  const morningEnd = await getSetting('morning_end_time');
  const afternoonEnd = await getSetting('afternoon_end_time');
  const afternoonLate = await getSetting('afternoon_late_time');
  for (const s of students) {
    const key = `${s.grade}::${s.section}`;
    const c = (byClass[key] = byClass[key] || { grade: s.grade, section: s.section, ...blank() });
    const a = att.get(s.id);
    for (const t of [total, c]) {
      t.enrolled++;
      if (!a) t.notIn++;
      else {
        if (a.status === 'half_day') t.halfDay++;
        else {
          const late = a.status === 'late' ||
            (a.afternoon_in && afternoonLate && isAfterTime(a.afternoon_in, afternoonLate));
          if (late) t.late++;
          else t.present++;
        }
      }
      const inMorning = morningEnd && current.time < morningEnd;
      const inAfternoon = morningEnd && afternoonEnd && current.time >= morningEnd && current.time < afternoonEnd;
      if (a && ((inMorning && a.morning_in && !a.morning_out) ||
          (inAfternoon && a.afternoon_in && !a.afternoon_out))) t.inCampus++;
    }
  }
  res.json({
    date,
    schoolDay: await isSchoolDay(date),
    total,
    classes: Object.values(byClass).sort((a, b) => a.grade - b.grade || a.section.localeCompare(b.section)),
  });
});

app.get('/api/analytics-heatmap', async (req, res) => {
  const month = String(req.query.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return res.status(400).json({ error: 'Month must use YYYY-MM format' });
  }
  const cls = req.query.cls ? parseClass(req.query.cls) : null;

  const [year, monthNumber] = month.split('-').map(Number);
  const monthStart = `${month}-01`;
  const monthEnd = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  const daysInMonth = Number(monthEnd.slice(-2));
  const today = nowManila().date;

  const [students, attendanceRows, holidayRows, morningLateTime, afternoonLateTime] = await Promise.all([
    db.prepare(
      `SELECT id, lrn, name, surname, first_name, middle_name, name_extension, grade, section
       FROM students WHERE active=1
       ${cls ? 'AND grade=? AND section=?' : ''}
       ORDER BY grade, section, name`
    ).all(...(cls ? [cls.grade, cls.section] : [])),
    db.prepare(
      `SELECT a.student_id, a.date, a.morning_in, a.time_in, a.afternoon_in
       FROM attendance a
       JOIN students s ON s.id = a.student_id AND s.active=1
       WHERE a.date BETWEEN ? AND ?
       ${cls ? 'AND s.grade=? AND s.section=?' : ''}`
    ).all(...(cls ? [monthStart, monthEnd, cls.grade, cls.section] : [monthStart, monthEnd])),
    db.prepare('SELECT date FROM holidays WHERE date BETWEEN ? AND ?').all(monthStart, monthEnd),
    getSetting('morning_late_time').then((v) => v || getSetting('late_time')),
    getSetting('afternoon_late_time'),
  ]);

  const holidays = new Set(holidayRows.map((r) => r.date));

  // Build a lookup: student_id -> date -> attendance row
  const attMap = new Map();
  for (const row of attendanceRows) {
    if (!attMap.has(row.student_id)) attMap.set(row.student_id, new Map());
    attMap.get(row.student_id).set(row.date, row);
  }

  // Determine school days
  const schoolDays = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const date = `${month}-${String(d).padStart(2, '0')}`;
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (dow !== 0 && dow !== 6 && !holidays.has(date)) schoolDays.push(date);
  }

  // Build per-student rows (up to 30 students)
  const studentRows = students.slice(0, 30).map((s, index) => {
    const sAtt = attMap.get(s.id) || new Map();
    const days = {};
    for (let d = 1; d <= daysInMonth; d++) {
      const date = `${month}-${String(d).padStart(2, '0')}`;
      const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
      if (dow === 0 || dow === 6) { days[d] = 'weekend'; continue; }
      if (holidays.has(date)) { days[d] = 'holiday'; continue; }
      if (date > today) { days[d] = 'future'; continue; }
      const att = sAtt.get(date);
      const timeIn = att && (att.morning_in || att.time_in);
      if (!timeIn && att && att.afternoon_in) { days[d] = 'half_day'; continue; }
      if (!timeIn) { days[d] = 'absent'; continue; }
      if (isAfterTime(timeIn, morningLateTime)) { days[d] = 'late'; continue; }
      days[d] = 'present';
    }
    return {
      index: index + 1,
      id: s.id,
      display_name: displayStudentName(s),
      grade: s.grade,
      section: s.section,
      days,
    };
  });

  res.json({
    month,
    days_in_month: daysInMonth,
    school_days: schoolDays,
    students: studentRows,
  });
});

// Per-student monthly summary (up to 30 students) – for line chart
app.get('/api/analytics-monthly', async (req, res) => {
  const month = String(req.query.month || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    return res.status(400).json({ error: 'Month must use YYYY-MM format' });
  }
  const cls = req.query.cls ? parseClass(req.query.cls) : null;

  const [year, monthNumber] = month.split('-').map(Number);
  const monthStart = `${month}-01`;
  const monthEnd = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  const daysInMonth = Number(monthEnd.slice(-2));
  const today = nowManila().date;

  const [students, attendanceRows, holidayRows, morningLateTime, afternoonLateTime] = await Promise.all([
    db.prepare(
      `SELECT s.id, s.lrn, s.name, s.surname, s.first_name, s.middle_name, s.name_extension, s.grade, s.section
       FROM students s
       WHERE (s.active=1 OR EXISTS (
         SELECT 1 FROM attendance historical
         WHERE historical.student_id=s.id AND historical.date BETWEEN ? AND ?
       ))
       ${cls ? 'AND s.grade=? AND s.section=?' : ''}
       ORDER BY s.grade, s.section, s.name LIMIT 30`
    ).all(...(cls ? [monthStart, monthEnd, cls.grade, cls.section] : [monthStart, monthEnd])),
    db.prepare(
      `SELECT a.student_id, a.date, a.morning_in, a.time_in, a.afternoon_in
       FROM attendance a
       JOIN students s ON s.id = a.student_id
       WHERE a.date BETWEEN ? AND ?
       ${cls ? 'AND s.grade=? AND s.section=?' : ''}`
    ).all(...(cls ? [monthStart, monthEnd, cls.grade, cls.section] : [monthStart, monthEnd])),
    db.prepare('SELECT date FROM holidays WHERE date BETWEEN ? AND ?').all(monthStart, monthEnd),
    getSetting('morning_late_time').then((v) => v || getSetting('late_time')),
    getSetting('afternoon_late_time'),
  ]);

  const holidays = new Set(holidayRows.map((r) => r.date));

  // Build attendance lookup: student_id -> date -> row
  const attMap = new Map();
  for (const row of attendanceRows) {
    if (!attMap.has(row.student_id)) attMap.set(row.student_id, new Map());
    attMap.get(row.student_id).set(row.date, row);
  }

  // Count school days that have already passed this month
  let totalSchoolDays = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const date = `${month}-${String(d).padStart(2, '0')}`;
    if (date > today) break;
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    if (dow !== 0 && dow !== 6 && !holidays.has(date)) totalSchoolDays++;
  }

  const monthTotals = { present: 0, late: 0, half_day: 0, absent: 0 };
  const studentSummaries = students.map((s, index) => {
    const sAtt = attMap.get(s.id) || new Map();
    let present = 0, late = 0, half_day = 0, absent = 0;
    const days = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const date = `${month}-${String(d).padStart(2, '0')}`;
      if (date > today) break;
      const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
      if (dow === 0 || dow === 6 || holidays.has(date)) continue;
      const att = sAtt.get(date);
      const timeIn = att && (att.morning_in || att.time_in);
      let status;
      if (!timeIn && att && att.afternoon_in) { half_day++; status = 'half_day'; }
      else if (!timeIn) { absent++; status = 'absent'; }
      else if (isAfterTime(timeIn, morningLateTime)) { late++; status = 'late'; }
      else { present++; status = 'present'; }
      days.push({ day: d, status });
    }
    monthTotals.present += present;
    monthTotals.late += late;
    monthTotals.half_day += half_day;
    monthTotals.absent += absent;
    return {
      index: index + 1,
      display_name: displayStudentName(s),
      grade: s.grade,
      section: s.section,
      present,
      late,
      half_day,
      absent,
      days,
    };
  });

  res.json({
    month,
    total_school_days: totalSchoolDays,
    totals: monthTotals,
    students: studentSummaries,
  });
});

// Months that already hold attendance records, newest first. Analytics are
// scoped to one month at a time, so this drives the "past months" picker.
app.get('/api/analytics-months', async (req, res) => {
  const rows = await db.prepare(
    'SELECT DISTINCT SUBSTR(date, 1, 7) AS month FROM attendance ORDER BY month DESC'
  ).all();
  res.json({ months: rows.map((row) => row.month).filter(Boolean) });
});

app.get('/api/weekly-absences', async (req, res) => {
  const today = nowManila().date;
  const currentMonday = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
  const startDate = addDays(currentMonday, -7 * 7);
  const endDate = addDays(today, -1);
  const [activeStudents, attendanceRows, holidays, morningLateTime, afternoonLateTime] = await Promise.all([
    db.prepare('SELECT COUNT(*) AS count FROM students WHERE active=1').get(),
    db.prepare(
      `SELECT a.student_id,a.date,a.morning_in,a.time_in,a.afternoon_in
       FROM attendance a
       JOIN students s ON s.id=a.student_id AND s.active=1
       WHERE a.date BETWEEN ? AND ?`
    ).all(startDate, endDate),
    holidaySet(),
    getSetting('morning_late_time').then((value) => value || getSetting('late_time')),
    getSetting('afternoon_late_time'),
  ]);
  const dailyTotals = new Map();
  for (const row of attendanceRows) {
    const timeIn = row.morning_in || row.time_in;
    if (!timeIn && !row.afternoon_in) continue;
    const totals = dailyTotals.get(row.date) || { attended: 0, onTime: 0, late: 0 };
    totals.attended++;
    if (timeIn) {
      const lateMorning = isAfterTime(timeIn, morningLateTime);
      const lateAfternoon = row.afternoon_in && afternoonLateTime &&
        isAfterTime(row.afternoon_in, afternoonLateTime);
      if (lateMorning || lateAfternoon) totals.late++;
      else totals.onTime++;
    }
    dailyTotals.set(row.date, totals);
  }
  const weeks = [];
  for (let week = 0; week < 8; week++) {
    const weekStart = addDays(startDate, week * 7);
    const totals = { absent_student_days: 0, on_time_student_days: 0, late_student_days: 0 };
    for (let day = 0; day < 5; day++) {
      const date = addDays(weekStart, day);
      if (date <= endDate && !holidays.has(date)) {
        const daily = dailyTotals.get(date) || { attended: 0, onTime: 0, late: 0 };
        totals.absent_student_days += Math.max(0, Number(activeStudents.count) - daily.attended);
        totals.on_time_student_days += daily.onTime;
        totals.late_student_days += daily.late;
      }
    }
    weeks.push({
      week_start: weekStart,
      week_end: addDays(weekStart, 6),
      ...totals,
    });
  }
  res.json({ weeks });
});

function parseClass(cls) {
  if (!cls) return null;
  const [grade, section] = String(cls).split('::');
  return { grade: parseInt(grade, 10), section };
}

app.get('/api/attendance', async (req, res) => {
  const date = req.query.date || nowManila().date;
  const c = parseClass(req.query.cls);
  const rows = await db
    .prepare(
      `SELECT s.id, s.lrn, s.name, s.surname, s.first_name, s.middle_name, s.name_extension,
              s.grade, s.section, a.time_in, a.time_out,
              a.morning_in,a.morning_out,a.afternoon_in,a.afternoon_out
       FROM students s
       LEFT JOIN attendance a ON a.student_id=s.id AND a.date=?
       WHERE s.active=1 ${c ? 'AND s.grade=? AND s.section=?' : ''}
       ORDER BY s.grade, s.section, s.name`
    )
    .all(...(c ? [date, c.grade, c.section] : [date]));
  const legacyLateTime = await getSetting('late_time');
  const morningLateTime = await getSetting('morning_late_time') || legacyLateTime;
  const afternoonLateTime = await getSetting('afternoon_late_time');
  const attendanceRows = rows.map((row) => ({
    ...row,
    student_ref: null,
    student_key: encodeStudentRef(row.id),
    display_name: displayStudentName(row),
    full_name: fullStudentName(row),
    status: row.morning_in
      ? (isAfterTime(row.morning_in, morningLateTime) ? 'late' : 'present')
      : row.afternoon_in ? 'half day' : 'absent',
    morning_status: row.morning_in
      ? (isAfterTime(row.morning_in, morningLateTime) ? 'late' : 'present')
      : 'absent',
    afternoon_status: row.afternoon_in
      ? (afternoonLateTime && isAfterTime(row.afternoon_in, afternoonLateTime) ? 'late' : 'present')
      : 'not recorded',
  }));
  res.json({ date, schoolDay: await isSchoolDay(date), rows: attendanceRows });
});

app.get('/api/students/:id/attendance', async (req, res) => {
  const id = decodeStudentRef(req.params.id);
  const month = String(req.query.month || '');
  if (!id) return res.status(400).json({ error: 'Invalid student reference' });
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return res.status(400).json({ error: 'Month must use YYYY-MM format' });

  const student = await db.prepare(
    'SELECT id,lrn,name,surname,first_name,middle_name,name_extension,grade,section FROM students WHERE id=? AND active=1'
  ).get(id);
  if (!student) return res.status(404).json({ error: 'Student not found' });
  student.full_name = fullStudentName(student);
  student.display_name = displayStudentName(student);

  const [year, monthNumber] = month.split('-').map(Number);
  const monthStart = `${month}-01`;
  const monthEnd = new Date(Date.UTC(year, monthNumber, 0)).toISOString().slice(0, 10);
  const today = nowManila().date;
  const attendanceRows = await db.prepare(
    'SELECT date,time_in,time_out,morning_in,morning_out,afternoon_in,afternoon_out FROM attendance WHERE student_id=? AND date BETWEEN ? AND ?'
  )
    .all(id, monthStart, monthEnd);
  const attendance = new Map(attendanceRows.map((row) => [row.date, row]));
  const holidayRows = await db.prepare('SELECT date FROM holidays WHERE date BETWEEN ? AND ?')
    .all(monthStart, monthEnd);
  const holidays = new Set(holidayRows.map((row) => row.date));
  const cutoff = await getSetting('morning_late_time') || await getSetting('late_time');
  const totals = { present: 0, late: 0, half_day: 0, absent: 0 };
  const days = [];

  for (let day = 1; day <= Number(monthEnd.slice(-2)); day++) {
    const date = `${month}-${String(day).padStart(2, '0')}`;
    let status;
    if (!await isSchoolDay(date, holidays)) status = 'no class';
    else if (date > today) status = 'upcoming';
    else {
      const dayAttendance = attendance.get(date);
      const timeIn = dayAttendance && (dayAttendance.morning_in || dayAttendance.time_in);
      if (!timeIn && dayAttendance && dayAttendance.afternoon_in) status = 'half day';
      else if (!timeIn) status = 'absent';
      else status = isAfterTime(timeIn, cutoff) ? 'late' : 'present';
      totals[status === 'half day' ? 'half_day' : status]++;
    }
    const dayAttendance = attendance.get(date) || {};
    days.push({
      date,
      weekday: new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }),
      status,
      morning_in: dayAttendance.morning_in || dayAttendance.time_in || null,
      morning_out: dayAttendance.morning_out || dayAttendance.time_out || null,
      afternoon_in: dayAttendance.afternoon_in || null,
      afternoon_out: dayAttendance.afternoon_out || null,
    });
  }

  res.json({ student, month, totals, days });
});

// ---------- actions ----------
app.post('/api/notify-absent', async (req, res) => {
  const { date } = nowManila();
  if (!await isSchoolDay(date)) return res.status(400).json({ error: 'Today is not a school day' });
  res.json(await sendAbsentNotices(date));
});

app.get('/api/notifications', async (req, res) =>
  res.json(
    (await db
      .prepare(
        `SELECT n.*, s.name FROM notifications n LEFT JOIN students s ON s.id=n.student_id
         ORDER BY n.id DESC LIMIT 200`
      )
      .all()).map(({ student_id, ...notification }) => notification)
  )
);

app.delete('/api/notifications', async (req, res) => {
  const result = await db.prepare('DELETE FROM notifications').run();
  res.json({ ok: true, deleted: Number(result.changes) });
});

// ---------- early warning ----------
function requestedRiskMonth(req, res) {
  const currentMonth = nowManila().date.slice(0, 7);
  const month = String(req.query.month || currentMonth);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month > currentMonth) {
    res.status(400).json({ error: 'Month must be a valid YYYY-MM not later than the current month' });
    return null;
  }
  return month;
}

app.get('/api/risk', async (req, res) => {
  const month = requestedRiskMonth(req, res);
  if (!month) return;
  const report = await computeRisk(month);
  res.json({
    ...report,
    rows: report.rows.map(({ student_id, lrn, parent_name, parent_phone, ...row }) => row),
  });
});
app.get('/api/export/risk.csv', async (req, res) => {
  const month = requestedRiskMonth(req, res);
  if (!month) return;
  const report = await computeRisk(month);
  const rows = [
    [`Early warning - ${month} (${report.days} school days)`],
    ['Level', 'Score', 'LRN', 'Name', 'Grade', 'Section', 'Absences', 'Lates', 'Consecutive absences', 'Attendance %', 'Why flagged', 'Suggested action', 'Parent', 'Phone'],
  ];
  for (const r of report.rows.filter((x) => x.level !== 'low'))
    rows.push([r.level.toUpperCase(), r.score, r.lrn, r.name, r.grade, r.section, r.absences, r.lates, r.streak, r.attendance_rate, r.reasons.join('; '), r.action, r.parent_name, r.parent_phone]);
  sendCsv(res, `early-warning-${month}.csv`, rows);
});

// ---------- SF2-style monthly export ----------
// Layout inspired by DepEd School Form 2 (daily attendance). Review before official use.
app.get('/api/export/sf2.csv', async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : nowManila().date.slice(0, 7);
  const c = parseClass(req.query.cls);
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const days = await schoolDaysBetween(`${month}-01`, `${month}-${String(last).padStart(2, '0')}`);
  const sectionName = c ? String(c.section) : '';
  const students = await db
    .prepare(
      `SELECT * FROM students WHERE active=1 ${c ? 'AND grade=? AND section=?' : ''}
       ORDER BY grade,section,surname,first_name,middle_name,name`
    )
    .all(...(c ? [c.grade, c.section] : []));
  const att = new Map();
  for (const a of await db
    .prepare('SELECT student_id, date, status FROM attendance WHERE date LIKE ?')
    .all(month + '-%'))
    att.set(a.student_id + '|' + a.date, a.status);

  const today = nowManila().date;
  const rows = [
    [`Monthly student attendance - ${month}`],
    ['Section', c ? `Grade ${c.grade} - ${sectionName}` : 'All grades and sections'],
    ['Attendance key', 'Blank = present', 'L = late', 'H = half day (morning absent, afternoon present)', 'x = absent', 'Future dates are blank'],
    [
      'No.',
      'LRN',
      'Student name (surname, first, middle, extension)',
      'Grade',
      'Section',
      ...days.map((date) => {
        const day = new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', {
          weekday: 'short',
          timeZone: 'UTC',
        });
        return `${date.slice(8)} (${day})`;
      }),
      'Days attended (half day = 0.5)',
      'Days late',
      'Days absent (half day = 0.5)',
      'Half days',
    ],
  ];
  for (const [index, s] of students.entries()) {
    let present = 0, late = 0, absent = 0, halfDays = 0;
    const cells = days.map((d) => {
      if (d > today) return '';
      const st = att.get(s.id + '|' + d);
      if (!st) { absent++; return 'x'; }
      if (st === 'half_day') { present += 0.5; absent += 0.5; halfDays++; return 'H'; }
      present++;
      if (st === 'late') { late++; return 'L'; }
      return '';
    });
    rows.push([index + 1, s.lrn, fullStudentName(s), s.grade, s.section, ...cells, present, late, absent, halfDays]);
  }
  sendCsv(res, `sf2-${month}.csv`, rows);
});

// ---------- static dashboard ----------
app.get('/students/:id', (req, res, next) => {
  if (!/^[A-Za-z0-9_-]+$/.test(req.params.id)) return next();
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.use(express.static(path.join(__dirname, 'public'), {
  dotfiles: 'deny',
  index: 'index.html',
  maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0,
}));

app.use((req, res) => {
  if (req.path === '/api' || req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API endpoint not found' });
  }
  res.status(404).type('text/plain').send('Not Found');
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);

  const status = Number(error.status || error.statusCode);
  const clientError = status >= 400 && status < 500;
  if (!clientError) {
    console.error('Request failed', {
      method: req.method,
      path: req.path,
      error: error.name || 'Error',
      code: error.code,
    });
  }

  const responseStatus = clientError ? status : 500;
  if (req.path === '/api' || req.path.startsWith('/api/')) {
    const message = error.type === 'entity.parse.failed'
      ? 'Invalid JSON request'
      : error.type === 'entity.too.large'
        ? 'Request body too large'
        : clientError ? 'Invalid request' : 'Internal server error';
    return res.status(responseStatus).json({ error: message });
  }
  res.status(responseStatus).type('text/plain').send(
    clientError ? 'Invalid request' : 'Internal server error'
  );
});

if (require.main === module) {
  appReady.then(() => {
    const scheduleScanCleanup = () => {
      const scanCleanupTimer = setTimeout(() => {
        cleanupExpiredScanLogs()
          .catch((error) => console.error('Failed to clean up expired scans:', error))
          .finally(scheduleScanCleanup);
      }, millisecondsUntilManilaMidnight());
      scanCleanupTimer.unref();
    };
    cleanupExpiredScanLogs()
      .catch((error) => console.error('Failed to clean up expired scans:', error))
      .finally(scheduleScanCleanup);
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`RFID attendance running on http://localhost:${PORT}`);
    });
  }).catch((error) => {
    console.error('Failed to initialize the database:', error);
    process.exitCode = 1;
  });
}

module.exports = { app, appReady };
