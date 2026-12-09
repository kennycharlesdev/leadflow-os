const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const path = require('path');

process.env.NODE_ENV = 'test';
// Its own database: node --test runs test files in parallel, and each file resets its database.
process.env.DB_PATH = path.join(__dirname, '..', 'data', 'leadflow-engines-test.db');
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';

const { app, resetDatabase } = require('../src/app');

async function signUp(email) {
  const agent = request.agent(app);
  const response = await agent
    .post('/api/auth/register')
    .send({ name: 'Engine Tester', email, password: 'StrongPass123' });
  assert.equal(response.status, 201);
  return { agent, csrf: response.body.csrfToken };
}

function post(user, url, body) {
  return user.agent.post(url).set('X-CSRF-Token', user.csrf).send(body);
}

function put(user, url, body) {
  return user.agent.put(url).set('X-CSRF-Token', user.csrf).send(body);
}

test.beforeEach(async () => {
  await resetDatabase();
});

test('site and agent-run routes require authentication', async () => {
  for (const url of ['/api/sites', '/api/agent-runs']) {
    const response = await request(app).get(url);
    assert.equal(response.status, 401, url);
  }
});

test('unknown API paths still return 404, signed in or not', async () => {
  const response = await request(app).get('/api/does-not-exist');
  assert.equal(response.status, 404);
});

test('creating a site needs a CSRF token', async () => {
  const user = await signUp('csrf-site@example.com');
  const response = await user.agent.post('/api/sites').send({ name: 'No Token Co' });
  assert.equal(response.status, 403);
});

test('POST /api/sites creates a site with stage defaults and validates input', async () => {
  const user = await signUp('sites@example.com');

  const created = await post(user, '/api/sites', { name: 'Harbor Dental', template: 'Local service · 5 pages' });
  assert.equal(created.status, 201);
  assert.equal(created.body.stage, 'Queued');
  assert.equal(created.body.progress, 0);

  const missingName = await post(user, '/api/sites', { template: 'Anything' });
  assert.equal(missingName.status, 400);

  const badStage = await post(user, '/api/sites', { name: 'X', stage: 'Done' });
  assert.equal(badStage.status, 400);

  const badUrl = await post(user, '/api/sites', { name: 'X', url: 'javascript:alert(1)' });
  assert.equal(badUrl.status, 400);

  const badProgress = await post(user, '/api/sites', { name: 'X', progress: 140 });
  assert.equal(badProgress.status, 400);
});

test('PUT /api/sites/:id moves the stage and snaps progress unless progress is given', async () => {
  const user = await signUp('stages@example.com');
  const site = (await post(user, '/api/sites', { name: 'Bloom Florist' })).body;

  const qa = await put(user, `/api/sites/${site.id}`, { stage: 'QA' });
  assert.equal(qa.status, 200);
  assert.equal(qa.body.stage, 'QA');
  assert.equal(qa.body.progress, 80);

  const custom = await put(user, `/api/sites/${site.id}`, { stage: 'Deploying', progress: 90, url: 'https://bloom.example' });
  assert.equal(custom.body.progress, 90);
  assert.equal(custom.body.url, 'https://bloom.example');

  const missing = await put(user, '/api/sites/99999', { stage: 'Live' });
  assert.equal(missing.status, 404);
});

test('agent runs: create, finish, filter and validate', async () => {
  const user = await signUp('runs@example.com');
  const site = (await post(user, '/api/sites', { name: 'Kapoor Law' })).body;

  const created = await post(user, '/api/agent-runs', { agent: 'Builder agent', task: 'Generate pages', site_id: site.id });
  assert.equal(created.status, 201);
  assert.equal(created.body.status, 'Queued');
  assert.equal(created.body.finished_at, null);

  const failed = await put(user, `/api/agent-runs/${created.body.id}`, { status: 'Failed', log: 'Build step 3 timed out' });
  assert.equal(failed.status, 200);
  assert.equal(failed.body.status, 'Failed');
  assert.ok(failed.body.finished_at);

  const rerun = await put(user, `/api/agent-runs/${created.body.id}`, { status: 'Running' });
  assert.equal(rerun.body.finished_at, null);

  const filtered = await user.agent.get('/api/agent-runs?status=Running');
  assert.equal(filtered.status, 200);
  assert.equal(filtered.body.length, 1);
  assert.equal(filtered.body[0].site_name, 'Kapoor Law');

  assert.equal((await post(user, '/api/agent-runs', { task: 'No agent' })).status, 400);
  assert.equal((await post(user, '/api/agent-runs', { agent: 'A', task: 'B', status: 'Done' })).status, 400);
  assert.equal((await post(user, '/api/agent-runs', { agent: 'A', task: 'B', site_id: 99999 })).status, 404);
  assert.equal((await user.agent.get('/api/agent-runs?status=Bogus')).status, 400);
});

test('a lead marked Won queues a site and a copy-agent run, only once', async () => {
  const user = await signUp('won@example.com');
  const lead = (await post(user, '/api/leads', {
    name: 'Maria Ruiz', company: 'Ruiz Roofing', source: 'Website', status: 'Qualified'
  })).body;

  let sites = (await user.agent.get('/api/sites')).body;
  assert.equal(sites.length, 0);

  await put(user, `/api/leads/${lead.id}`, { status: 'Won' });
  sites = (await user.agent.get('/api/sites')).body;
  assert.equal(sites.length, 1);
  assert.equal(sites[0].name, 'Ruiz Roofing');
  assert.equal(sites[0].lead_id, lead.id);
  assert.equal(sites[0].lead_name, 'Maria Ruiz');

  const runs = (await user.agent.get(`/api/agent-runs?siteId=${sites[0].id}`)).body;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].agent, 'Copy agent');

  // Moving away from Won and back again does not create a second site.
  await put(user, `/api/leads/${lead.id}`, { status: 'Qualified' });
  await put(user, `/api/leads/${lead.id}`, { status: 'Won' });
  assert.equal((await user.agent.get('/api/sites')).body.length, 1);

  // A lead created as Won is queued straight away.
  await post(user, '/api/leads', { name: 'Dev Kapoor', company: 'Kapoor Law', source: 'Referral', status: 'Won' });
  assert.equal((await user.agent.get('/api/sites')).body.length, 2);
});

test('deleting a lead keeps its site but unlinks it', async () => {
  const user = await signUp('unlink@example.com');
  const lead = (await post(user, '/api/leads', { name: 'Tia', company: 'Shaw Fitness', source: 'Ads', status: 'Won' })).body;
  await user.agent.delete(`/api/leads/${lead.id}`).set('X-CSRF-Token', user.csrf);
  const sites = (await user.agent.get('/api/sites')).body;
  assert.equal(sites.length, 1);
  assert.equal(sites[0].lead_id, null);
});

test('GET /api/dashboard adds the lead funnel, site stages and today\'s agent runs', async () => {
  const user = await signUp('cc@example.com');
  await post(user, '/api/leads', { name: 'A', company: 'Alpha', source: 'Web', status: 'New' });
  await post(user, '/api/leads', { name: 'B', company: 'Beta', source: 'Web', status: 'Won' });
  const site = (await post(user, '/api/sites', { name: 'Gamma', stage: 'Live' })).body;
  await post(user, '/api/agent-runs', { agent: 'QA agent', task: 'Audit', status: 'Passed', site_id: site.id });

  const response = await user.agent.get('/api/dashboard');
  assert.equal(response.status, 200);
  assert.equal(response.body.totalLeads, 2);
  assert.equal(response.body.funnel.New, 1);
  assert.equal(response.body.funnel.Won, 1);
  assert.equal(response.body.sites.total, 2);
  assert.equal(response.body.sites.live, 1);
  assert.equal(response.body.sites.inBuild, 1);
  assert.equal(response.body.sites.byStage.Queued, 1);
  assert.equal(response.body.agentRuns.today, 2);
  assert.equal(response.body.agentRuns.byStatus.Passed, 1);
  assert.equal(response.body.agentRuns.byStatus.Queued, 1);
});

test('one organization cannot see or change another organization\'s sites and runs', async () => {
  const owner = await signUp('owner-a@example.com');
  const intruder = await signUp('owner-b@example.com');

  const site = (await post(owner, '/api/sites', { name: 'Private Site' })).body;
  const runRecord = (await post(owner, '/api/agent-runs', { agent: 'Code agent', task: 'Secret work', site_id: site.id })).body;

  assert.equal((await intruder.agent.get('/api/sites')).body.length, 0);
  assert.equal((await intruder.agent.get('/api/agent-runs')).body.length, 0);
  assert.equal((await intruder.agent.get(`/api/sites/${site.id}`)).status, 404);
  assert.equal((await put(intruder, `/api/sites/${site.id}`, { stage: 'Live' })).status, 404);
  assert.equal((await put(intruder, `/api/agent-runs/${runRecord.id}`, { status: 'Failed' })).status, 404);
  assert.equal((await intruder.agent.delete(`/api/sites/${site.id}`).set('X-CSRF-Token', intruder.csrf)).status, 404);

  // Nor attach its own run to the other organization's site.
  assert.equal((await post(intruder, '/api/agent-runs', { agent: 'A', task: 'B', site_id: site.id })).status, 404);

  const stillThere = await owner.agent.get(`/api/sites/${site.id}`);
  assert.equal(stillThere.body.stage, 'Queued');
});
