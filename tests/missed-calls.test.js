const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const path = require('path');

process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(__dirname, '..', 'data', 'leadflow-missed-calls-test.db');
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';

const { app, resetDatabase } = require('../src/app');
const intake = require('../src/intake');

async function signUp(email) {
  const agent = request.agent(app);
  const response = await agent.post('/api/auth/register').send({ name: 'Owner', email, password: 'StrongPass123' });
  assert.equal(response.status, 201);
  const send = (method) => (url, body) => agent[method](url).set('X-CSRF-Token', response.body.csrfToken).send(body);
  return { agent, get: (url) => agent.get(url), post: send('post'), put: send('put'), del: send('delete') };
}

async function start() {
  const user = await signUp('owner@example.com');
  const response = await user.post('/api/missed-calls', { company: 'Example Air', customer_name: 'Pat', customer_phone: '614-555-0101' });
  assert.equal(response.status, 201);
  const url = `/api/missed-calls/${response.body.id}`;
  const text = async (body) => {
    const result = await user.post(`${url}/messages`, { body });
    assert.equal(result.status, 201, result.body.message);
    const call = result.body.calls[0];
    return { ...call, last: call.messages[call.messages.length - 1] };
  };
  return { user, url, text, body: response.body };
}

// Stands in for the Claude client: records requests and returns the given answers in order.
function fakeAi(...answers) {
  const requests = [];
  const create = async (params) => {
    requests.push(params);
    const answer = answers[Math.min(requests.length, answers.length) - 1];
    if (typeof answer === 'function') return answer();
    return { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: JSON.stringify(answer) }] };
  };
  intake.setTestClient({ beta: { messages: { create } } });
  return requests;
}

const answer = (extra = {}) => ({
  danger: false, problem: 'No heat', address: '', urgency: 'Unknown', complete: false, reply: 'What is the address?', ...extra
});

test.beforeEach(async () => {
  intake.setTestClient(null);
  await resetDatabase();
});

test('danger words are caught, and clear denials are not', () => {
  const dangers = {
    gas: ['I smell gas', 'theres a GAS smell in the basement', 'smells like rotten eggs', 'gas is leaking', "I don't smell gas anymore",
      'not sure but I think I smell gas', 'No, I smell gas', 'no smoke but a strong gas odor', 'I can\u2019t tell if it smells like gas',
      "I don't smell gas but my wife does", 'huele a gas'],
    co: ['my carbon monoxide alarm is going off', 'CO detector beeping', 'no heat and I feel dizzy'],
    fire: ['the furnace is on fire', 'smoke coming from the vent', 'burning smell', 'sparks from the unit']
  };
  for (const [kind, texts] of Object.entries(dangers)) {
    for (const text of texts) assert.equal(intake.findDanger(text), kind, text);
  }
  const safe = ['No gas smell, just no heat', "I don't smell gas. AC is out", 'my gas furnace won\u2019t start', 'no heat',
    'water leaking from the AC', 'we are burning up in here'];
  for (const text of safe) assert.equal(intake.findDanger(text), null, text);
});

test('STOP is recognised without catching ordinary sentences', () => {
  for (const text of ['STOP', 'stop.', 'Unsubscribe', 'please stop texting me']) assert.equal(intake.isOptOut(text), true, text);
  for (const text of ['my AC stopped', "it won't stop running", 'can you cancel the noise']) assert.equal(intake.isOptOut(text), false, text);
});

test('missed calls need a session and CSRF token, and check input', async () => {
  assert.equal((await request(app).get('/api/missed-calls')).status, 401);
  const { user, url } = await start();
  assert.equal((await user.agent.post(`${url}/messages`).send({ body: 'hi' })).status, 403);
  assert.equal((await user.post('/api/missed-calls', { company: '', customer_phone: '614-555-0101' })).status, 400);
  assert.equal((await user.post('/api/missed-calls', { company: 'A', customer_phone: '123' })).status, 400);
  assert.equal((await user.post(`${url}/messages`, { body: ' ' })).status, 400);
  assert.equal((await user.post(`${url}/messages`, { body: 'x'.repeat(501) })).status, 400);
  assert.equal((await user.put(url, { status: 'Dispatched' })).status, 400);
});

test('one organization cannot see or change missed calls of another', async () => {
  const { url } = await start();
  const other = await signUp('other@example.com');
  assert.deepEqual((await other.get('/api/missed-calls')).body.calls, []);
  assert.equal((await other.post(`${url}/messages`, { body: 'hi' })).status, 404);
  assert.equal((await other.put(url, { status: 'Handled' })).status, 404);
  assert.equal((await other.del(url)).status, 404);
});

test('without AI, scripted questions still produce a complete job', async () => {
  const { user, url, text, body } = await start();
  assert.equal(body.ai, false);
  assert.match(body.calls[0].messages[0].body, /automated assistant for Example Air.*call 911.*STOP/);
  await text('The furnace keeps clicking');
  assert.match((await text('not sure')).last.body, /street address/);
  assert.equal((await text('12 Sample Street, Columbus')).status, 'Collecting');
  const done = await text('yes, my baby is here');
  assert.deepEqual([done.problem, done.address, done.urgency, done.status],
    ['The furnace keeps clicking', '12 Sample Street, Columbus', 'Urgent', 'Ready']);
  assert.match(done.last.body, /isn't booked yet/);

  const handled = await user.put(url, { status: 'Handled' });
  assert.equal(handled.body.calls[0].status, 'Handled');
  assert.equal((await user.post(`${url}/messages`, { body: 'hello' })).status, 409);
  assert.deepEqual((await user.del(url)).body.calls, []);
});

test('an emergency gets the fixed message and the AI is never asked', async () => {
  const requests = fakeAi(answer());
  const { text } = await start();
  const call = await text('I smell gas in the basement');
  assert.equal(call.last.body, intake.SAFETY.gas);
  assert.deepEqual([call.urgency, call.status, call.problem], ['Emergency', 'Ready', 'I smell gas in the basement']);
  const after = await text('ok what do I do about the heat');
  assert.equal(after.last.source, 'fixed');
  assert.equal(after.urgency, 'Emergency');
  assert.equal(requests.length, 0);
});

test('if only the AI spots danger, its own wording is still not used', async () => {
  fakeAi(answer({ danger: true, reply: 'Turn the valve off yourself.' }));
  const call = await (await start()).text('everyone here has a bad headache since the heat came on');
  assert.equal(call.last.body, intake.SAFETY.other);
  assert.equal(call.urgency, 'Emergency');
});

test('STOP ends replies, but a later emergency is still flagged', async () => {
  const requests = fakeAi(answer());
  const { text } = await start();
  assert.match((await text('STOP')).last.body, /opted out/);
  assert.equal((await text('my heat is out')).last.sender, 'customer');
  const call = await text('I smell gas');
  assert.equal(call.last.sender, 'customer');
  assert.equal(call.urgency, 'Emergency');
  assert.equal(requests.length, 0);
});

test('the AI collects details and fills in the job', async () => {
  const requests = fakeAi(
    answer(),
    answer({ address: '12 Sample St, Columbus', urgency: 'Urgent', complete: true, reply: 'Saved. Someone needs to confirm a time with you.' })
  );
  const { text } = await start();
  assert.equal((await text('no heat')).last.body, 'What is the address?');
  const call = await text('12 Sample St, Columbus. My mom is 85');
  assert.deepEqual([call.problem, call.address, call.urgency, call.status, call.last.source],
    ['No heat', '12 Sample St, Columbus', 'Urgent', 'Ready', 'ai']);
  assert.equal(JSON.parse(requests[1].messages[0].content).conversation.length, 4);
});

test('AI promises and invented addresses are thrown out', async () => {
  fakeAi(answer({ address: '99 Madeup Rd', urgency: 'Urgent', complete: true, reply: 'A tech is on the way!' }));
  const { text } = await start();
  const call = await text('no heat, hurry');
  assert.equal(call.address, null);
  assert.equal(call.status, 'Collecting');
  assert.equal(call.last.source, 'script');
  assert.match(call.last.body, /street address/);

  for (const reply of ["We'll be there by 5pm", "You're all booked", 'It will cost $200', 'A technician will arrive tonight', 'See https://example.com']) {
    fakeAi(answer({ reply }));
    assert.equal((await text('please help')).last.source, 'script', reply);
  }
});

test('AI failures fall back to scripted questions', async () => {
  const { text } = await start();
  const failures = [
    () => { throw new Error('network down'); },
    () => ({ stop_reason: 'refusal', content: [] }),
    () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }] }),
    { reply: 'missing everything else' }
  ];
  for (const failure of failures) {
    fakeAi(failure);
    assert.equal((await text('no heat')).last.source, 'script');
  }
});

test('an emergency sent while the AI is thinking wins, and its late reply is dropped', async () => {
  let release;
  let asked;
  const waiting = new Promise((resolve) => { asked = resolve; });
  fakeAi(() => new Promise((resolve) => {
    release = () => resolve({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(answer()) }] });
    asked();
  }));
  const { user, url, text } = await start();
  const slow = user.post(`${url}/messages`, { body: 'no heat' }).then((response) => response);
  await waiting;
  assert.equal((await user.post(`${url}/messages`, { body: 'hello?' })).status, 409);
  assert.equal((await text('now I smell gas')).last.body, intake.SAFETY.gas);
  release();
  const [call] = (await slow).body.calls;
  assert.equal(call.messages.at(-1).body, intake.SAFETY.gas);
  assert.equal(call.urgency, 'Emergency');
});

test('a long conversation is handed to a person', async () => {
  const requests = fakeAi(answer());
  const { text } = await start();
  let call;
  for (let i = 0; i < 13; i += 1) call = await text('hmm');
  assert.equal(requests.length, 12);
  assert.equal(call.status, 'Ready');
  assert.equal(call.last.source, 'fixed');
});
