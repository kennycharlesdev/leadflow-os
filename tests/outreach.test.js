const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(__dirname, '..', 'data', 'leadflow-outreach-test.db');
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';

const { app, resetDatabase } = require('../src/app');
const { parseCsv } = require('../src/outreach');

const CSV = `\uFEFFPriority,Company,Owner,Phone,Email,City,Website,What I actually noticed,Opening question,Source\r
A,"Example Air, Inc.",Pat Doe,614-555-0101,,Columbus,example.com,"Closes at 5, open ""24/7""",Who answers after 5?,https://example.com/a\r
C,Sample Heating,,614-555-0102,,Delaware,javascript:alert(1),,,javascript:alert(1)\r
`;

async function signUp(email) {
  const agent = request.agent(app);
  const response = await agent.post('/api/auth/register').send({ name: 'Caller', email, password: 'StrongPass123' });
  assert.equal(response.status, 201);
  const csrf = response.body.csrfToken;
  return {
    get: (url) => agent.get(url),
    post: (url, body) => agent.post(url).set('X-CSRF-Token', csrf).send(body),
    put: (url, body) => agent.put(url).set('X-CSRF-Token', csrf).send(body),
    del: (url) => agent.delete(url).set('X-CSRF-Token', csrf),
    agent
  };
}

async function withList(email) {
  const user = await signUp(email);
  const result = await user.post('/api/outreach/import', { csv: CSV });
  assert.deepEqual(result.body, { imported: 2, duplicates: 0, invalid: 0 });
  const { prospects } = (await user.get('/api/outreach')).body;
  return { user, prospect: prospects[0], url: `/api/outreach/${prospects[0].lead_id}/calls` };
}

const find = (response, prospect) => response.body.prospects.find((item) => item.lead_id === prospect.lead_id);

test.beforeEach(async () => {
  await resetDatabase();
});

test('parseCsv handles quotes, commas and line breaks', () => {
  assert.deepEqual(parseCsv('a,b\r\n"x, ""y""","1\n2"\r\n'), [['a', 'b'], ['x, "y"', '1\n2']]);
});

test('outreach needs a session and a CSRF token', async () => {
  assert.equal((await request(app).get('/api/outreach')).status, 401);
  const user = await signUp('csrf-outreach@example.com');
  assert.equal((await user.agent.post('/api/outreach/import').send({ csv: CSV })).status, 403);
});

test('import keeps details, drops unsafe links, and skips duplicates and bad rows', async () => {
  const { user, prospect } = await withList('import@example.com');
  assert.equal(prospect.company, 'Example Air, Inc.');
  assert.equal(prospect.noticed, 'Closes at 5, open "24/7"');
  assert.equal(prospect.website, 'https://example.com/');
  const second = (await user.get('/api/outreach')).body.prospects[1];
  assert.equal(second.name, 'Ask for owner');
  assert.equal(second.website, null);
  assert.equal(second.source_url, null);

  const again = await user.post('/api/outreach/import', { csv: `${CSV}B,No Phone Co,,123\n` });
  assert.deepEqual(again.body, { imported: 0, duplicates: 2, invalid: 1 });
  assert.equal((await user.post('/api/outreach/import', { csv: 'Name\nX' })).status, 400);
});

test('calls move the lead, create one open follow-up and update totals', async () => {
  const { user, prospect, url } = await withList('calls@example.com');
  let item = find(await user.post(url, { outcome: 'No answer' }), prospect);
  assert.equal(item.status, 'New');

  assert.equal((await user.post(url, { outcome: 'Call back' })).status, 400);
  assert.equal((await user.post(url, { outcome: 'Call back', next_date: '2027-02-30' })).status, 400);
  item = find(await user.post(url, { outcome: 'Call back', next_date: '2027-01-05', note: 'After lunch' }), prospect);
  assert.equal(item.status, 'Contacted');
  assert.equal(item.next_date, '2027-01-05');
  assert.equal(item.last_note, 'After lunch');

  const booked = await user.post(url, { outcome: 'Demo booked', next_date: '2027-01-06' });
  assert.equal(find(booked, prospect).status, 'Qualified');
  assert.deepEqual(booked.body.stats, { calls: 3, callsToday: 3, conversations: 2, demos: 1, prospects: 2, pilots: 0 });
  const open = (await user.get('/api/tasks')).body.filter((task) => !task.completed);
  assert.deepEqual(open.map((task) => task.title), ['Demo with Example Air, Inc.']);
});

test('a paid pilot wins the lead without queuing a website', async () => {
  const { user, prospect, url } = await withList('pilot@example.com');
  const won = await user.post(url, { outcome: 'Pilot paid' });
  assert.equal(find(won, prospect).status, 'Won');
  assert.equal(won.body.stats.pilots, 1);
  await user.put(`/api/leads/${prospect.lead_id}`, { status: 'Qualified' });
  await user.put(`/api/leads/${prospect.lead_id}`, { status: 'Won' });
  assert.deepEqual((await user.get('/api/sites')).body, []);
});

test('do not contact blocks more calls until it is undone', async () => {
  const { user, prospect, url } = await withList('dnc@example.com');
  await user.post(url, { outcome: 'Call back', next_date: '2027-01-05' });
  const blocked = find(await user.post(url, { outcome: 'Do not contact' }), prospect);
  assert.equal(blocked.do_not_contact, 1);
  assert.equal(blocked.next_date, null);
  assert.equal((await user.post(url, { outcome: 'No answer' })).status, 409);

  const undone = find(await user.del(`${url}/last`), prospect);
  assert.equal(undone.do_not_contact, 0);
  assert.equal(undone.status, 'Contacted');
  assert.equal(undone.next_date, '2027-01-05');
});

test('one organization cannot see or call another organization\'s prospects', async () => {
  const { url } = await withList('owner-a@example.com');
  const other = await signUp('owner-b@example.com');
  assert.deepEqual((await other.get('/api/outreach')).body.prospects, []);
  assert.equal((await other.post(url, { outcome: 'No answer' })).status, 404);
  assert.equal((await other.del(`${url}/last`)).status, 404);
});
