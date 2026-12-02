const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { notifyHq } = require('../src/hq-webhook');

const lead = {
  id: 7,
  name: 'Ada',
  company: 'Analytical Co',
  phone: '555-0100',
  email: 'ada@example.com',
  source: 'Website',
  text_consent: 1
};

function fakeResponse(status, headers = {}) {
  return { status, ok: status >= 200 && status < 300, headers: { get: (k) => headers[k.toLowerCase()] ?? null } };
}

function recorder(...steps) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    if (step instanceof Error) throw step;
    return step;
  };
  return { calls, fetchImpl };
}

const base = { url: 'http://hq.test/api/leads', key: 'secret-key', retryDelayMs: 1 };

test('skips when url or key is empty, without calling fetch', async () => {
  const r = recorder(fakeResponse(200));
  assert.equal(await notifyHq(lead, { ...base, url: '', fetchImpl: r.fetchImpl }), 'skipped');
  assert.equal(await notifyHq(lead, { ...base, key: '', fetchImpl: r.fetchImpl }), 'skipped');
  assert.equal(r.calls.length, 0);
});

test('sends the HQ payload with a Bearer key and a boolean consent', async () => {
  const r = recorder(fakeResponse(200));
  assert.equal(await notifyHq(lead, { ...base, fetchImpl: r.fetchImpl }), 'sent');
  assert.equal(r.calls.length, 1);
  const { url, options } = r.calls[0];
  assert.equal(url, base.url);
  assert.equal(options.method, 'POST');
  assert.equal(options.headers.Authorization, 'Bearer secret-key');
  assert.equal(options.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(options.body), {
    name: 'Ada',
    company: 'Analytical Co',
    phone: '555-0100',
    email: 'ada@example.com',
    source: 'Website',
    text_consent: true,
    leadflow_id: 7
  });
});

test('text_consent is false unless the stored value is 1 or true', async () => {
  for (const [value, expected] of [[0, false], [null, false], [undefined, false], ['1', false], [true, true]]) {
    const r = recorder(fakeResponse(200));
    await notifyHq({ ...lead, text_consent: value }, { ...base, fetchImpl: r.fetchImpl });
    assert.equal(JSON.parse(r.calls[0].options.body).text_consent, expected);
  }
});

test('retries once after a 500 and reports sent', async () => {
  const r = recorder(fakeResponse(500), fakeResponse(200));
  assert.equal(await notifyHq(lead, { ...base, fetchImpl: r.fetchImpl }), 'sent');
  assert.equal(r.calls.length, 2);
});

test('retries once after a 503 with Retry-After', async () => {
  const r = recorder(fakeResponse(503, { 'retry-after': '0' }), fakeResponse(200));
  assert.equal(await notifyHq(lead, { ...base, fetchImpl: r.fetchImpl }), 'sent');
  assert.equal(r.calls.length, 2);
});

test('fetch throwing twice returns failed and never throws', async () => {
  const r = recorder(new Error('boom'), new Error('boom'));
  assert.equal(await notifyHq(lead, { ...base, fetchImpl: r.fetchImpl }), 'failed');
  assert.equal(r.calls.length, 2);
});

test('persistent 5xx gives up after exactly one retry', async () => {
  const r = recorder(fakeResponse(500));
  assert.equal(await notifyHq(lead, { ...base, fetchImpl: r.fetchImpl }), 'failed');
  assert.equal(r.calls.length, 2);
});

test('409, 400, 401 and 403 are not retried', async () => {
  for (const status of [409, 400, 401, 403]) {
    const r = recorder(fakeResponse(status));
    assert.equal(await notifyHq(lead, { ...base, fetchImpl: r.fetchImpl }), 'failed');
    assert.equal(r.calls.length, 1, `status ${status}`);
  }
});

test('warnings never contain the key', async () => {
  const seen = [];
  const original = console.warn;
  console.warn = (...args) => seen.push(args.join(' '));
  try {
    await notifyHq(lead, { ...base, fetchImpl: recorder(fakeResponse(401)).fetchImpl });
    await notifyHq(lead, { ...base, fetchImpl: recorder(new Error('boom')).fetchImpl });
  } finally {
    console.warn = original;
  }
  assert.ok(seen.length >= 1);
  assert.ok(seen.every((line) => !line.includes('secret-key')));
});

async function withFakeHq(handler, run) {
  const hits = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hits.push({ auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      handler(hits.length, res);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await run(`http://127.0.0.1:${server.address().port}/api/leads`, hits);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('real HTTP: 200 is sent', async () => {
  await withFakeHq((n, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"ok":true}'); },
    async (url, hits) => {
      assert.equal(await notifyHq(lead, { url, key: 'k1', retryDelayMs: 1 }), 'sent');
      assert.equal(hits.length, 1);
      assert.equal(hits[0].auth, 'Bearer k1');
      assert.equal(hits[0].body.leadflow_id, 7);
    });
});

test('real HTTP: 500 then 200 is sent after two hits', async () => {
  await withFakeHq((n, res) => { res.writeHead(n === 1 ? 500 : 200); res.end('{}'); },
    async (url, hits) => {
      assert.equal(await notifyHq(lead, { url, key: 'k1', retryDelayMs: 1 }), 'sent');
      assert.equal(hits.length, 2);
    });
});

test('real HTTP: 503 with Retry-After then 200 is sent', async () => {
  await withFakeHq((n, res) => { res.writeHead(n === 1 ? 503 : 200, n === 1 ? { 'Retry-After': '0' } : {}); res.end('{}'); },
    async (url, hits) => {
      assert.equal(await notifyHq(lead, { url, key: 'k1', retryDelayMs: 1 }), 'sent');
      assert.equal(hits.length, 2);
    });
});

test('real HTTP: 409 is not retried', async () => {
  await withFakeHq((n, res) => { res.writeHead(409); res.end('{}'); },
    async (url, hits) => {
      assert.equal(await notifyHq(lead, { url, key: 'k1', retryDelayMs: 1 }), 'failed');
      assert.equal(hits.length, 1);
    });
});

test('real HTTP: a closed port returns failed without throwing', async () => {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await notifyHq(lead, { url: `http://127.0.0.1:${port}/api/leads`, key: 'k1', retryDelayMs: 1 }), 'failed');
});

test('real HTTP: a server that never answers times out and returns failed', async () => {
  const server = http.createServer(() => { /* never respond */ });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const started = Date.now();
    const result = await notifyHq(lead, {
      url: `http://127.0.0.1:${server.address().port}/api/leads`,
      key: 'k1',
      retryDelayMs: 1,
      timeoutMs: 100
    });
    assert.equal(result, 'failed');
    assert.ok(Date.now() - started < 2000, 'should give up quickly');
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
