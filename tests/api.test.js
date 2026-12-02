const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.PORT = '3001';
process.env.DB_PATH = path.join(__dirname, '..', 'data', 'leadflow-test.db');
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';

const { app, resetDatabase } = require('../src/app');

async function getCsrfToken(agent) {
  const response = await agent.get('/api/csrf-token');
  assert.equal(response.status, 200);
  return response.body.csrfToken;
}

async function registerUser({ name, email, password }) {
  const agent = request.agent(app);
  const csrfToken = await getCsrfToken(agent);
  const response = await agent
    .post('/api/auth/register')
    .set('X-CSRF-Token', csrfToken)
    .send({ name, email, password });
  return { agent, response };
}

test.beforeEach(async () => {
  await resetDatabase();
});

test('GET /api/dashboard requires authentication', async () => {
  const response = await request(app).get('/api/dashboard');
  assert.equal(response.status, 401);
});

test('GET /api/dashboard returns organization-scoped lead and task metrics', async () => {
  const user = await registerUser({ name: 'Metrics User', email: 'metrics@example.com', password: 'StrongPass123' });
  const csrfToken = await getCsrfToken(user.agent);

  const leadResponse = await user.agent
    .post('/api/leads')
    .set('X-CSRF-Token', csrfToken)
    .send({
      name: 'Won Lead',
      company: 'Closed Company',
      email: 'won@example.com',
      source: 'Website',
      status: 'Won',
      notes: 'Closed deal.'
    });

  await user.agent
    .post('/api/tasks')
    .set('X-CSRF-Token', csrfToken)
    .send({
      lead_id: leadResponse.body.id,
      title: 'Past due task',
      due_date: '2020-01-01',
      completed: false
    });

  const response = await user.agent.get('/api/dashboard');
  assert.equal(response.status, 200);
  assert.equal(response.body.totalLeads, 1);
  assert.equal(response.body.wonLeads, 1);
  assert.equal(response.body.pendingFollowUps, 0);
  assert.equal(response.body.overdueTasks, 1);
});

test('POST /api/leads requires authentication', async () => {
  const response = await request(app)
    .post('/api/leads')
    .send({
      name: 'Jordan Lee',
      company: 'BluePeak Studio',
      email: 'jordan@bluepeak.example',
      source: 'Website',
      status: 'New'
    });

  assert.equal(response.status, 401);
});

test('POST /api/tasks requires authentication', async () => {
  const response = await request(app)
    .post('/api/tasks')
    .send({
      lead_id: 1,
      title: 'Send follow-up',
      due_date: '2026-11-12',
      completed: false
    });

  assert.equal(response.status, 401);
});

test('POST /api/auth/register creates a new account', async () => {
  const { response } = await registerUser({
    name: 'Sam Rivera',
    email: 'sam@example.com',
    password: 'StrongPass123'
  });

  assert.equal(response.status, 201);
  assert.equal(response.body.user.email, 'sam@example.com');
  assert.equal(response.body.user.role, 'owner');
});

test('POST /api/auth/login authenticates an existing account and rejects invalid passwords', async () => {
  await registerUser({
    name: 'Alex Chen',
    email: 'alex@example.com',
    password: 'StrongPass123'
  });

  const agent = request.agent(app);
  const csrfToken = await getCsrfToken(agent);
  const validLogin = await agent
    .post('/api/auth/login')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: 'alex@example.com',
      password: 'StrongPass123'
    });

  assert.equal(validLogin.status, 200);
  assert.equal(validLogin.body.user.email, 'alex@example.com');

  const invalidLogin = await agent
    .post('/api/auth/login')
    .set('X-CSRF-Token', csrfToken)
    .send({
      email: 'alex@example.com',
      password: 'wrongpassword'
    });

  assert.equal(invalidLogin.status, 401);
});

test('GET /api/admin/users returns only organization-scoped members', async () => {
  const alpha = await registerUser({ name: 'Alpha User', email: 'alpha@example.com', password: 'StrongPass123' });
  const beta = await registerUser({ name: 'Beta User', email: 'beta@example.com', password: 'StrongPass123' });

  const alphaUsers = await alpha.agent.get('/api/admin/users');
  assert.equal(alphaUsers.status, 200);
  assert.equal(alphaUsers.body.users.length, 1);
  assert.equal(alphaUsers.body.users[0].email, 'alpha@example.com');

  const betaUsers = await beta.agent.get('/api/admin/users');
  assert.equal(betaUsers.status, 200);
  assert.equal(betaUsers.body.users.length, 1);
  assert.equal(betaUsers.body.users[0].email, 'beta@example.com');
});

test('Organization isolation prevents cross-organization lead access', async () => {
  const alpha = await registerUser({ name: 'Alpha Org', email: 'alpha-org@example.com', password: 'StrongPass123' });
  const beta = await registerUser({ name: 'Beta Org', email: 'beta-org@example.com', password: 'StrongPass123' });

  const alphaToken = await getCsrfToken(alpha.agent);
  const betaToken = await getCsrfToken(beta.agent);

  const alphaLead = await alpha.agent
    .post('/api/leads')
    .set('X-CSRF-Token', alphaToken)
    .send({
      name: 'Alpha Lead',
      company: 'Alpha Company',
      source: 'Website',
      status: 'New',
      email: 'alpha-lead@example.com'
    });

  const betaLead = await beta.agent
    .post('/api/leads')
    .set('X-CSRF-Token', betaToken)
    .send({
      name: 'Beta Lead',
      company: 'Beta Company',
      source: 'Referral',
      status: 'Qualified',
      email: 'beta-lead@example.com'
    });

  const alphaList = await alpha.agent.get('/api/leads');
  assert.equal(alphaList.status, 200);
  assert.deepEqual(alphaList.body.map((lead) => lead.id), [alphaLead.body.id]);

  const betaList = await beta.agent.get('/api/leads');
  assert.equal(betaList.status, 200);
  assert.deepEqual(betaList.body.map((lead) => lead.id), [betaLead.body.id]);

  const otherLeadAccess = await alpha.agent.get(`/api/leads/${betaLead.body.id}`);
  assert.equal(otherLeadAccess.status, 404);

  const crossUpdate = await alpha.agent
    .put(`/api/leads/${betaLead.body.id}`)
    .set('X-CSRF-Token', alphaToken)
    .send({ status: 'Won' });
  assert.equal(crossUpdate.status, 404);

  const crossDelete = await alpha.agent
    .delete(`/api/leads/${betaLead.body.id}`)
    .set('X-CSRF-Token', alphaToken);
  assert.equal(crossDelete.status, 404);
});

test('GET /api/leads supports filtering for the authenticated organization', async () => {
  const user = await registerUser({ name: 'Taylor Gray', email: 'taylor@example.com', password: 'StrongPass123' });
  const csrfToken = await getCsrfToken(user.agent);

  await user.agent
    .post('/api/leads')
    .set('X-CSRF-Token', csrfToken)
    .send({
      name: 'Taylor Gray',
      company: 'Oak & Pine',
      email: 'taylor@oakpine.example',
      source: 'Referral',
      status: 'Qualified',
      notes: 'Needs a proposal.'
    });

  const response = await user.agent.get('/api/leads').query({ status: 'Qualified' });
  assert.equal(response.status, 200);
  assert.ok(response.body.some((lead) => lead.name === 'Taylor Gray'));
});

test('POST /api/leads rejects malformed email addresses', async () => {
  const user = await registerUser({ name: 'Morgan Price', email: 'morgan@example.com', password: 'StrongPass123' });
  const csrfToken = await getCsrfToken(user.agent);

  const response = await user.agent
    .post('/api/leads')
    .set('X-CSRF-Token', csrfToken)
    .send({
      name: 'Morgan Price',
      company: 'Silverline',
      email: 'not-an-email',
      source: 'Website',
      status: 'New'
    });

  assert.equal(response.status, 400);
  assert.match(response.body.message, /Email/);
});

test('State-changing requests are rejected without a valid CSRF token', async () => {
  const user = await registerUser({ name: 'Casey Ward', email: 'casey@example.com', password: 'StrongPass123' });
  const lead = {
    name: 'Casey Ward',
    company: 'Northwind',
    source: 'Website',
    status: 'New'
  };

  const missingToken = await user.agent.post('/api/leads').send(lead);
  assert.equal(missingToken.status, 403);
  assert.match(missingToken.body.message, /CSRF/);

  const wrongToken = await user.agent
    .post('/api/leads')
    .set('X-CSRF-Token', 'not-the-real-token')
    .send(lead);
  assert.equal(wrongToken.status, 403);

  const leads = await user.agent.get('/api/leads');
  assert.equal(leads.body.length, 0);
});

test('The token returned at login is accepted for state-changing requests', async () => {
  await registerUser({ name: 'Riley Quinn', email: 'riley@example.com', password: 'StrongPass123' });

  const agent = request.agent(app);
  const login = await agent
    .post('/api/auth/login')
    .send({ email: 'riley@example.com', password: 'StrongPass123' });
  assert.equal(login.status, 200);
  assert.ok(login.body.csrfToken);

  const created = await agent
    .post('/api/leads')
    .set('X-CSRF-Token', login.body.csrfToken)
    .send({ name: 'Riley Quinn', company: 'Harbor Co', source: 'Referral', status: 'New' });
  assert.equal(created.status, 201);
});

const sampleLead = { name: 'Consent Lead', company: 'Consent Co', source: 'Website', status: 'New' };

async function createLeadVia(user, body) {
  const csrfToken = await getCsrfToken(user.agent);
  return user.agent.post('/api/leads').set('X-CSRF-Token', csrfToken).send(body);
}

test('text_consent is stored as 1 when true and 0 when missing', async () => {
  const user = await registerUser({ name: 'Consent User', email: 'consent@example.com', password: 'StrongPass123' });
  const yes = await createLeadVia(user, { ...sampleLead, text_consent: true });
  assert.equal(yes.status, 201);
  assert.equal(yes.body.text_consent, 1);
  const no = await createLeadVia(user, sampleLead);
  assert.equal(no.status, 201);
  assert.equal(no.body.text_consent, 0);
  const loose = await createLeadVia(user, { ...sampleLead, text_consent: 'yes' });
  assert.equal(loose.body.text_consent, 0);
  const onValue = await createLeadVia(user, { ...sampleLead, text_consent: 'on' });
  assert.equal(onValue.body.text_consent, 1);
});

test('PUT persists text_consent and leaves it alone when omitted', async () => {
  const user = await registerUser({ name: 'Edit User', email: 'edit@example.com', password: 'StrongPass123' });
  const created = await createLeadVia(user, { ...sampleLead, text_consent: true });
  const csrfToken = await getCsrfToken(user.agent);
  const renamed = await user.agent.put(`/api/leads/${created.body.id}`).set('X-CSRF-Token', csrfToken).send({ name: 'Renamed' });
  assert.equal(renamed.body.text_consent, 1);
  const revoked = await user.agent.put(`/api/leads/${created.body.id}`).set('X-CSRF-Token', csrfToken).send({ text_consent: false });
  assert.equal(revoked.body.text_consent, 0);
});

test('re-sending a lead as returned by the API keeps its text consent', async () => {
  const user = await registerUser({ name: 'Status User', email: 'status@example.com', password: 'StrongPass123' });
  const created = await createLeadVia(user, { ...sampleLead, text_consent: true });
  assert.equal(created.body.text_consent, 1);
  const csrfToken = await getCsrfToken(user.agent);
  // The dashboard's "Update status" button sends the whole lead back, where text_consent is the number 1.
  const updated = await user.agent
    .put(`/api/leads/${created.body.id}`)
    .set('X-CSRF-Token', csrfToken)
    .send({ ...created.body, status: 'Contacted' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.status, 'Contacted');
  assert.equal(updated.body.text_consent, 1);
});

test('creating a lead still returns 201 when HQ_WEBHOOK_URL points at a closed port', async () => {
  const net = require('node:net');
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  const names = ['HQ_WEBHOOK_URL', 'HQ_WEBHOOK_KEY'];
  const saved = names.map((n) => process.env[n]);
  process.env.HQ_WEBHOOK_URL = `http://127.0.0.1:${port}/api/leads`;
  process.env.HQ_WEBHOOK_KEY = 'test-key';
  try {
    const user = await registerUser({ name: 'Hook User', email: 'hook@example.com', password: 'StrongPass123' });
    const response = await createLeadVia(user, sampleLead);
    assert.equal(response.status, 201);
  } finally {
    names.forEach((n, i) => { if (saved[i] === undefined) delete process.env[n]; else process.env[n] = saved[i]; });
  }
});

test('POST /api/leads notifies HQ, honours HQ_WEBHOOK_ORG_ID, and not on edit', async () => {
  const http = require('node:http');
  const hits = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { hits.push(JSON.parse(body)); res.writeHead(200); res.end('{}'); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const names = ['HQ_WEBHOOK_URL', 'HQ_WEBHOOK_KEY', 'HQ_WEBHOOK_ORG_ID'];
  const saved = names.map((n) => process.env[n]);
  process.env.HQ_WEBHOOK_URL = `http://127.0.0.1:${server.address().port}/api/leads`;
  process.env.HQ_WEBHOOK_KEY = 'test-key';
  delete process.env.HQ_WEBHOOK_ORG_ID;
  const waitFor = async (n) => {
    for (let i = 0; i < 100 && hits.length < n; i += 1) await new Promise((r) => setTimeout(r, 20));
  };
  try {
    const a = await registerUser({ name: 'Org A', email: 'orga@example.com', password: 'StrongPass123' });
    const b = await registerUser({ name: 'Org B', email: 'orgb@example.com', password: 'StrongPass123' });
    const meA = await a.agent.get('/api/auth/me');
    const orgA = meA.body.user.organization_id;
    assert.ok(orgA);

    const created = await createLeadVia(a, { ...sampleLead, text_consent: true });
    await waitFor(1);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].text_consent, true);
    assert.equal(hits[0].leadflow_id, created.body.id);

    await createLeadVia(b, sampleLead);
    await waitFor(2);
    assert.equal(hits.length, 2, 'unset org filter sends every org');

    process.env.HQ_WEBHOOK_ORG_ID = String(orgA);
    await createLeadVia(b, sampleLead);
    await createLeadVia(a, sampleLead);
    await waitFor(3);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(hits.length, 3, 'only the configured org is sent');

    const csrf = await getCsrfToken(a.agent);
    await a.agent.put(`/api/leads/${created.body.id}`).set('X-CSRF-Token', csrf).send({ name: 'Edited' });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(hits.length, 3, 'edits send nothing');
  } finally {
    names.forEach((n, i) => { if (saved[i] === undefined) delete process.env[n]; else process.env[n] = saved[i]; });
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
