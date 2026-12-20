// HVAC Outreach: a call list on top of leads, with a log of every call.
// Each prospect is also a lead, so it shows up in the funnel and follow-ups.

const express = require('express');
const { run, get, all, createLead, createTask, recordWorkflowEvent } = require('./db');
const { handle, parseId } = require('./engines');

const OUTREACH_SOURCE = 'HVAC outreach';
const MAX_ROWS = 500;
const OUTCOMES = ['No answer', 'Left voicemail', 'Call back', 'Demo booked', 'Pilot paid', 'Not interested', 'Do not contact'];
const NEEDS_DATE = new Set(['Call back', 'Demo booked']);

// ---------- CSV ----------

// Handles quoted fields, escaped quotes, commas and line breaks inside quotes.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const source = String(text).replace(/^\uFEFF/, '');
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"' && field === '') quoted = true;
    else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field.replace(/\r$/, ''));
      rows.push(row);
      row = [];
      field = '';
    } else field += char;
  }
  if (field || row.length) {
    row.push(field.replace(/\r$/, ''));
    rows.push(row);
  }
  return rows.filter((cells) => cells.some((cell) => cell.trim()));
}

const digits = (value) => String(value || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');

function webUrl(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  try {
    const parsed = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : null;
  } catch (error) {
    return null;
  }
}

function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}

async function importProspects(csv, orgId) {
  if (typeof csv !== 'string' || !csv.trim()) throw badRequest('Choose a CSV file to import.');
  const [header, ...rows] = parseCsv(csv);
  const columns = (header || []).map((name) => name.trim().toLowerCase());
  if (!columns.includes('company') || !columns.includes('phone')) {
    throw badRequest('The CSV needs Company and Phone columns.');
  }
  if (rows.length > MAX_ROWS) throw badRequest(`Import up to ${MAX_ROWS} rows at a time.`);

  const existing = await all('SELECT company, phone FROM leads WHERE organization_id = ?', [Number(orgId)]);
  const phones = new Set(existing.map((lead) => digits(lead.phone)).filter(Boolean));
  const companies = new Set(existing.map((lead) => lead.company.trim().toLowerCase()));
  let imported = 0;
  let duplicates = 0;
  let invalid = 0;

  for (const cells of rows) {
    const value = (name) => (cells[columns.indexOf(name)] || '').trim();
    const company = value('company');
    const phone = value('phone');
    if (!company || digits(phone).length !== 10) {
      invalid += 1;
      continue;
    }
    if (phones.has(digits(phone)) || companies.has(company.toLowerCase())) {
      duplicates += 1;
      continue;
    }
    phones.add(digits(phone));
    companies.add(company.toLowerCase());

    const doNotContact = /^y/i.test(value('do not contact (y/n)')) ? 1 : 0;
    const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value('email')) ? value('email') : null;
    const notes = [value('result'), value('notes')].filter(Boolean).join('. ');
    // Straight to createLead: a bulk import must not fire the new-lead webhook for every row.
    const lead = await createLead({
      name: value('owner') || 'Ask for owner',
      company,
      phone,
      email,
      source: OUTREACH_SOURCE,
      status: doNotContact ? 'Lost' : 'New',
      notes
    }, orgId);
    const priority = value('priority').toUpperCase();
    await run(
      `INSERT INTO outreach_prospects
         (lead_id, organization_id, priority, city, website, noticed, opener, check_note, source_url, do_not_contact)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [lead.id, Number(orgId), ['A', 'B', 'C'].includes(priority) ? priority : 'B', value('city') || null,
        webUrl(value('website')), value('what i actually noticed') || null, value('opening question') || null,
        value('check before calling') || null, webUrl(value('source')), doNotContact]
    );
    imported += 1;
  }

  await recordWorkflowEvent(orgId, 'outreach_imported', { imported, duplicates, invalid });
  return { imported, duplicates, invalid };
}

// ---------- queries ----------

async function getProspect(leadId, orgId) {
  return get(
    `SELECT p.*, l.name, l.company, l.status FROM outreach_prospects p JOIN leads l ON l.id = p.lead_id
     WHERE p.lead_id = ? AND p.organization_id = ?`,
    [leadId, Number(orgId)]
  );
}

async function getOutreach(orgId) {
  const id = Number(orgId);
  const prospects = await all(
    `SELECT p.lead_id, p.priority, p.city, p.website, p.noticed, p.opener, p.check_note, p.source_url, p.do_not_contact,
            l.name, l.company, l.phone, l.email, l.status, l.notes,
            t.due_date AS next_date, t.title AS next_step,
            (SELECT COUNT(*) FROM call_logs c WHERE c.lead_id = p.lead_id) AS calls,
            (SELECT c.outcome FROM call_logs c WHERE c.lead_id = p.lead_id ORDER BY c.id DESC LIMIT 1) AS last_outcome,
            (SELECT c.note FROM call_logs c WHERE c.lead_id = p.lead_id ORDER BY c.id DESC LIMIT 1) AS last_note,
            (SELECT c.created_at FROM call_logs c WHERE c.lead_id = p.lead_id ORDER BY c.id DESC LIMIT 1) AS last_called_at
     FROM outreach_prospects p
     JOIN leads l ON l.id = p.lead_id
     LEFT JOIN tasks t ON t.id = p.next_task_id AND t.completed = 0
     WHERE p.organization_id = ?
     ORDER BY p.priority, p.lead_id`,
    [id]
  );
  const stats = await get(
    `SELECT COUNT(*) AS calls,
            COALESCE(SUM(date(created_at, 'localtime') = date('now', 'localtime')), 0) AS callsToday,
            COALESCE(SUM(outcome NOT IN ('No answer', 'Left voicemail')), 0) AS conversations,
            COUNT(DISTINCT CASE WHEN outcome = 'Demo booked' THEN lead_id END) AS demos
     FROM call_logs WHERE organization_id = ?`,
    [id]
  );
  return {
    prospects,
    stats: { ...stats, prospects: prospects.length, pilots: prospects.filter((item) => item.status === 'Won').length }
  };
}

// ---------- calls ----------

function nextStatus(current, outcome) {
  if (outcome === 'Pilot paid') return 'Won';
  if (outcome === 'Not interested' || outcome === 'Do not contact') return 'Lost';
  if (current === 'Won') return current;
  if (outcome === 'Demo booked') return 'Qualified';
  if (outcome === 'No answer') return current;
  return current === 'Qualified' ? current : 'Contacted';
}

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

async function logCall(prospect, body, orgId) {
  const outcome = body && body.outcome;
  const note = String((body && body.note) || '').trim();
  const nextDate = String((body && body.next_date) || '').trim();
  if (!OUTCOMES.includes(outcome)) throw badRequest(`Outcome must be one of ${OUTCOMES.join(', ')}.`);
  if (note.length > 2000) throw badRequest('Notes must be 2,000 characters or fewer.');
  if (nextDate && !validDate(nextDate)) throw badRequest('Choose a valid date.');
  if (NEEDS_DATE.has(outcome) && !nextDate) throw badRequest(`Pick a date for "${outcome}".`);

  let task = null;
  const closed = ['Pilot paid', 'Not interested', 'Do not contact'].includes(outcome);
  if (nextDate && !closed) {
    const title = outcome === 'Demo booked' ? `Demo with ${prospect.company}` : `Call ${prospect.company} again`;
    task = await createTask({ lead_id: prospect.lead_id, title, due_date: nextDate }, orgId);
  }
  if (prospect.next_task_id) {
    await run('UPDATE tasks SET completed = 1 WHERE id = ? AND organization_id = ?', [prospect.next_task_id, Number(orgId)]);
  }
  await run(
    `INSERT INTO call_logs (organization_id, lead_id, outcome, note, task_id, prev_status, prev_task_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [Number(orgId), prospect.lead_id, outcome, note || null, task && task.id, prospect.status, prospect.next_task_id]
  );
  await run('UPDATE leads SET status = ? WHERE id = ? AND organization_id = ?',
    [nextStatus(prospect.status, outcome), prospect.lead_id, Number(orgId)]);
  await run('UPDATE outreach_prospects SET next_task_id = ?, do_not_contact = ? WHERE lead_id = ?',
    [task && task.id, outcome === 'Do not contact' ? 1 : 0, prospect.lead_id]);
}

async function undoLastCall(prospect, orgId) {
  const last = await get('SELECT * FROM call_logs WHERE lead_id = ? AND organization_id = ? ORDER BY id DESC LIMIT 1',
    [prospect.lead_id, Number(orgId)]);
  if (!last) throw badRequest('There is no call to undo.');
  await run('DELETE FROM call_logs WHERE id = ?', [last.id]);
  if (last.task_id) await run('DELETE FROM tasks WHERE id = ? AND organization_id = ?', [last.task_id, Number(orgId)]);
  if (last.prev_task_id) {
    await run('UPDATE tasks SET completed = 0 WHERE id = ? AND organization_id = ?', [last.prev_task_id, Number(orgId)]);
  }
  await run('UPDATE leads SET status = ? WHERE id = ? AND organization_id = ?', [last.prev_status, prospect.lead_id, Number(orgId)]);
  await run('UPDATE outreach_prospects SET next_task_id = ?, do_not_contact = 0 WHERE lead_id = ?', [last.prev_task_id, prospect.lead_id]);
}

// ---------- routes ----------

function createOutreachRouter() {
  const router = express.Router();

  router.get('/outreach', handle(async (req, res, orgId) => res.json(await getOutreach(orgId))));

  router.post('/outreach/import', handle(async (req, res, orgId) => {
    const result = await importProspects(req.body && req.body.csv, orgId);
    return res.status(201).json(result);
  }));

  // Both call routes return the refreshed list, so logging a call costs one request.
  router.post('/outreach/:id/calls', handle(async (req, res, orgId) => {
    const prospect = await getProspect(parseId(req.params.id, 'Prospect ID'), orgId);
    if (!prospect) return res.status(404).json({ message: 'Prospect not found.' });
    if (prospect.do_not_contact) {
      return res.status(409).json({ message: 'This company asked not to be contacted.' });
    }
    await logCall(prospect, req.body, orgId);
    return res.status(201).json(await getOutreach(orgId));
  }));

  router.delete('/outreach/:id/calls/last', handle(async (req, res, orgId) => {
    const prospect = await getProspect(parseId(req.params.id, 'Prospect ID'), orgId);
    if (!prospect) return res.status(404).json({ message: 'Prospect not found.' });
    await undoLastCall(prospect, orgId);
    return res.json(await getOutreach(orgId));
  }));

  return router;
}

module.exports = { OUTCOMES, parseCsv, createOutreachRouter };
