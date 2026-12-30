// Missed Calls, test mode: a pretend missed call, the text conversation, and the job it creates.
// Nothing here can text or call anyone. Replies are only saved and shown on screen.

const express = require('express');
const { run, get, all, recordWorkflowEvent } = require('./db');
const { handle, parseId } = require('./engines');
const intake = require('./intake');

const STATUSES = ['Collecting', 'Ready', 'Handled'];
const MAX_TEXT = 500;
const MAX_CUSTOMER_TEXTS = 12;
const MAX_AI_REPLIES_PER_DAY = 200;
const MAX_AI_REPLIES_PER_ORG_PER_DAY = 50;
const answering = new Set();

function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// ---------- data access ----------

const getCall = (id, orgId) => get('SELECT * FROM missed_calls WHERE id = ? AND organization_id = ?', [id, Number(orgId)]);
const getMessages = (id) => all('SELECT sender, body, source, created_at FROM missed_call_messages WHERE missed_call_id = ? ORDER BY id', [id]);

async function requireCall(id, orgId) {
  const call = await getCall(id, orgId);
  if (!call) throw fail(404, 'Missed call not found.');
  return call;
}

function addMessage(id, sender, body, source) {
  return run('INSERT INTO missed_call_messages (missed_call_id, sender, body, source) VALUES (?, ?, ?, ?)', [id, sender, body, source]);
}

// The latest 50 calls with their messages. Open emergencies come first, then jobs ready for a tech.
async function getMissedCalls(orgId) {
  const calls = await all(
    `SELECT * FROM (SELECT * FROM missed_calls WHERE organization_id = ? ORDER BY id DESC LIMIT 50)
     ORDER BY status = 'Handled', urgency = 'Emergency' DESC, status = 'Ready' DESC, urgency = 'Urgent' DESC, id DESC`,
    [Number(orgId)]
  );
  for (const call of calls) {
    call.messages = await getMessages(call.id);
  }
  return { ai: intake.aiEnabled(), calls };
}

// ---------- conversation ----------

async function startCall(body, orgId) {
  const text = (value) => (typeof value === 'string' ? value.trim() : '');
  const company = text(body && body.company);
  const name = text(body && body.customer_name);
  const phone = text(body && body.customer_phone);
  if (!company || company.length > 80) throw fail(400, 'Company must be 1 to 80 characters.');
  if (name.length > 80) throw fail(400, 'Customer name must be 80 characters or fewer.');
  if (!/^\+?[\d\s().-]{10,20}$/.test(phone) || !/^1?\d{10}$/.test(phone.replace(/\D/g, ''))) {
    throw fail(400, 'Enter a 10-digit phone number.');
  }
  const { id } = await run(
    'INSERT INTO missed_calls (organization_id, company, customer_name, customer_phone) VALUES (?, ?, ?, ?)',
    [Number(orgId), company, name || null, phone]
  );
  await addMessage(id, 'business', intake.greeting(company), 'fixed');
  await recordWorkflowEvent(orgId, 'missed_call_test_started', { missedCallId: id });
  return id;
}

async function flagEmergency(call, kind, problem) {
  await run("UPDATE missed_calls SET urgency = 'Emergency', status = 'Ready', problem = COALESCE(problem, ?) WHERE id = ?", [problem, call.id]);
  if (!call.opted_out) await addMessage(call.id, 'business', intake.SAFETY[kind], 'fixed');
}

// Emergencies and STOP are answered here, right away, even while the AI is busy with an earlier text.
async function applyFixedRules(call, text) {
  const danger = intake.findDanger(text);
  if (danger) {
    await addMessage(call.id, 'customer', text, 'customer');
    await flagEmergency(call, danger, text);
    return true;
  }
  if (call.opted_out) {
    await addMessage(call.id, 'customer', text, 'customer');
    return true;
  }
  if (intake.isOptOut(text)) {
    await addMessage(call.id, 'customer', text, 'customer');
    await run('UPDATE missed_calls SET opted_out = 1 WHERE id = ?', [call.id]);
    await addMessage(call.id, 'business', intake.optOut(call.company), 'fixed');
    return true;
  }
  if (call.urgency === 'Emergency') {
    await addMessage(call.id, 'customer', text, 'customer');
    await addMessage(call.id, 'business', intake.emergencyFollowUp(call.company), 'fixed');
    return true;
  }
  return false;
}

async function receiveText(id, body, orgId) {
  const call = await requireCall(id, orgId);
  const text = typeof (body && body.body) === 'string' ? body.body.trim() : '';
  if (!text || text.length > MAX_TEXT) throw fail(400, `Messages must be 1 to ${MAX_TEXT} characters.`);
  if (call.status === 'Handled') throw fail(409, 'This job is marked handled. Reopen it to keep testing.');
  if (await applyFixedRules(call, text)) return;

  if (answering.has(id)) throw fail(409, 'Wait for the reply before sending another message.');
  answering.add(id);
  try {
    await addMessage(id, 'customer', text, 'customer');
    const messages = await getMessages(id);
    if (messages.filter((item) => item.sender === 'customer').length > MAX_CUSTOMER_TEXTS) {
      await run("UPDATE missed_calls SET status = 'Ready' WHERE id = ?", [id]);
      await addMessage(id, 'business', intake.closing(call.company), 'fixed');
      return;
    }

    // Two daily caps on AI replies: one per organization, so one busy org can't use up
    // everyone's replies, and one overall, which bounds total API spend.
    const { used } = await get("SELECT COUNT(*) AS used FROM missed_call_messages WHERE source = 'ai' AND created_at >= date('now')");
    const { orgUsed } = await get(
      `SELECT COUNT(*) AS orgUsed FROM missed_call_messages m
       JOIN missed_calls c ON c.id = m.missed_call_id
       WHERE m.source = 'ai' AND m.created_at >= date('now') AND c.organization_id = ?`,
      [orgId]
    );
    const allowAi = used < MAX_AI_REPLIES_PER_DAY && orgUsed < MAX_AI_REPLIES_PER_ORG_PER_DAY;
    const turn = await intake.nextTurn(call, messages, { allowAi });

    // The call may have changed while the AI was answering. If so, drop the late reply.
    const now = await requireCall(id, orgId);
    if (now.opted_out || now.urgency === 'Emergency' || now.status === 'Handled') return;
    if (turn.danger) {
      await flagEmergency(now, 'other', text);
      return;
    }
    await run('UPDATE missed_calls SET problem = ?, address = ?, urgency = ?, status = ? WHERE id = ?',
      [turn.problem || null, turn.address || null, turn.urgency, turn.ready ? 'Ready' : 'Collecting', id]);
    await addMessage(id, 'business', turn.reply, turn.source);
  } finally {
    answering.delete(id);
  }
}

// ---------- routes ----------

// Every route returns the refreshed list, so each action costs one request.
function createMissedCallsRouter() {
  const router = express.Router();

  router.get('/missed-calls', handle(async (req, res, orgId) => res.json(await getMissedCalls(orgId))));

  router.post('/missed-calls', handle(async (req, res, orgId) => {
    const id = await startCall(req.body, orgId);
    return res.status(201).json({ ...(await getMissedCalls(orgId)), id });
  }));

  router.post('/missed-calls/:id/messages', handle(async (req, res, orgId) => {
    await receiveText(parseId(req.params.id, 'Missed call ID'), req.body, orgId);
    return res.status(201).json(await getMissedCalls(orgId));
  }));

  router.put('/missed-calls/:id', handle(async (req, res, orgId) => {
    const call = await requireCall(parseId(req.params.id, 'Missed call ID'), orgId);
    const status = req.body && req.body.status;
    if (!STATUSES.includes(status)) throw fail(400, `Status must be one of ${STATUSES.join(', ')}.`);
    await run('UPDATE missed_calls SET status = ? WHERE id = ?', [status, call.id]);
    return res.json(await getMissedCalls(orgId));
  }));

  router.delete('/missed-calls/:id', handle(async (req, res, orgId) => {
    const call = await requireCall(parseId(req.params.id, 'Missed call ID'), orgId);
    await run('DELETE FROM missed_calls WHERE id = ?', [call.id]);
    return res.json(await getMissedCalls(orgId));
  }));

  return router;
}

module.exports = { createMissedCallsRouter };
