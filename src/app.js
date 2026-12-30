require('dotenv').config();

const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const session = require('express-session');
const path = require('path');
const { db } = require('./db');
const { notifyHq } = require('./hq-webhook');
const { createEnginesRouter, getEngineStats, queueSiteForWonLead } = require('./engines');
const { createOutreachRouter } = require('./outreach');
const { createMissedCallsRouter } = require('./missed-calls');

// The lead is already saved by the time this runs, so a failure here must not turn the
// response into an error (the client would retry and create a duplicate lead).
async function queueSiteForWonLeadSafely(lead) {
  try {
    await queueSiteForWonLead(lead);
  } catch (error) {
    console.warn(`Could not queue a website for won lead ${lead && lead.id}: ${error.message}`);
  }
}

const {
  initializeDatabase,
  getDashboardStats,
  getLeads,
  createLead,
  getLeadById,
  updateLead,
  deleteLead,
  getTasks,
  getTaskById,
  createTask,
  updateTask,
  deleteTask,
  getUserByEmail,
  getUserById,
  createUser,
  createOrganization,
  recordWorkflowEvent,
  getWorkflowEvents,
  all,
  resetDatabase
} = require('./db');

const app = express();
const LEAD_STATUSES = ['New', 'Contacted', 'Qualified', 'Won', 'Lost'];
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SALT_ROUNDS = 12;
const SESSION_SECRET = process.env.SESSION_SECRET;
const PUBLIC_API_PATHS = new Set(['/api/health', '/api/csrf-token', '/api/auth/register', '/api/auth/login']);

class SqliteSessionStore extends session.Store {
  constructor(sqliteDb) {
    super();
    this.sqliteDb = sqliteDb;
  }

  async get(sid, callback) {
    this.sqliteDb.get('SELECT data, expires_at FROM sessions WHERE sid = ?', [sid], (error, row) => {
      if (error) {
        callback(error);
        return;
      }
      if (!row) {
        callback(null, null);
        return;
      }
      if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
        this.destroy(sid, () => callback(null, null));
        return;
      }
      try {
        callback(null, JSON.parse(row.data));
      } catch (decodeError) {
        callback(decodeError);
      }
    });
  }

  set(sid, sessionData, callback) {
    const payload = JSON.stringify(sessionData);
    const expiresAt = sessionData.cookie && sessionData.cookie.expires
      ? new Date(sessionData.cookie.expires).toISOString()
      : null;
    this.sqliteDb.run(
      `INSERT INTO sessions (sid, data, expires_at, updated_at)
       VALUES (?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(sid)
       DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at, updated_at = CURRENT_TIMESTAMP`,
      [sid, payload, expiresAt],
      (error) => callback(error || null)
    );
  }

  destroy(sid, callback) {
    this.sqliteDb.run('DELETE FROM sessions WHERE sid = ?', [sid], (error) => callback(error || null));
  }

  touch(sid, sessionData, callback) {
    this.set(sid, sessionData, callback);
  }
}

if (!SESSION_SECRET && process.env.NODE_ENV !== 'test') {
  throw new Error('SESSION_SECRET environment variable is required. Add it to your .env file before starting the app.');
}

function sanitizeUser(user) {
  if (!user) {
    return null;
  }

  const { password_hash, ...safeUser } = user;
  return safeUser;
}

function createCsrfToken() {
  return crypto.randomBytes(32).toString('hex');
}

function ensureSessionToken(req) {
  if (!req.session.csrfToken) {
    req.session.csrfToken = createCsrfToken();
  }

  return req.session.csrfToken;
}

function parsePositiveInteger(value, label) {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return parsed;
}

function normalizeString(value) {
  if (value === undefined || value === null) {
    return value;
  }
  return String(value).trim();
}

function requireAuth(req, res, next) {
  if (!req.session || !req.session.user) {
    return res.status(401).json({ message: 'Authentication required.' });
  }
  return next();
}

function requireRole(role) {
  return (req, res, next) => {
    if (!req.session || !req.session.user) {
      return res.status(401).json({ message: 'Authentication required.' });
    }

    if (req.session.user.role !== role && req.session.user.role !== 'owner' && req.session.user.role !== 'admin') {
      return res.status(403).json({ message: 'You do not have access to this resource.' });
    }
    return next();
  };
}

function csrfProtection(req, res, next) {
  if (
    ['GET', 'HEAD', 'OPTIONS'].includes(req.method)
    || PUBLIC_API_PATHS.has(req.path)
    || req.path === '/api/auth/logout'
  ) {
    return next();
  }

  if (!req.session || !req.session.user) {
    return next();
  }

  const clientToken = req.headers['x-csrf-token'];
  const expectedToken = ensureSessionToken(req);

  if (!clientToken || clientToken !== expectedToken) {
    return res.status(403).json({ message: 'CSRF token missing or invalid.' });
  }

  return next();
}

function normalizeLeadInput(data = {}) {
  const normalized = {};
  const allowedFields = ['name', 'company', 'email', 'phone', 'source', 'status', 'notes'];

  for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(data, field)) {
      let value = data[field];
      if (value === null || value === undefined) {
        normalized[field] = value;
        continue;
      }
      normalized[field] = typeof value === 'string' ? value.trim() : value;
    }
  }

  if (Object.prototype.hasOwnProperty.call(data, 'text_consent')) {
    // true (JSON), 'on' (HTML form) and 1 (the stored value, sent back unchanged) all mean consent.
    const consent = data.text_consent;
    normalized.text_consent = consent === true || consent === 'on' || consent === 1 ? 1 : 0;
  }

  return normalized;
}

function normalizeTaskInput(data = {}) {
  const normalized = {};
  const allowedFields = ['lead_id', 'title', 'due_date', 'completed'];

  for (const field of allowedFields) {
    if (Object.prototype.hasOwnProperty.call(data, field)) {
      let value = data[field];
      if (value === null || value === undefined) {
        normalized[field] = value;
        continue;
      }
      normalized[field] = typeof value === 'string' ? value.trim() : value;
    }
  }

  return normalized;
}

function validateLead(data, { allowPartial = false } = {}) {
  const payload = normalizeLeadInput(data || {});

  if (!allowPartial) {
    if (!payload.name || !String(payload.name).trim()) return { error: 'Lead name is required.' };
    if (!payload.company || !String(payload.company).trim()) return { error: 'Company is required.' };
    if (!payload.source || !String(payload.source).trim()) return { error: 'Lead source is required.' };
    if (!payload.status || !LEAD_STATUSES.includes(payload.status)) {
      return { error: 'Status must be one of New, Contacted, Qualified, Won, or Lost.' };
    }
  }

  if (payload.name !== undefined && !String(payload.name).trim()) {
    return { error: 'Lead name cannot be empty.' };
  }
  if (payload.company !== undefined && !String(payload.company).trim()) {
    return { error: 'Company cannot be empty.' };
  }
  if (payload.source !== undefined && !String(payload.source).trim()) {
    return { error: 'Source cannot be empty.' };
  }
  if (payload.status !== undefined && payload.status !== null && !LEAD_STATUSES.includes(payload.status)) {
    return { error: 'Status must be one of New, Contacted, Qualified, Won, or Lost.' };
  }
  if (payload.email !== undefined && payload.email !== null && payload.email !== '' && !EMAIL_REGEX.test(String(payload.email).trim())) {
    return { error: 'Email must be a valid address.' };
  }
  if (payload.phone !== undefined && payload.phone !== null && payload.phone !== '') {
    const digitsOnly = String(payload.phone).replace(/[^0-9+()\-\s]/g, '');
    if (digitsOnly.length < 7 || digitsOnly.length > 20) {
      return { error: 'Phone number must be between 7 and 20 characters.' };
    }
  }

  return { normalized: payload };
}

function validateTask(data, { allowPartial = false } = {}) {
  const payload = normalizeTaskInput(data || {});

  if (!allowPartial) {
    if (!payload.lead_id || Number.isNaN(Number(payload.lead_id))) {
      return { error: 'A valid lead ID is required for the task.' };
    }
    if (!payload.title || !String(payload.title).trim()) {
      return { error: 'Task title is required.' };
    }
  }

  if (payload.lead_id !== undefined && payload.lead_id !== null && payload.lead_id !== '') {
    const leadId = Number(payload.lead_id);
    if (!Number.isInteger(leadId) || leadId <= 0) {
      return { error: 'Lead ID must be a positive integer.' };
    }
    payload.lead_id = leadId;
  }

  if (payload.title !== undefined && payload.title !== null && payload.title !== '') {
    const title = String(payload.title).trim();
    if (!title) {
      return { error: 'Task title cannot be empty.' };
    }
    payload.title = title;
  }

  if (payload.due_date !== undefined && payload.due_date !== null && payload.due_date !== '') {
    const dateValue = String(payload.due_date).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) {
      return { error: 'Due date must be a valid YYYY-MM-DD value.' };
    }
    const date = new Date(`${dateValue}T00:00:00`);
    if (Number.isNaN(date.getTime())) {
      return { error: 'Due date must be a valid calendar date.' };
    }
    payload.due_date = dateValue;
  }

  if (payload.completed !== undefined && payload.completed !== null) {
    if (typeof payload.completed === 'string') {
      const lower = payload.completed.toLowerCase();
      if (lower === 'true') payload.completed = true;
      else if (lower === 'false') payload.completed = false;
      else if (lower === '1') payload.completed = true;
      else if (lower === '0') payload.completed = false;
      else return { error: 'Task completion must be true or false.' };
    }
    if (typeof payload.completed !== 'boolean' && payload.completed !== 0 && payload.completed !== 1) {
      return { error: 'Task completion must be true or false.' };
    }
    payload.completed = Boolean(payload.completed);
  }

  return { normalized: payload };
}

function validateAuthInput(data) {
  const name = normalizeString(data.name);
  const email = normalizeString(data.email);
  const password = typeof data.password === 'string' ? data.password : '';

  if (!name || !email || !password) {
    throw new Error('Name, email, and password are required.');
  }

  if (!EMAIL_REGEX.test(email)) {
    throw new Error('Please provide a valid email address.');
  }

  if (password.length < 8) {
    throw new Error('Password must be at least 8 characters long.');
  }

  return { name, email, password };
}

app.disable('x-powered-by');
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));

app.use(cors({
  origin: (origin, callback) => {
    const allowedOrigin = !origin
      || origin === 'http://localhost:3000'
      || origin === 'http://localhost:3001'
      || /^http:\/\/localhost:\d+$/.test(origin)
      || /^http:\/\/127\.0\.0\.1:\d+$/.test(origin)
      || /^https?:\/\/.*\.githubpreview\.dev$/.test(origin);

    if (allowedOrigin) {
      callback(null, true);
      return;
    }

    callback(new Error('Origin not allowed by CORS policy.'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token']
}));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
});

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  // The API test suite signs up many users from one address, so it gets a higher ceiling.
  max: process.env.NODE_ENV === 'test' ? 500 : 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many authentication attempts. Please try again later.' }
});

app.use('/api', rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Too many requests. Please try again shortly.' }
}));

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false }));
app.use(session({
  name: 'leadflow.sid',
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  store: new SqliteSessionStore(db),
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 1000 * 60 * 60 * 12
  }
}));

app.use(csrfProtection);

app.use(express.static(path.join(__dirname, '..', 'public')));

app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'LeadFlow OS' });
});

app.get('/api/csrf-token', (req, res) => {
  const token = ensureSessionToken(req);
  return res.json({ csrfToken: token });
});

app.use('/api/auth', authLimiter);

app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, email, password } = validateAuthInput(req.body || {});
    const existingUser = await getUserByEmail(email);
    if (existingUser) {
      return res.status(409).json({ message: 'An account for this email already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
    const organizationName = `${name}'s Workspace`;
    const organizationId = await createOrganization(organizationName);
    const user = await createUser({ name, email, passwordHash, organizationId, role: 'owner' });
    await recordWorkflowEvent(organizationId, 'user_registered', { userId: user.id, email: user.email });

    req.session.regenerate((error) => {
      if (error) {
        return res.status(500).json({ message: 'Unable to create secure session.' });
      }

      req.session.user = sanitizeUser(user);
      req.session.csrfToken = createCsrfToken();
      req.session.save(() => {
        return res.status(201).json({
          message: 'Account created successfully.',
          user: req.session.user,
          csrfToken: req.session.csrfToken
        });
      });
    });
  } catch (error) {
    return res.status(400).json({ message: error.message || 'Registration failed.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const email = normalizeString(req.body && req.body.email);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (!EMAIL_REGEX.test(email) || password.length < 8) {
      return res.status(400).json({ message: 'Invalid email or password.' });
    }

    const user = await getUserByEmail(email);
    if (!user) {
      return res.status(401).json({ message: 'Invalid email or password.' });
    }

    const isValidPassword = await bcrypt.compare(password, user.password_hash);
    if (!isValidPassword) {
      return res.status(401).json({ message: 'Invalid email or password.' });
    }

    req.session.regenerate((error) => {
      if (error) {
        return res.status(500).json({ message: 'Unable to create secure session.' });
      }

      req.session.user = sanitizeUser(user);
      req.session.csrfToken = createCsrfToken();
      req.session.save(() => {
        return res.json({
          message: 'Login successful.',
          user: req.session.user,
          csrfToken: req.session.csrfToken
        });
      });
    });
  } catch (error) {
    return res.status(500).json({ message: 'Unable to log in.', error: error.message });
  }
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  req.session.destroy((error) => {
    if (error) {
      return res.status(500).json({ message: 'Unable to log out.' });
    }
    return res.json({ message: 'Logged out successfully.' });
  });
});

app.get('/api/auth/me', requireAuth, async (req, res) => {
  try {
    const user = await getUserById(req.session.user.id);
    if (!user) {
      return res.status(404).json({ message: 'User not found.' });
    }
    return res.json({ user: sanitizeUser(user) });
  } catch (error) {
    return res.status(500).json({ message: 'Unable to load user profile.' });
  }
});

app.get('/api/admin/users', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const rows = await all(
      'SELECT id, name, email, role, organization_id, created_at FROM users WHERE organization_id = ? ORDER BY created_at DESC',
      [req.session.user.organization_id]
    );
    return res.json({ users: rows });
  } catch (error) {
    return res.status(500).json({ message: 'Unable to load users.', error: error.message });
  }
});

app.get('/api/admin/workflow-events', requireAuth, requireRole('admin'), async (req, res) => {
  try {
    const events = await getWorkflowEvents({ organizationId: req.session.user.organization_id });
    return res.json({ events });
  } catch (error) {
    return res.status(500).json({ message: 'Unable to load workflow events.', error: error.message });
  }
});

app.get('/api/dashboard', requireAuth, async (req, res) => {
  try {
    const organizationId = req.session.user.organization_id;
    const stats = await getDashboardStats({ organizationId });
    const engines = await getEngineStats(organizationId);
    return res.json({ ...stats, ...engines });
  } catch (error) {
    return res.status(500).json({ message: 'Unable to load dashboard stats.', error: error.message });
  }
});

app.get('/api/leads', requireAuth, async (req, res) => {
  try {
    const leads = await getLeads({
      name: normalizeString(req.query.name),
      company: normalizeString(req.query.company),
      status: normalizeString(req.query.status),
      organizationId: req.session.user.organization_id
    });
    return res.json(leads);
  } catch (error) {
    return res.status(500).json({ message: 'Unable to load leads.', error: error.message });
  }
});

app.get('/api/leads/:id', requireAuth, async (req, res) => {
  try {
    const id = parsePositiveInteger(req.params.id, 'Lead ID');
    const lead = await getLeadById(id, req.session.user.organization_id);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found.' });
    }
    return res.json(lead);
  } catch (error) {
    return res.status(400).json({ message: error.message });
  }
});

app.post('/api/leads', requireAuth, async (req, res) => {
  try {
    const validation = validateLead(req.body);
    if (validation.error) {
      return res.status(400).json({ message: validation.error });
    }

    const lead = await createLead(validation.normalized, req.session.user.organization_id);

    // Best-effort: tell HQ about the new lead without delaying or failing the response.
    // HQ_WEBHOOK_ORG_ID (optional) limits this to a single organization's leads.
    const hqOrgId = process.env.HQ_WEBHOOK_ORG_ID;
    if (!hqOrgId || Number(hqOrgId) === Number(lead.organization_id)) {
      notifyHq(lead).catch(() => {});
    }

    await queueSiteForWonLeadSafely(lead);
    return res.status(201).json(lead);
  } catch (error) {
    return res.status(500).json({ message: 'Unable to create lead.', error: error.message });
  }
});

app.put('/api/leads/:id', requireAuth, async (req, res) => {
  try {
    const id = parsePositiveInteger(req.params.id, 'Lead ID');
    const lead = await getLeadById(id, req.session.user.organization_id);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found.' });
    }

    const validation = validateLead(req.body, { allowPartial: true });
    if (validation.error) {
      return res.status(400).json({ message: validation.error });
    }

    const updatedLead = await updateLead(id, validation.normalized, req.session.user.organization_id);
    if (lead.status !== 'Won') {
      await queueSiteForWonLeadSafely(updatedLead);
    }
    return res.json(updatedLead);
  } catch (error) {
    return res.status(error.message.includes('Lead ID') ? 400 : 500).json({
      message: error.message || 'Unable to update lead.'
    });
  }
});

app.delete('/api/leads/:id', requireAuth, async (req, res) => {
  try {
    const id = parsePositiveInteger(req.params.id, 'Lead ID');
    const lead = await getLeadById(id, req.session.user.organization_id);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found.' });
    }

    await deleteLead(id, req.session.user.organization_id);
    return res.json({ message: 'Lead deleted successfully.' });
  } catch (error) {
    return res.status(error.message.includes('Lead ID') ? 400 : 500).json({
      message: error.message || 'Unable to delete lead.'
    });
  }
});

app.get('/api/tasks', requireAuth, async (req, res) => {
  try {
    const tasks = await getTasks({
      leadId: req.query.leadId ? parsePositiveInteger(req.query.leadId, 'Lead ID') : null,
      organizationId: req.session.user.organization_id
    });
    return res.json(tasks);
  } catch (error) {
    return res.status(400).json({ message: error.message || 'Invalid filter data.' });
  }
});

app.post('/api/tasks', requireAuth, async (req, res) => {
  try {
    const validation = validateTask(req.body);
    if (validation.error) {
      return res.status(400).json({ message: validation.error });
    }

    const lead = await getLeadById(validation.normalized.lead_id, req.session.user.organization_id);
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found for the task.' });
    }

    const task = await createTask(validation.normalized, req.session.user.organization_id);
    return res.status(201).json(task);
  } catch (error) {
    return res.status(500).json({ message: 'Unable to create task.', error: error.message });
  }
});

app.put('/api/tasks/:id', requireAuth, async (req, res) => {
  try {
    const id = parsePositiveInteger(req.params.id, 'Task ID');
    const task = await getTaskById(id, req.session.user.organization_id);
    if (!task) {
      return res.status(404).json({ message: 'Task not found.' });
    }

    const validation = validateTask(req.body, { allowPartial: true });
    if (validation.error) {
      return res.status(400).json({ message: validation.error });
    }

    if (validation.normalized.lead_id !== undefined) {
      const lead = await getLeadById(validation.normalized.lead_id, req.session.user.organization_id);
      if (!lead) {
        return res.status(404).json({ message: 'Lead not found for the task.' });
      }
    }

    const updatedTask = await updateTask(id, validation.normalized, req.session.user.organization_id);
    return res.json(updatedTask);
  } catch (error) {
    return res.status(error.message.includes('Task ID') ? 400 : 500).json({
      message: error.message || 'Unable to update task.'
    });
  }
});

app.delete('/api/tasks/:id', requireAuth, async (req, res) => {
  try {
    const id = parsePositiveInteger(req.params.id, 'Task ID');
    const task = await getTaskById(id, req.session.user.organization_id);
    if (!task) {
      return res.status(404).json({ message: 'Task not found.' });
    }

    await deleteTask(id, req.session.user.organization_id);
    return res.json({ message: 'Task deleted successfully.' });
  } catch (error) {
    return res.status(error.message.includes('Task ID') ? 400 : 500).json({
      message: error.message || 'Unable to delete task.'
    });
  }
});

// Website Factory (/api/sites) and AI Engineering (/api/agent-runs).
app.use('/api', createEnginesRouter());

// HVAC Outreach (/api/outreach).
app.use('/api', createOutreachRouter());

// Missed Calls, test mode (/api/missed-calls).
app.use('/api', createMissedCallsRouter());

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ message: 'API endpoint not found.' });
  }
  return res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

app.use((error, req, res, next) => {
  if (req.path.startsWith('/api/')) {
    return res.status(500).json({
      message: 'Unexpected server error.',
      error: process.env.NODE_ENV === 'production' ? undefined : error.message
    });
  }
  return next(error);
});

async function startServer(port = 3000) {
  await initializeDatabase();
  return app.listen(port, () => {
    console.log(`LeadFlow OS running at http://localhost:${port}`);
  });
}

initializeDatabase().catch((error) => {
  console.error('Failed to initialize LeadFlow OS database:', error.message);
});

module.exports = {
  app,
  startServer,
  resetDatabase
};
