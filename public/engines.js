// Command Center views, Website Factory and AI Engineering.
// Uses fetchJson, showError, escapeHtml and refreshDashboard from app.js.
(function enginesModule() {
  const SITE_STAGES = ['Queued', 'Copy draft', 'Building', 'QA', 'Deploying', 'Live'];
  const VIEWS = {
    command: { title: 'Command Center', eyebrow: 'Overview' },
    outreach: { title: 'HVAC Outreach', eyebrow: 'Missed-call pilot' },
    missed: { title: 'Missed Calls', eyebrow: 'Test mode' },
    engineering: { title: 'AI Engineering', eyebrow: 'Agent runs' },
    leadflow: { title: 'Leadflow', eyebrow: 'Leads and follow-ups' },
    factory: { title: 'Website Factory', eyebrow: 'Site builds' }
  };

  const el = (id) => document.getElementById(id);
  const siteForm = el('site-form');
  const runForm = el('run-form');
  const runFilter = el('run-filter');

  // ---------- views ----------

  function setView(view) {
    const target = VIEWS[view] ? view : 'command';
    document.querySelectorAll('[data-views]').forEach((section) => {
      section.hidden = section.dataset.views !== target;
    });
    document.querySelectorAll('.nav-link[data-view]').forEach((link) => {
      const active = link.dataset.view === target;
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    el('view-title').textContent = VIEWS[target].title;
    el('view-eyebrow').textContent = VIEWS[target].eyebrow;
    if (location.hash !== `#${target}`) {
      history.replaceState(null, '', `#${target}`);
    }
  }

  document.querySelectorAll('[data-view], [data-goto]').forEach((button) => {
    button.addEventListener('click', () => setView(button.dataset.view || button.dataset.goto));
  });
  setView(location.hash.slice(1));

  // ---------- helpers ----------

  function timeAgo(sqliteDate) {
    if (!sqliteDate) return '';
    const iso = sqliteDate.includes('T') ? sqliteDate : `${sqliteDate.replace(' ', 'T')}Z`;
    const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    if (Number.isNaN(minutes)) return '';
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h ago`;
    return `${Math.round(minutes / 1440)}d ago`;
  }

  const pill = (text, kind) => `<span class="pill pill-${kind}">${escapeHtml(text)}</span>`;
  const runPill = (status) => pill(status, status.toLowerCase());
  const stageKind = (stage) => (stage === 'Live' ? 'passed' : stage === 'Queued' ? 'queued' : 'running');
  const bar = (pct, kind) => `<div class="bar bar-${kind}" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><div style="width:${Number(pct) || 0}%"></div></div>`;
  const empty = (text) => `<div class="empty-state">${escapeHtml(text)}</div>`;

  async function act(request) {
    try {
      await request();
      await refreshDashboard();
    } catch (error) {
      showError(error);
    }
  }

  function send(url, method, body) {
    return fetchJson(url, { method, body: body ? JSON.stringify(body) : undefined });
  }

  // ---------- Command Center ----------

  function renderFlow(stats) {
    const funnel = stats.funnel || {};
    const sites = stats.sites || { live: 0, inBuild: 0 };
    const steps = [
      { count: stats.totalLeads || 0, label: 'leads captured', kind: 'orange' },
      { count: (funnel.Qualified || 0) + (funnel.Won || 0), label: 'qualified', kind: 'orange' },
      { count: funnel.Won || 0, label: 'won', kind: 'blue' },
      { count: sites.inBuild, label: 'sites in build', kind: 'lime' },
      { count: sites.live, label: 'live', kind: 'lime' }
    ];
    el('flow-strip').innerHTML = steps
      .map((step, index) => `
        <span class="flow-chip"><strong class="tone-${step.kind}">${step.count}</strong> ${step.label}</span>
        ${index < steps.length - 1 ? '<svg aria-hidden="true" width="18" height="12" viewBox="0 0 18 12" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M1 6h15M11 1l5 5-5 5"/></svg>' : ''}
      `)
      .join('');
  }

  function renderFunnel(stats) {
    const funnel = stats.funnel || {};
    const rows = ['New', 'Contacted', 'Qualified', 'Won'].map((status) => ({ status, count: funnel[status] || 0 }));
    const max = Math.max(1, ...rows.map((row) => row.count));
    el('cc-funnel').innerHTML = rows
      .map((row) => `
        <div class="funnel-row">
          <div class="funnel-label"><span>${row.status}</span><strong>${row.count}</strong></div>
          ${bar(Math.round((row.count / max) * 100), 'blue')}
        </div>
      `)
      .join('');
  }

  function renderCompactRuns(runs) {
    el('cc-runs').innerHTML = runs.length
      ? runs.slice(0, 5).map((run) => `
          <div class="compact-row">
            <div class="compact-main">
              <div class="compact-title">${escapeHtml(run.task)}</div>
              <div class="compact-meta">${escapeHtml(run.agent)} · ${timeAgo(run.created_at)}</div>
            </div>
            ${runPill(run.status)}
          </div>
        `).join('')
      : empty('No agent runs yet.');
  }

  function renderCompactSites(sites) {
    el('cc-sites').innerHTML = sites.length
      ? sites.slice(0, 5).map((site) => `
          <div class="compact-row compact-stack">
            <div class="compact-top">
              <div class="compact-main">
                <div class="compact-title">${escapeHtml(site.name)}</div>
                <div class="compact-meta">${escapeHtml(site.template)}</div>
              </div>
              <span class="compact-meta">${escapeHtml(site.stage)}</span>
            </div>
            ${bar(site.progress, 'lime')}
          </div>
        `).join('')
      : empty('No sites yet. Mark a lead Won to queue one.');
  }

  // ---------- Website Factory ----------

  function renderSites(sites) {
    el('site-list').innerHTML = sites.length
      ? sites.map((site) => {
          const next = SITE_STAGES[SITE_STAGES.indexOf(site.stage) + 1];
          return `
            <article class="list-item">
              <div class="item-header">
                <h4>${escapeHtml(site.name)}</h4>
                ${pill(site.stage, stageKind(site.stage))}
              </div>
              <div class="item-meta">${escapeHtml(site.template)}${site.lead_name ? ` · for ${escapeHtml(site.lead_name)}` : ''} · updated ${timeAgo(site.updated_at)}</div>
              ${bar(site.progress, 'lime')}
              ${site.url ? `<div class="item-details"><a href="${escapeHtml(site.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(site.url)}</a></div>` : ''}
              <div class="item-actions">
                ${next ? `<button class="action-btn" data-site-advance="${site.id}" data-next="${escapeHtml(next)}">Move to ${escapeHtml(next)}</button>` : ''}
                <button class="action-btn secondary" data-site-run="${site.id}">Queue agent run</button>
                <button class="delete-btn" data-site-delete="${site.id}">Delete</button>
              </div>
            </article>
          `;
        }).join('')
      : empty('No sites in the factory yet.');

    el('site-list').querySelectorAll('[data-site-advance]').forEach((button) => {
      button.addEventListener('click', () => act(() => send(`/api/sites/${button.dataset.siteAdvance}`, 'PUT', { stage: button.dataset.next })));
    });
    el('site-list').querySelectorAll('[data-site-run]').forEach((button) => {
      button.addEventListener('click', () => {
        setView('engineering');
        el('run-site-select').value = button.dataset.siteRun;
        runForm.querySelector('[name="task"]').focus();
      });
    });
    el('site-list').querySelectorAll('[data-site-delete]').forEach((button) => {
      button.addEventListener('click', () => {
        if (!window.confirm('Delete this site build? Its agent runs are kept but unlinked.')) return;
        act(() => send(`/api/sites/${button.dataset.siteDelete}`, 'DELETE'));
      });
    });
  }

  // ---------- AI Engineering ----------

  function runActions(run) {
    const buttons = [];
    if (run.status === 'Queued') buttons.push(['Running', 'Start']);
    if (run.status === 'Running') buttons.push(['Passed', 'Mark passed'], ['Failed', 'Mark failed']);
    if (run.status === 'Failed') buttons.push(['Queued', 'Retry']);
    return buttons
      .map(([status, label]) => `<button class="action-btn${status === 'Failed' ? ' secondary' : ''}" data-run-status="${run.id}" data-status="${status}">${label}</button>`)
      .join('');
  }

  function renderRuns(runs) {
    el('run-list').innerHTML = runs.length
      ? runs.map((run) => `
          <article class="list-item">
            <div class="item-header">
              <h4>${escapeHtml(run.task)}</h4>
              ${runPill(run.status)}
            </div>
            <div class="item-meta">${escapeHtml(run.agent)}${run.site_name ? ` · ${escapeHtml(run.site_name)}` : ''} · ${timeAgo(run.created_at)}</div>
            ${run.log ? `<pre class="run-log">${escapeHtml(run.log)}</pre>` : ''}
            <div class="item-actions">
              ${runActions(run)}
              <button class="delete-btn" data-run-delete="${run.id}">Delete</button>
            </div>
          </article>
        `).join('')
      : empty(runFilter.value ? `No ${runFilter.value.toLowerCase()} runs.` : 'No agent runs yet.');

    el('run-list').querySelectorAll('[data-run-status]').forEach((button) => {
      button.addEventListener('click', () => act(() => send(`/api/agent-runs/${button.dataset.runStatus}`, 'PUT', { status: button.dataset.status })));
    });
    el('run-list').querySelectorAll('[data-run-delete]').forEach((button) => {
      button.addEventListener('click', () => {
        if (!window.confirm('Delete this agent run?')) return;
        act(() => send(`/api/agent-runs/${button.dataset.runDelete}`, 'DELETE'));
      });
    });
  }

  // ---------- selects ----------

  function fillSelect(select, items, emptyLabel, labelFor) {
    const current = select.value;
    select.innerHTML = [`<option value="">${emptyLabel}</option>`]
      .concat(items.map((item) => `<option value="${item.id}"${String(item.id) === current ? ' selected' : ''}>${escapeHtml(labelFor(item))}</option>`))
      .join('');
  }

  // ---------- refresh ----------

  async function refresh(stats) {
    const [sites, allRuns, leads] = await Promise.all([
      fetchJson('/api/sites'),
      fetchJson('/api/agent-runs'),
      fetchJson('/api/leads')
    ]);
    const shownRuns = runFilter.value ? allRuns.filter((run) => run.status === runFilter.value) : allRuns;

    renderFlow(stats);
    renderFunnel(stats);
    renderCompactRuns(allRuns);
    renderCompactSites(sites);
    renderSites(sites);
    renderRuns(shownRuns);
    fillSelect(el('site-lead-select'), leads, 'No lead', (lead) => `${lead.name} — ${lead.company}`);
    fillSelect(el('run-site-select'), sites, 'No site', (site) => site.name);
  }

  siteForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const data = new FormData(siteForm);
    const name = String(data.get('name') || '').trim();
    if (!name) {
      showError(new Error('Site name is required.'));
      return;
    }
    act(async () => {
      await send('/api/sites', 'POST', {
        name,
        template: data.get('template'),
        lead_id: data.get('lead_id') ? Number(data.get('lead_id')) : null
      });
      siteForm.reset();
    });
  });

  runForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const data = new FormData(runForm);
    const task = String(data.get('task') || '').trim();
    if (!task) {
      showError(new Error('Describe the task for the agent.'));
      return;
    }
    act(async () => {
      await send('/api/agent-runs', 'POST', {
        agent: data.get('agent'),
        task,
        site_id: data.get('site_id') ? Number(data.get('site_id')) : null
      });
      runForm.reset();
    });
  });

  runFilter.addEventListener('change', () => refreshDashboard());

  window.Engines = { refresh, setView };
})();
