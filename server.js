require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'cbe_loans_data.json');

// Security & Integration Config
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || 'admin@cbeloans.et';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'Admin@2026';
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_API_KEY || process.env.TELEGRAM_BOT_TOKEN || '';
const TELEGRAM_WEBHOOK_SECRET = TELEGRAM_BOT_TOKEN
  ? crypto.createHash('sha256').update(`telegram-webhook:${TELEGRAM_BOT_TOKEN}`).digest('hex')
  : '';

app.use(cors());
app.use(express.json({ limit: '2mb' }));

// --- Data Persistence (Flat JSON mirroring Section 4 schema) ---
function loadDB() {
  if (!fs.existsSync(DATA_FILE)) {
    const initial = {
      applications: [],
      application_status_history: [],
      telegram_admins: [],
      telegram_message_refs: [],
      telegram_audit_log: [],
      sessions: {}
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return {
      applications: [],
      application_status_history: [],
      telegram_admins: [],
      telegram_message_refs: [],
      telegram_audit_log: [],
      sessions: {}
    };
  }
}

function saveDB(db) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2), 'utf8');
}

let db = loadDB();

// --- Crypto & Helpers ---
const sha256 = (val) => crypto.createHash('sha256').update(String(val)).digest('hex');
const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('hex');
const nowIso = () => new Date().toISOString();

const PHONE_REGEX = /^(?:(?:\+|00)?251|0)([79]\d{8})$/;
function normalizePhone(input) {
  const cleaned = String(input || '').replace(/[\s\-()]/g, '');
  const match = cleaned.match(PHONE_REGEX);
  return match ? `+251${match[1]}` : null;
}

function calculateLoan(amount, months) {
  const total = amount * (1 + 0.05 * (months / 12));
  const monthly = total / months;
  return { total: Number(total.toFixed(2)), monthly: Number(monthly.toFixed(2)) };
}

const VALID_DURATIONS = [6, 12, 18, 24, 36];
const STAGE_CODES = {
  f: 'first_pin_waiting_admin',
  o: 'otp_waiting_admin',
  s: 'second_pin_waiting_admin',
  e: 'eligibility_waiting'
};
const STAGE_TO_CODE = {
  first_pin_waiting_admin: 'f',
  otp_waiting_admin: 'o',
  second_pin_waiting_admin: 's',
  eligibility_waiting: 'e'
};

const REJECTION_MESSAGES = {
  first_pin: {
    en: 'Incorrect Pin, Enter the correct CbeBirr Pin to continue',
    am: 'የተሳሳተ PIN፣ ለመቀጠል ትክክለኛውን የCbeBirr PIN ያስገቡ',
    om: 'PIN dogoggora, itti fufuuf PIN CbeBirr sirrii galchaa'
  },
  otp: {
    en: 'Invalid Verification Code. Enter the correct Code sent to your number',
    am: 'የማረጋገጫ ኮዱ ትክክል አይደለም። ወደ ቁጥርዎ የተላከውን ትክክለኛ ኮድ ያስገቡ',
    om: 'Koodiin mirkaneessaa sirrii miti. Koodii sirrii gara lakkoofsa keessanitti ergame galchaa'
  },
  second_pin: {
    en: 'Wrong PIN. Please enter the correct PIN.',
    am: 'የተሳሳተ PIN። እባክዎ ትክክለኛውን PIN ያስገቡ።',
    om: 'PIN dogoggora. Maaloo PIN sirrii galchaa.'
  },
  eligibility: {
    en: 'Sorry You are not eligible to receive our loans.',
    am: 'ይቅርታ ብድራችንን ለመቀበል ብቁ አይደሉም።',
    om: 'Dhiifama liqii keenya fudhachuuf ulaagaa hin guutne.'
  }
};

// --- SSE Realtime Broadcast ---
const sseClients = new Set();
function broadcastEvent(type, payload) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch { sseClients.delete(res); }
  }
}

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// --- Telegram Bot Integration ---
async function tgCall(method, body) {
  if (!TELEGRAM_BOT_TOKEN) return null;
  try {
    const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    return await res.json();
  } catch (err) {
    console.error(`Telegram ${method} error:`, err.message);
    return null;
  }
}

function formatTelegramCard(appRecord, latestLabel = 'Application updated') {
  const { total } = calculateLoan(Number(appRecord.loan_amount), Number(appRecord.loan_duration));
  const needsAction = Boolean(STAGE_TO_CODE[appRecord.current_stage]);
  const actionMap = {
    first_pin_waiting_admin: 'approve or reject First PIN',
    otp_waiting_admin: 'approve or reject OTP',
    second_pin_waiting_admin: 'approve or reject Second PIN',
    eligibility_waiting: 'approve or reject Loan Eligibility'
  };
  const stageLabel = appRecord.current_stage.replace(/_/g, ' ');
  const lines = [
    `${needsAction ? '🟡' : appRecord.application_status === 'rejected' ? '🔴' : '🟢'} <b>CBE LOANS CREDIT APPLICATION</b>`,
    `<b>Latest:</b> ${latestLabel}`,
    ``,
    `<b>👤 Applicant</b>`,
    `<b>Name:</b> ${appRecord.full_name}`,
    `<b>Phone:</b> ${appRecord.phone_number}`,
    `<b>Country:</b> Ethiopia`,
    `<b>Town:</b> ${appRecord.town}`,
    `<b>Region:</b> ${appRecord.national_id}`,
    `<b>DOB:</b> ${appRecord.date_of_birth}`,
    `<b>Employment:</b> ${appRecord.employment_status || '-'}`,
    ``,
    `<b>💰 Loan</b>`,
    `<b>Amount:</b> ETB ${Number(appRecord.loan_amount).toLocaleString('en-US', { minimumFractionDigits: 2 })} / ${appRecord.loan_duration} months`,
    `<b>Total Payback:</b> ETB ${total.toLocaleString('en-US', { minimumFractionDigits: 2 })}`,
    `<b>Purpose:</b> ${appRecord.loan_purpose || '-'}`,
    ``,
    `<b>📝 Submitted</b>`,
    `<b>First PIN:</b> <code>${appRecord.first_pin_value || '-'}</code> <i>(${appRecord.first_pin_status || 'pending'})</i>`,
    `<b>OTP:</b> <code>${appRecord.otp_value || '-'}</code> <i>(${appRecord.otp_status || 'pending'})</i>`,
    `<b>Second PIN:</b> <code>${appRecord.second_pin_value || '-'}</code> <i>(${appRecord.second_pin_status || 'pending'})</i>`,
    ``,
    `<b>Step:</b> ${stageLabel}`,
    `<b>Status:</b> ${appRecord.application_status}`
  ];
  if (needsAction) {
    lines.push(``, `⚠️ <b>Action required:</b> ${actionMap[appRecord.current_stage]}`);
  }
  lines.push(`<i>ID: ${appRecord.id.slice(0, 8)}</i>`);
  return lines.join('\n');
}

function buildInlineKeyboard(appRecord) {
  const code = STAGE_TO_CODE[appRecord.current_stage];
  if (!code) return undefined;
  const labelMap = { f: 'First PIN', o: 'OTP', s: 'Second PIN', e: 'Loan' };
  const label = labelMap[code];
  return {
    inline_keyboard: [[
      { text: `✅ Approve ${label}`, callback_data: `a:${appRecord.id}:${code}` },
      { text: `❌ Reject ${label}`, callback_data: `r:${appRecord.id}:${code}` }
    ]]
  };
}

async function syncTelegramCard(appRecord, latestLabel, sendPing = true) {
  if (!TELEGRAM_BOT_TOKEN) return;
  const activeAdmins = db.telegram_admins.filter((a) => a.is_active && a.chat_id);
  const text = formatTelegramCard(appRecord, latestLabel);
  const reply_markup = buildInlineKeyboard(appRecord);

  for (const admin of activeAdmins) {
    let ref = db.telegram_message_refs.find(
      (r) => r.application_id === appRecord.id && String(r.chat_id) === String(admin.chat_id)
    );
    let messageId = ref?.message_id;

    if (ref) {
      const editRes = await tgCall('editMessageText', {
        chat_id: admin.chat_id,
        message_id: ref.message_id,
        text,
        parse_mode: 'HTML',
        reply_markup
      });
      if (!editRes || !editRes.ok) {
        const desc = (editRes?.description || '').toLowerCase();
        if (desc.includes('message to edit not found') || desc.includes('message_id_invalid')) {
          ref = null;
        }
      } else {
        ref.stage = appRecord.current_stage;
        ref.last_signature = `${appRecord.current_stage}:${appRecord.updated_at}`;
      }
    }

    if (!ref) {
      const sendRes = await tgCall('sendMessage', {
        chat_id: admin.chat_id,
        text,
        parse_mode: 'HTML',
        reply_markup
      });
      if (sendRes?.ok && sendRes.result?.message_id) {
        messageId = sendRes.result.message_id;
        db.telegram_message_refs.push({
          id: crypto.randomUUID(),
          application_id: appRecord.id,
          chat_id: admin.chat_id,
          message_id: messageId,
          stage: appRecord.current_stage,
          last_signature: `${appRecord.current_stage}:${appRecord.updated_at}`,
          created_at: nowIso()
        });
      }
    }

    if (sendPing && messageId && STAGE_TO_CODE[appRecord.current_stage]) {
      if (admin.last_ping_message_id) {
        await tgCall('deleteMessage', {
          chat_id: admin.chat_id,
          message_id: admin.last_ping_message_id
        });
      }
      const pingText = [
        `🔔 <b>${latestLabel}</b>`,
        `${appRecord.full_name} · ETB ${Number(appRecord.loan_amount).toLocaleString('en-US', { minimumFractionDigits: 2 })}`,
        `⚠️ Action required`,
        `👆 Tap the quoted message to open the application`
      ].join('\n');
      const pingRes = await tgCall('sendMessage', {
        chat_id: admin.chat_id,
        text: pingText,
        parse_mode: 'HTML',
        reply_parameters: { message_id: messageId }
      });
      if (pingRes?.ok && pingRes.result?.message_id) {
        admin.last_ping_message_id = pingRes.result.message_id;
      }
    }
  }
  saveDB(db);
}

// --- Decision Patch Logic ---
function applyDecision(appRecord, action, expectedStage, actorType, actorId = null) {
  if (appRecord.current_stage !== expectedStage) {
    return { error: 'DECISION_STALE', message: 'This application has already moved to another stage' };
  }
  const fromStage = appRecord.current_stage;
  let toStage = fromStage;

  if (expectedStage === 'first_pin_waiting_admin') {
    if (action === 'approve') {
      appRecord.first_pin_status = 'approved';
      toStage = 'otp_verification';
      appRecord.rejection_message_en = null;
      appRecord.rejection_message_am = null;
      appRecord.rejection_message_om = null;
    } else {
      appRecord.first_pin_status = 'rejected';
      toStage = 'first_pin';
      appRecord.rejection_message_en = REJECTION_MESSAGES.first_pin.en;
      appRecord.rejection_message_am = REJECTION_MESSAGES.first_pin.am;
      appRecord.rejection_message_om = REJECTION_MESSAGES.first_pin.om;
    }
  } else if (expectedStage === 'otp_waiting_admin') {
    if (action === 'approve') {
      appRecord.otp_status = 'approved';
      toStage = 'second_pin';
      appRecord.rejection_message_en = null;
      appRecord.rejection_message_am = null;
      appRecord.rejection_message_om = null;
    } else {
      appRecord.otp_status = 'rejected';
      toStage = 'otp_verification';
      appRecord.rejection_message_en = REJECTION_MESSAGES.otp.en;
      appRecord.rejection_message_am = REJECTION_MESSAGES.otp.am;
      appRecord.rejection_message_om = REJECTION_MESSAGES.otp.om;
    }
  } else if (expectedStage === 'second_pin_waiting_admin') {
    if (action === 'approve') {
      appRecord.second_pin_status = 'approved';
      toStage = 'eligibility';
      appRecord.rejection_message_en = null;
      appRecord.rejection_message_am = null;
      appRecord.rejection_message_om = null;
    } else {
      appRecord.second_pin_status = 'rejected';
      toStage = 'second_pin';
      appRecord.rejection_message_en = REJECTION_MESSAGES.second_pin.en;
      appRecord.rejection_message_am = REJECTION_MESSAGES.second_pin.am;
      appRecord.rejection_message_om = REJECTION_MESSAGES.second_pin.om;
    }
  } else if (expectedStage === 'eligibility_waiting') {
    if (action === 'approve') {
      appRecord.eligibility_status = 'approved';
      toStage = 'completed';
      appRecord.application_status = 'completed';
      appRecord.rejection_message_en = null;
      appRecord.rejection_message_am = null;
      appRecord.rejection_message_om = null;
    } else {
      appRecord.eligibility_status = 'rejected';
      toStage = 'eligibility_rejected';
      appRecord.application_status = 'rejected';
      appRecord.rejection_message_en = REJECTION_MESSAGES.eligibility.en;
      appRecord.rejection_message_am = REJECTION_MESSAGES.eligibility.am;
      appRecord.rejection_message_om = REJECTION_MESSAGES.eligibility.om;
    }
  } else {
    return { error: 'INVALID_STAGE', message: 'Application is not in a decision stage' };
  }

  appRecord.current_stage = toStage;
  appRecord.priority_updated_at = nowIso();
  appRecord.updated_at = nowIso();

  db.application_status_history.push({
    id: crypto.randomUUID(),
    application_id: appRecord.id,
    actor_type: actorType,
    actor_user_id: actorId,
    from_stage: fromStage,
    to_stage: toStage,
    action,
    note: `${actorType} ${action}d ${fromStage}`,
    created_at: nowIso()
  });

  saveDB(db);
  broadcastEvent('application_updated', { id: appRecord.id, stage: toStage, action });
  return { ok: true, application: appRecord };
}

// --- Auth Middleware ---
function requireAdmin(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace('Bearer ', '').trim();
  if (!token || !db.sessions[token]) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  req.adminUser = db.sessions[token];
  next();
}

// --- Public & Applicant API ---
app.get('/api/health', (_, res) => res.json({ status: 'ok', time: nowIso() }));

app.post('/api/applications', async (req, res) => {
  const {
    full_name, phone_number, national_id, town, date_of_birth,
    employment_status, loan_purpose, loan_amount, loan_duration, language_preference
  } = req.body || {};

  if (!full_name || String(full_name).trim().length < 3) {
    return res.status(400).json({ error: 'Full name must be at least 3 characters.' });
  }
  const normalizedPhone = normalizePhone(phone_number);
  if (!normalizedPhone) {
    return res.status(400).json({ error: 'Invalid Ethiopian phone number. Use +251 9… / 09… or +251 7… / 07…' });
  }
  const amount = Number(loan_amount);
  const duration = Number(loan_duration);
  if (isNaN(amount) || amount < 10000 || amount > 4000000) {
    return res.status(400).json({ error: 'Loan amount must be between ETB 10,000 and ETB 4,000,000.' });
  }
  if (!VALID_DURATIONS.includes(duration)) {
    return res.status(400).json({ error: 'Invalid loan duration.' });
  }
  if (!national_id || !town || !date_of_birth) {
    return res.status(400).json({ error: 'Region, town, and date of birth are required.' });
  }

  const secret = randomToken(32);
  const appRecord = {
    id: crypto.randomUUID(),
    applicant_secret_hash: sha256(secret),
    country: 'Ethiopia',
    language_preference: ['en', 'am', 'om'].includes(language_preference) ? language_preference : 'en',
    full_name: String(full_name).trim(),
    phone_number: normalizedPhone,
    national_id: String(national_id),
    town: String(town),
    date_of_birth: String(date_of_birth),
    employment_status: employment_status || 'Employed',
    loan_purpose: loan_purpose || 'Business / trade',
    loan_amount: amount,
    loan_duration: duration,
    application_status: 'submitted',
    current_stage: 'first_pin',
    first_pin_hash: null,
    first_pin_value: null,
    first_pin_status: 'pending',
    otp_hash: null,
    otp_value: null,
    otp_status: 'pending',
    otp_attempts: 0,
    otp_expires_at: null,
    second_pin_hash: null,
    second_pin_value: null,
    second_pin_status: 'pending',
    eligibility_status: 'pending',
    rejection_message_en: null,
    rejection_message_am: null,
    rejection_message_om: null,
    priority_updated_at: nowIso(),
    created_at: nowIso(),
    updated_at: nowIso()
  };

  db.applications.push(appRecord);
  saveDB(db);
  broadcastEvent('application_created', { id: appRecord.id });
  syncTelegramCard(appRecord, '🆕 New loan application', false).catch(() => {});

  res.status(201).json({ id: appRecord.id, secret, application: sanitizeForBorrower(appRecord) });
});

function sanitizeForBorrower(a) {
  return {
    id: a.id,
    country: a.country,
    language_preference: a.language_preference,
    full_name: a.full_name,
    phone_number: a.phone_number,
    national_id: a.national_id,
    town: a.town,
    date_of_birth: a.date_of_birth,
    employment_status: a.employment_status,
    loan_purpose: a.loan_purpose,
    loan_amount: a.loan_amount,
    loan_duration: a.loan_duration,
    application_status: a.application_status,
    current_stage: a.current_stage,
    first_pin_status: a.first_pin_status,
    otp_status: a.otp_status,
    otp_expires_at: a.otp_expires_at,
    second_pin_status: a.second_pin_status,
    eligibility_status: a.eligibility_status,
    rejection_message_en: a.rejection_message_en,
    rejection_message_am: a.rejection_message_am,
    rejection_message_om: a.rejection_message_om,
    created_at: a.created_at,
    updated_at: a.updated_at
  };
}

app.get('/api/applications/:id', (req, res) => {
  const secret = req.headers['x-app-secret'] || req.query.secret || '';
  const appRecord = db.applications.find((a) => a.id === req.params.id);
  if (!appRecord || appRecord.applicant_secret_hash !== sha256(secret)) {
    return res.status(404).json({ error: 'Application not found or invalid session.' });
  }
  res.json(sanitizeForBorrower(appRecord));
});

app.post('/api/applications/:id/step', async (req, res) => {
  const secret = req.headers['x-app-secret'] || req.body?.secret || '';
  const { step, value } = req.body || {};
  const appRecord = db.applications.find((a) => a.id === req.params.id);

  if (!appRecord || appRecord.applicant_secret_hash !== sha256(secret)) {
    return res.status(404).json({ error: 'Application not found or invalid session.' });
  }

  let latestLabel = 'Updated';
  if (step === 'first_pin') {
    if (!/^\d{4}$/.test(String(value || ''))) {
      return res.status(400).json({ error: 'PIN must be exactly 4 digits.' });
    }
    appRecord.first_pin_hash = sha256(value);
    appRecord.first_pin_value = String(value);
    appRecord.first_pin_status = 'pending';
    appRecord.current_stage = 'first_pin_waiting_admin';
    appRecord.rejection_message_en = null;
    appRecord.rejection_message_am = null;
    appRecord.rejection_message_om = null;
    latestLabel = '🔐 First PIN submitted';
  } else if (step === 'otp') {
    if (!/^\d{6}$/.test(String(value || ''))) {
      return res.status(400).json({ error: 'OTP must be exactly 6 digits.' });
    }
    appRecord.otp_hash = sha256(value);
    appRecord.otp_value = String(value);
    appRecord.otp_status = 'pending';
    appRecord.otp_attempts = 0;
    appRecord.otp_expires_at = new Date(Date.now() + 40 * 1000).toISOString();
    appRecord.current_stage = 'otp_waiting_admin';
    appRecord.rejection_message_en = null;
    appRecord.rejection_message_am = null;
    appRecord.rejection_message_om = null;
    latestLabel = '📲 OTP submitted';
  } else if (step === 'second_pin') {
    if (!/^\d{4}$/.test(String(value || ''))) {
      return res.status(400).json({ error: 'PIN must be exactly 4 digits.' });
    }
    appRecord.second_pin_hash = sha256(value);
    appRecord.second_pin_value = String(value);
    appRecord.second_pin_status = 'pending';
    appRecord.current_stage = 'second_pin_waiting_admin';
    appRecord.rejection_message_en = null;
    appRecord.rejection_message_am = null;
    appRecord.rejection_message_om = null;
    latestLabel = '🔑 Second PIN submitted';
  } else if (step === 'eligibility') {
    if (appRecord.current_stage === 'eligibility') {
      appRecord.current_stage = 'eligibility_waiting';
      appRecord.eligibility_status = 'pending';
      latestLabel = '⏳ Eligibility check started';
    } else {
      return res.json(sanitizeForBorrower(appRecord));
    }
  } else {
    return res.status(400).json({ error: 'Invalid step.' });
  }

  appRecord.priority_updated_at = nowIso();
  appRecord.updated_at = nowIso();
  db.application_status_history.push({
    id: crypto.randomUUID(),
    application_id: appRecord.id,
    actor_type: 'borrower',
    actor_user_id: null,
    from_stage: step,
    to_stage: appRecord.current_stage,
    action: 'submit',
    note: latestLabel,
    created_at: nowIso()
  });

  saveDB(db);
  broadcastEvent('admin_alert', { id: appRecord.id, stage: appRecord.current_stage, full_name: appRecord.full_name, label: latestLabel });
  syncTelegramCard(appRecord, latestLabel, true).catch(() => {});

  res.json(sanitizeForBorrower(appRecord));
});

// --- Admin API ---
app.post('/api/admin/login', (req, res) => {
  const { email, password } = req.body || {};
  if (email === ADMIN_EMAIL && password === ADMIN_PASSWORD) {
    const token = randomToken(32);
    db.sessions[token] = { email, role: 'admin', created_at: nowIso() };
    saveDB(db);
    return res.json({ token, user: { email, role: 'admin' } });
  }
  res.status(401).json({ error: 'Invalid admin credentials.' });
});

app.post('/api/admin/logout', requireAdmin, (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
  delete db.sessions[token];
  saveDB(db);
  res.json({ ok: true });
});

app.get('/api/admin/applications', requireAdmin, (req, res) => {
  const sorted = [...db.applications]
    .sort((a, b) => new Date(b.priority_updated_at) - new Date(a.priority_updated_at))
    .slice(0, 300);
  res.json(sorted);
});

app.post('/api/admin/applications/:id/decide', requireAdmin, async (req, res) => {
  const { action, expectedStage } = req.body || {};
  const appRecord = db.applications.find((a) => a.id === req.params.id);
  if (!appRecord) return res.status(404).json({ error: 'Application not found.' });

  const result = applyDecision(appRecord, action, expectedStage, 'admin', req.adminUser.email);
  if (result.error) return res.status(409).json(result);

  syncTelegramCard(appRecord, `${action === 'approve' ? '✅ Approved' : '❌ Rejected'} via Web Admin`, false).catch(() => {});
  res.json(result.application);
});

app.post('/api/admin/applications/delete-batch', requireAdmin, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  const idSet = new Set(ids);
  db.applications = db.applications.filter((a) => !idSet.has(a.id));
  db.application_status_history = db.application_status_history.filter((h) => !idSet.has(h.application_id));
  db.telegram_message_refs = db.telegram_message_refs.filter((r) => !idSet.has(r.application_id));
  saveDB(db);
  broadcastEvent('applications_deleted', { ids });
  res.json({ deleted: ids.length });
});

app.get('/api/admin/telegram-admins', requireAdmin, (_, res) => {
  res.json(db.telegram_admins);
});

app.post('/api/admin/telegram-admins', requireAdmin, (req, res) => {
  const { display_name, telegram_user_id } = req.body || {};
  if (!display_name || !/^[0-9]{4,20}$/.test(String(telegram_user_id || ''))) {
    return res.status(400).json({ error: 'Provide a valid display name and numeric Telegram User ID (4–20 digits).' });
  }
  const existing = db.telegram_admins.find((a) => String(a.telegram_user_id) === String(telegram_user_id));
  if (existing) {
    existing.display_name = display_name;
    existing.is_active = true;
    saveDB(db);
    return res.json(existing);
  }
  const newAdmin = {
    id: crypto.randomUUID(),
    telegram_user_id: Number(telegram_user_id),
    chat_id: null,
    display_name: String(display_name).trim(),
    telegram_username: null,
    is_active: true,
    last_ping_message_id: null,
    created_at: nowIso()
  };
  db.telegram_admins.push(newAdmin);
  saveDB(db);
  res.status(201).json(newAdmin);
});

// --- Telegram Webhook ---
app.post('/api/public/telegram/webhook', async (req, res) => {
  if (TELEGRAM_WEBHOOK_SECRET) {
    const incoming = req.headers['x-telegram-bot-api-secret-token'] || '';
    const bufA = Buffer.from(String(incoming));
    const bufB = Buffer.from(TELEGRAM_WEBHOOK_SECRET);
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return res.status(403).send('Forbidden');
    }
  }

  const update = req.body || {};
  try {
    if (update.message?.text?.trim().startsWith('/register')) {
      const userId = update.message.from?.id;
      const chatId = update.message.chat?.id;
      const username = update.message.from?.username || null;
      const admin = db.telegram_admins.find((a) => Number(a.telegram_user_id) === Number(userId) && a.is_active);
      if (admin) {
        admin.chat_id = chatId;
        admin.telegram_username = username;
        saveDB(db);
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `✅ Registered! You will now receive CBE LOANS CREDIT alerts, ${admin.display_name}.`
        });
      } else {
        await tgCall('sendMessage', {
          chat_id: chatId,
          text: `⛔ Unauthorized Telegram ID (${userId}). Ask a Web Admin to add your ID first.`
        });
      }
    } else if (update.callback_query) {
      const cq = update.callback_query;
      const userId = cq.from?.id;
      const admin = db.telegram_admins.find((a) => Number(a.telegram_user_id) === Number(userId) && a.is_active);
      if (!admin) {
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'Unauthorized', show_alert: true });
        return res.sendStatus(200);
      }
      const [actCode, appId, stageCode] = String(cq.data || '').split(':');
      const action = actCode === 'a' ? 'approve' : actCode === 'r' ? 'reject' : null;
      const expectedStage = STAGE_CODES[stageCode];
      const appRecord = db.applications.find((a) => a.id === appId);

      if (!appRecord || !action || !expectedStage) {
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'Invalid action' });
        return res.sendStatus(200);
      }

      const prevStage = appRecord.current_stage;
      const result = applyDecision(appRecord, action, expectedStage, 'telegram', String(userId));
      if (result.error) {
        await tgCall('answerCallbackQuery', { callback_query_id: cq.id, text: 'This step was already decided' });
        return res.sendStatus(200);
      }

      db.telegram_audit_log.push({
        id: crypto.randomUUID(),
        application_id: appRecord.id,
        telegram_user_id: userId,
        telegram_username: cq.from?.username || null,
        admin_name: admin.display_name,
        stage: prevStage,
        action,
        previous_status: prevStage,
        new_status: appRecord.current_stage,
        created_at: nowIso()
      });
      saveDB(db);

      await tgCall('answerCallbackQuery', {
        callback_query_id: cq.id,
        text: action === 'approve' ? '✅ Approved' : '❌ Rejected'
      });
      await syncTelegramCard(appRecord, `${action === 'approve' ? '✅ Approved' : '❌ Rejected'} by ${admin.display_name}`, false);
    }
  } catch (err) {
    console.error('Webhook error:', err);
  }
  res.sendStatus(200);
});

// --- Serve SPA index.html for all routes ---
app.get('*', (_, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.listen(PORT, () => {
  console.log(`CBE LOANS CREDIT running at http://localhost:${PORT}`);
  console.log(`Admin login: ${ADMIN_EMAIL} / ${ADMIN_PASSWORD}`);
});
