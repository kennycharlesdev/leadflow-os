// Website Factory (sites) and AI Engineering (agent runs).
// Every query is scoped to the signed-in user's organization, like leads and tasks.

const express = require('express');
const { run, get, all, getLeadById, recordWorkflowEvent } = require('./db');

const SITE_STAGES = ['Queued', 'Copy draft', 'Building', 'QA', 'Deploying', 'Live'];
// Progress a site shows when it moves to a stage and no explicit progress is given.
const STAGE_PROGRESS = { Queued: 0, 'Copy draft': 20, Building: 45, QA: 80, Deploying: 95, Live: 100 };
const RUN_STATUSES = ['Queued', 'Running', 'Passed', 'Failed'];
const FINISHED_STATUSES = new Set(['Passed', 'Failed']);
const DEFAULT_TEMPLATE = 'Starter · 5 pages';

// ---------- data access ----------

async function getSites(organizationId, { stage = '' } = {}) {
  const params = [Number(organizationId)];
  let sql = `SELECT s.*, l.name AS lead_name, l.company AS lead_company
    FROM sites s LEFT JOIN leads l ON l.id = s.lead_id
    WHERE s.organization_id = ?`;
  if (stage) {
    sql += ' AND s.stage = ?';
    params.push(stage);
  }
  sql += ' ORDER BY s.updated_at DESC, s.id DESC';
  return all(sql, params);
}

async function getSiteById(id, organizationId) {
  return get('SELECT * FROM sites WHERE id = ? AND organization_id = ?', [id, Number(organizationId)]);
}

async function createSite(data, organizationId) {
  const stage = data.stage || 'Queued';
  const progress = data.progress ?? STAGE_PROGRESS[stage];
  const result = await run(
    `INSERT INTO sites (organization_id, lead_id, name, template, stage, progress, url)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [Number(organizationId), data.lead_id || null, data.name, data.template || DEFAULT_TEMPLATE, stage, progress, data.url || null]
  );
  return getSiteById(result.id, organizationId);
}

async function updateSite(id, data, organizationId) {
  const fields = [];
  const params = [];
  for (const key of ['lead_id', 'name', 'template', 'stage', 'progress', 'url']) {
    if (data[key] !== undefined) {
      fields.push(`${key} = ?`);
      params.push(data[key] === '' ? null : data[key]);
    }
  }
  // Moving stage without saying how far along it is snaps progress to that stage's default.
  if (data.stage !== undefined && data.progress === undefined) {
    fields.push('progress = ?');
    params.push(STAGE_PROGRESS[data.stage]);
  }
  if (fields.length) {
    fields.push("updated_at = datetime('now')");
    await run(`UPDATE sites SET ${fields.join(', ')} WHERE id = ? AND organization_id = ?`, [...params, id, Number(organizationId)]);
  }
  return getSiteById(id, organizationId);
}

async function deleteSite(id, organizationId) {
  await run('DELETE FROM sites WHERE id = ? AND organization_id = ?', [id, Number(organizationId)]);
}

async function getAgentRuns(organizationId, { status = '', siteId = null } = {}) {
  const params = [Number(organizationId)];
  let sql = `SELECT r.*, s.name AS site_name
    FROM agent_runs r LEFT JOIN sites s ON s.id = r.site_id
    WHERE r.organization_id = ?`;
  if (status) {
    sql += ' AND r.status = ?';
    params.push(status);
  }
  if (siteId) {
    sql += ' AND r.site_id = ?';
    params.push(Number(siteId));
  }
  sql += ' ORDER BY r.created_at DESC, r.id DESC LIMIT 50';
  return all(sql, params);
}

async function getAgentRunById(id, organizationId) {
  return get('SELECT * FROM agent_runs WHERE id = ? AND organization_id = ?', [id, Number(organizationId)]);
}

async function createAgentRun(data, organizationId) {
  const status = data.status || 'Queued';
  const result = await run(
    `INSERT INTO agent_runs (organization_id, site_id, agent, task, status, log, finished_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [Number(organizationId), data.site_id || null, data.agent, data.task, status, data.log || null,
      FINISHED_STATUSES.has(status) ? new Date().toISOString() : null]
  );
  return getAgentRunById(result.id, organizationId);
}

async function updateAgentRun(id, data, organizationId) {
  const fields = [];
  const params = [];
  for (const key of ['site_id', 'agent', 'task', 'status', 'log']) {
    if (data[key] !== undefined) {
      fields.push(`${key} = ?`);
      params.push(data[key] === '' ? null : data[key]);
    }
  }
  if (data.status !== undefined) {
    fields.push('finished_at = ?');
    params.push(FINISHED_STATUSES.has(data.status) ? new Date().toISOString() : null);
  }
  if (fields.length) {
    await run(`UPDATE agent_runs SET ${fields.join(', ')} WHERE id = ? AND organization_id = ?`, [...params, id, Number(organizationId)]);
  }
  return getAgentRunById(id, organizationId);
}

async function deleteAgentRun(id, organizationId) {
  await run('DELETE FROM agent_runs WHERE id = ? AND organization_id = ?', [id, Number(organizationId)]);
}

// Counts for the Command Center: lead funnel, sites by stage, today's agent runs.
async function getEngineStats(organizationId) {
  const orgId = Number(organizationId);
  const funnelRows = await all('SELECT status, COUNT(*) AS count FROM leads WHERE organization_id = ? GROUP BY status', [orgId]);
  const stageRows = await all('SELECT stage, COUNT(*) AS count FROM sites WHERE organization_id = ? GROUP BY stage', [orgId]);
  const runRows = await all(
    "SELECT status, COUNT(*) AS count FROM agent_runs WHERE organization_id = ? AND created_at >= date('now') GROUP BY status",
    [orgId]
  );

  const tally = (rows, key, names) => Object.fromEntries(
    names.map((name) => [name, Number((rows.find((row) => row[key] === name) || { count: 0 }).count)])
  );

  const funnel = tally(funnelRows, 'status', ['New', 'Contacted', 'Qualified', 'Won', 'Lost']);
  const byStage = tally(stageRows, 'stage', SITE_STAGES);
  const runsToday = tally(runRows, 'status', RUN_STATUSES);
  const totalSites = SITE_STAGES.reduce((sum, stage) => sum + byStage[stage], 0);

  return {
    funnel,
    sites: { total: totalSites, live: byStage.Live, inBuild: totalSites - byStage.Live, byStage },
    agentRuns: { today: RUN_STATUSES.reduce((sum, status) => sum + runsToday[status], 0), byStatus: runsToday }
  };
}

// The glue between the engines: a lead that becomes Won gets a site queued in the
// factory and a first agent run to draft its copy. Does nothing if the lead already has a site,
// or if it came from outreach: those customers bought missed-call recovery, not a website.
async function queueSiteForWonLead(lead) {
  if (!lead || lead.status !== 'Won') {
    return null;
  }
  if (await get('SELECT lead_id FROM outreach_prospects WHERE lead_id = ?', [lead.id])) {
    return null;
  }
  const existing = await get('SELECT id FROM sites WHERE lead_id = ? AND organization_id = ?', [lead.id, lead.organization_id]);
  if (existing) {
    return null;
  }

  const site = await createSite({ lead_id: lead.id, name: lead.company, stage: 'Queued' }, lead.organization_id);
  await createAgentRun({ site_id: site.id, agent: 'Copy agent', task: `Draft site copy for ${lead.company}` }, lead.organization_id);
  await recordWorkflowEvent(lead.organization_id, 'site_queued', { leadId: lead.id, siteId: site.id });
  return site;
}

// ---------- validation ----------

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : value;
}

function pickFields(data, names) {
  const out = {};
  for (const name of names) {
    if (Object.prototype.hasOwnProperty.call(data || {}, name)) {
      out[name] = trimmed(data[name]);
    }
  }
  return out;
}

function optionalId(value, label) {
  if (value === undefined) return { value: undefined };
  if (value === null || value === '') return { value: null };
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) return { error: `${label} must be a positive integer.` };
  return { value: id };
}

function validateSite(data, { allowPartial = false } = {}) {
  const payload = pickFields(data, ['lead_id', 'name', 'template', 'stage', 'progress', 'url']);

  if (!allowPartial && !payload.name) return { error: 'Site name is required.' };
  if (payload.name !== undefined && !String(payload.name || '').trim()) return { error: 'Site name cannot be empty.' };
  if (payload.name && String(payload.name).length > 120) return { error: 'Site name must be 120 characters or fewer.' };
  if (payload.template !== undefined && !String(payload.template || '').trim()) return { error: 'Template cannot be empty.' };
  if (payload.stage !== undefined && !SITE_STAGES.includes(payload.stage)) {
    return { error: `Stage must be one of ${SITE_STAGES.join(', ')}.` };
  }
  if (payload.progress !== undefined) {
    const progress = Number(payload.progress);
    if (!Number.isInteger(progress) || progress < 0 || progress > 100) {
      return { error: 'Progress must be a whole number from 0 to 100.' };
    }
    payload.progress = progress;
  }
  if (payload.url !== undefined && payload.url !== null && payload.url !== '') {
    let parsed;
    try {
      parsed = new URL(String(payload.url));
    } catch (error) {
      return { error: 'Site URL must be a valid http or https address.' };
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      return { error: 'Site URL must be a valid http or https address.' };
    }
  }

  const leadId = optionalId(payload.lead_id, 'Lead ID');
  if (leadId.error) return { error: leadId.error };
  if (leadId.value !== undefined) payload.lead_id = leadId.value;

  return { normalized: payload };
}

function validateAgentRun(data, { allowPartial = false } = {}) {
  const payload = pickFields(data, ['site_id', 'agent', 'task', 'status', 'log']);

  if (!allowPartial) {
    if (!payload.agent) return { error: 'Agent name is required.' };
    if (!payload.task) return { error: 'Task description is required.' };
  }
  if (payload.agent !== undefined && !String(payload.agent || '').trim()) return { error: 'Agent name cannot be empty.' };
  if (payload.task !== undefined && !String(payload.task || '').trim()) return { error: 'Task description cannot be empty.' };
  if (payload.status !== undefined && !RUN_STATUSES.includes(payload.status)) {
    return { error: `Status must be one of ${RUN_STATUSES.join(', ')}.` };
  }
  if (payload.log && String(payload.log).length > 20000) return { error: 'Log must be 20,000 characters or fewer.' };

  const siteId = optionalId(payload.site_id, 'Site ID');
  if (siteId.error) return { error: siteId.error };
  if (siteId.value !== undefined) payload.site_id = siteId.value;

  return { normalized: payload };
}

// ---------- routes ----------

function parseId(value, label) {
  const id = Number.parseInt(value, 10);
  if (!Number.isInteger(id) || id <= 0 || String(id) !== String(value)) {
    const error = new Error(`${label} must be a positive integer.`);
    error.status = 400;
    throw error;
  }
  return id;
}

// Wraps a handler: requires a signed-in user and turns thrown errors into JSON responses.
// (Auth is checked here rather than with router.use so unknown /api paths still 404.)
function handle(fn) {
  return async (req, res) => {
    if (!req.session || !req.session.user) {
      return res.status(401).json({ message: 'Authentication required.' });
    }
    try {
      await fn(req, res, req.session.user.organization_id);
    } catch (error) {
      res.status(error.status || 500).json({ message: error.status ? error.message : 'Unexpected server error.' });
    }
  };
}

function createEnginesRouter() {
  const router = express.Router();

  // A lead or site referenced by id must belong to the caller's organization.
  async function checkLinks(payload, orgId, res) {
    if (payload.lead_id && !(await getLeadById(payload.lead_id, orgId))) {
      res.status(404).json({ message: 'Lead not found.' });
      return false;
    }
    if (payload.site_id && !(await getSiteById(payload.site_id, orgId))) {
      res.status(404).json({ message: 'Site not found.' });
      return false;
    }
    return true;
  }

  router.get('/sites', handle(async (req, res, orgId) => {
    const stage = trimmed(req.query.stage) || '';
    if (stage && !SITE_STAGES.includes(stage)) {
      return res.status(400).json({ message: `Stage must be one of ${SITE_STAGES.join(', ')}.` });
    }
    return res.json(await getSites(orgId, { stage }));
  }));

  router.get('/sites/:id', handle(async (req, res, orgId) => {
    const site = await getSiteById(parseId(req.params.id, 'Site ID'), orgId);
    if (!site) return res.status(404).json({ message: 'Site not found.' });
    return res.json(site);
  }));

  router.post('/sites', handle(async (req, res, orgId) => {
    const validation = validateSite(req.body);
    if (validation.error) return res.status(400).json({ message: validation.error });
    if (!(await checkLinks(validation.normalized, orgId, res))) return undefined;
    const site = await createSite(validation.normalized, orgId);
    await recordWorkflowEvent(orgId, 'site_created', { siteId: site.id });
    return res.status(201).json(site);
  }));

  router.put('/sites/:id', handle(async (req, res, orgId) => {
    const id = parseId(req.params.id, 'Site ID');
    const site = await getSiteById(id, orgId);
    if (!site) return res.status(404).json({ message: 'Site not found.' });
    const validation = validateSite(req.body, { allowPartial: true });
    if (validation.error) return res.status(400).json({ message: validation.error });
    if (!(await checkLinks(validation.normalized, orgId, res))) return undefined;
    const updated = await updateSite(id, validation.normalized, orgId);
    if (updated.stage !== site.stage) {
      await recordWorkflowEvent(orgId, 'site_stage_changed', { siteId: id, from: site.stage, to: updated.stage });
    }
    return res.json(updated);
  }));

  router.delete('/sites/:id', handle(async (req, res, orgId) => {
    const id = parseId(req.params.id, 'Site ID');
    if (!(await getSiteById(id, orgId))) return res.status(404).json({ message: 'Site not found.' });
    await deleteSite(id, orgId);
    return res.json({ message: 'Site deleted successfully.' });
  }));

  router.get('/agent-runs', handle(async (req, res, orgId) => {
    const status = trimmed(req.query.status) || '';
    if (status && !RUN_STATUSES.includes(status)) {
      return res.status(400).json({ message: `Status must be one of ${RUN_STATUSES.join(', ')}.` });
    }
    const siteId = req.query.siteId ? parseId(req.query.siteId, 'Site ID') : null;
    return res.json(await getAgentRuns(orgId, { status, siteId }));
  }));

  router.post('/agent-runs', handle(async (req, res, orgId) => {
    const validation = validateAgentRun(req.body);
    if (validation.error) return res.status(400).json({ message: validation.error });
    if (!(await checkLinks(validation.normalized, orgId, res))) return undefined;
    return res.status(201).json(await createAgentRun(validation.normalized, orgId));
  }));

  router.put('/agent-runs/:id', handle(async (req, res, orgId) => {
    const id = parseId(req.params.id, 'Run ID');
    if (!(await getAgentRunById(id, orgId))) return res.status(404).json({ message: 'Agent run not found.' });
    const validation = validateAgentRun(req.body, { allowPartial: true });
    if (validation.error) return res.status(400).json({ message: validation.error });
    if (!(await checkLinks(validation.normalized, orgId, res))) return undefined;
    return res.json(await updateAgentRun(id, validation.normalized, orgId));
  }));

  router.delete('/agent-runs/:id', handle(async (req, res, orgId) => {
    const id = parseId(req.params.id, 'Run ID');
    if (!(await getAgentRunById(id, orgId))) return res.status(404).json({ message: 'Agent run not found.' });
    await deleteAgentRun(id, orgId);
    return res.json({ message: 'Agent run deleted successfully.' });
  }));

  return router;
}

module.exports = {
  SITE_STAGES,
  RUN_STATUSES,
  handle,
  parseId,
  createEnginesRouter,
  getEngineStats,
  queueSiteForWonLead
};
