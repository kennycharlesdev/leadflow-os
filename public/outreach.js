// HVAC Outreach: the call list, the call screen and the Command Center card.
// Uses fetchJson, showError, escapeHtml and refreshDashboard from app.js.
(function outreachModule() {
  const DAILY_GOAL = 20;
  const OUTCOMES = ['No answer', 'Left voicemail', 'Call back', 'Demo booked', 'Pilot paid', 'Not interested', 'Do not contact'];
  const el = (id) => document.getElementById(id);
  const filter = el('outreach-filter');
  const message = el('outreach-message');
  let data = { prospects: [], stats: {} };
  let selectedId = null;
  let stale = false;

  const today = () => new Date().toLocaleDateString('en-CA');
  const isClosed = (item) => item.status === 'Won' || item.status === 'Lost' || item.do_not_contact === 1;
  const isDue = (item) => Boolean(item.next_date) && item.next_date <= today();

  function calledToday(item) {
    return Boolean(item.last_called_at)
      && new Date(`${item.last_called_at.replace(' ', 'T')}Z`).toLocaleDateString('en-CA') === today();
  }

  // Due follow-ups first, then companies never called (A before B before C), then retries.
  function toCall() {
    const rank = (item) => (isDue(item) ? 0 : item.calls === 0 ? 1 : 2);
    return data.prospects
      .filter((item) => !isClosed(item) && (item.next_date ? isDue(item) : !calledToday(item)))
      .sort((a, b) => rank(a) - rank(b) || a.priority.localeCompare(b.priority) || a.lead_id - b.lead_id);
  }

  function shown() {
    if (filter.value === 'call') return toCall();
    if (filter.value === 'scheduled') {
      return data.prospects.filter((item) => item.next_date && !isClosed(item)).sort((a, b) => a.next_date.localeCompare(b.next_date));
    }
    if (filter.value === 'closed') return data.prospects.filter(isClosed);
    return data.prospects;
  }

  function say(text, undoId) {
    message.textContent = text;
    if (undoId) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'link-btn';
      button.textContent = 'Undo';
      button.addEventListener('click', () => undo(undoId));
      message.append(' ', button);
    }
  }

  function renderStats() {
    const { stats } = data;
    const cards = [
      ['Calls today', `${stats.callsToday || 0} / ${DAILY_GOAL}`],
      ['Conversations', stats.conversations || 0],
      ['Demos booked', stats.demos || 0],
      ['Pilots paid', stats.pilots || 0]
    ];
    el('outreach-stats').innerHTML = cards.map(([label, value]) => `
      <article class="stat-card"><span class="label">${label}</span><span class="value">${value}</span></article>`).join('');

    const next = toCall().slice(0, 3);
    const percent = Math.min(100, Math.round(((stats.callsToday || 0) / DAILY_GOAL) * 100));
    el('cc-outreach').innerHTML = data.prospects.length
      ? `<div class="funnel-row">
          <div class="funnel-label"><span>Calls today</span><strong>${stats.callsToday || 0} / ${DAILY_GOAL}</strong></div>
          <div class="bar bar-teal" role="progressbar" aria-label="Calls today" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><div style="width:${percent}%"></div></div>
          <div class="funnel-label"><span>Demos booked: <strong>${stats.demos || 0}</strong></span><span>Pilots paid: <strong>${stats.pilots || 0}</strong></span></div>
        </div>
        ${next.length ? next.map((item) => `
          <div class="compact-row">
            <div class="compact-main">
              <div class="compact-title">${escapeHtml(item.company)}</div>
              <div class="compact-meta">${escapeHtml(item.name)} · ${escapeHtml(item.phone)}</div>
            </div>
            <span class="pill pill-queued">${isDue(item) ? 'Due' : escapeHtml(item.priority)}</span>
          </div>`).join('') : '<div class="empty-state">No one left to call right now.</div>'}`
      : '<div class="empty-state">No companies yet. Open the call list to import a CSV.</div>';
  }

  function renderCall() {
    const item = data.prospects.find((prospect) => prospect.lead_id === selectedId);
    if (!item) {
      el('outreach-call').innerHTML = `<div class="empty-state">${data.prospects.length
        ? 'Nobody left to call right now. Pick a company from the list to review it.'
        : 'Import a CSV to start calling.'}</div>`;
      return;
    }
    const named = !/^ask for/i.test(item.name);
    const greeting = named ? `Hi, is this ${item.name}?` : `Hi, could I speak with ${item.name.replace(/^ask for\s*/i, '') === 'owner' ? 'the owner' : item.name.replace(/^ask for\s*/i, '')}?`;
    const locked = item.do_not_contact === 1;
    el('outreach-call').innerHTML = `
      <div class="item-header">
        <div>
          <h3>${escapeHtml(item.company)}</h3>
          <div class="item-meta">${escapeHtml(item.name)}${item.city ? ` · ${escapeHtml(item.city)}` : ''}</div>
        </div>
        <span class="status-pill status-${escapeHtml(item.status)}">${escapeHtml(item.status)}</span>
      </div>
      ${locked ? '<p class="call-warning">Do not contact. This company asked you to stop.</p>'
        : `<a class="call-link" href="tel:+1${escapeHtml(item.phone.replace(/\D/g, '').slice(-10))}">${escapeHtml(item.phone)}</a>`}
      ${item.check_note ? `<p class="call-warning">Check first: ${escapeHtml(item.check_note)}</p>` : ''}
      <dl class="call-facts">
        ${item.noticed ? `<dt>What you noticed</dt><dd>${escapeHtml(item.noticed)}</dd>` : ''}
        ${item.last_outcome ? `<dt>Last call</dt><dd>${escapeHtml(item.last_outcome)}${item.last_note ? `: ${escapeHtml(item.last_note)}` : ''}</dd>` : ''}
        ${item.next_date ? `<dt>Next</dt><dd>${escapeHtml(item.next_step)}, ${escapeHtml(item.next_date)}</dd>` : ''}
      </dl>
      ${locked ? '' : `
      <div class="call-script">
        <p>${escapeHtml(greeting)} This is a cold call, can I take 30 seconds?</p>
        <p>I set up a text reply for HVAC companies, so when you miss a call the customer hears back right away.</p>
        ${item.opener ? `<p><strong>${escapeHtml(item.opener)}</strong></p>` : ''}
        <p>Can I show you what your customer would see? It takes 10 minutes.</p>
      </div>`}
      <div class="call-links">
        <a href="/hvac-demo.html?company=${encodeURIComponent(item.company)}" target="_blank" rel="noopener">Open their demo</a>
        ${item.website ? `<a href="${escapeHtml(item.website)}" target="_blank" rel="noopener noreferrer">Website</a>` : ''}
        ${item.source_url ? `<a href="${escapeHtml(item.source_url)}" target="_blank" rel="noopener noreferrer">Source</a>` : ''}
      </div>
      ${locked ? '' : `
      <form id="call-form" class="stack-form">
        <label><span>Their exact words</span><textarea name="note" rows="2" maxlength="2000"></textarea></label>
        <label><span>Next call or demo date</span><input name="next_date" type="date" min="${today()}" /></label>
        <div class="outcome-grid" role="group" aria-label="Call result">
          ${OUTCOMES.map((outcome) => `<button type="button" class="${outcome === 'Do not contact' ? 'delete-btn' : 'action-btn secondary'}" data-outcome="${outcome}">${outcome}</button>`).join('')}
        </div>
      </form>`}
      ${item.calls ? '<button type="button" class="link-btn" id="undo-call">Undo last call</button>' : ''}`;

    el('outreach-call').querySelectorAll('[data-outcome]').forEach((button) => {
      button.addEventListener('click', () => logCall(item, button.dataset.outcome));
    });
    const undoButton = el('undo-call');
    if (undoButton) undoButton.addEventListener('click', () => undo(item.lead_id));
  }

  function renderList() {
    const items = shown();
    el('outreach-list').innerHTML = items.length
      ? items.map((item) => `
        <button type="button" class="prospect-row" data-prospect="${item.lead_id}" aria-pressed="${item.lead_id === selectedId}">
          <span class="prospect-priority" title="Priority ${escapeHtml(item.priority)}">${escapeHtml(item.priority)}</span>
          <span class="compact-main">
            <span class="prospect-name">${escapeHtml(item.company)}</span>
            <span class="item-meta">${escapeHtml(item.name)}${item.next_date ? ` · next ${escapeHtml(item.next_date)}` : ''}</span>
          </span>
          <span class="item-meta">${escapeHtml(item.last_outcome || 'Not called')}</span>
        </button>`).join('')
      : '<div class="empty-state">Nothing here yet.</div>';
    el('outreach-list').querySelectorAll('[data-prospect]').forEach((button) => {
      button.addEventListener('click', () => {
        selectedId = Number(button.dataset.prospect);
        renderCall();
        renderList();
        el('outreach-call').scrollIntoView({ block: 'nearest' });
      });
    });
  }

  function render() {
    if (!data.prospects.some((item) => item.lead_id === selectedId)) {
      selectedId = (toCall()[0] || {}).lead_id || null;
    }
    renderStats();
    renderCall();
    renderList();
  }

  async function logCall(item, outcome) {
    const form = el('call-form');
    const nextDate = form.elements.next_date;
    if ((outcome === 'Call back' || outcome === 'Demo booked') && !nextDate.value) {
      say(`Pick a date first, then choose "${outcome}" again.`);
      nextDate.focus();
      return;
    }
    form.querySelectorAll('button').forEach((button) => { button.disabled = true; });
    try {
      data = await fetchJson(`/api/outreach/${item.lead_id}/calls`, {
        method: 'POST',
        body: JSON.stringify({ outcome, note: form.elements.note.value, next_date: nextDate.value })
      });
      stale = true;
      selectedId = (toCall()[0] || {}).lead_id || null;
      render();
      say(`Saved "${outcome}" for ${item.company}.`, item.lead_id);
    } catch (error) {
      form.querySelectorAll('button').forEach((button) => { button.disabled = false; });
      showError(error);
    }
  }

  async function undo(leadId) {
    try {
      data = await fetchJson(`/api/outreach/${leadId}/calls/last`, { method: 'DELETE' });
      stale = true;
      selectedId = leadId;
      render();
      say('Last call undone.');
    } catch (error) {
      showError(error);
    }
  }

  async function refresh() {
    data = await fetchJson('/api/outreach');
    stale = false;
    render();
  }

  el('outreach-file').addEventListener('change', async (event) => {
    const [file] = event.target.files;
    if (!file) return;
    try {
      const result = await fetchJson('/api/outreach/import', { method: 'POST', body: JSON.stringify({ csv: await file.text() }) });
      await refreshDashboard();
      say(`Added ${result.imported}. Skipped ${result.duplicates} already in LeadFlow and ${result.invalid} without a valid company or phone.`);
    } catch (error) {
      showError(error);
    } finally {
      event.target.value = '';
    }
  });

  filter.addEventListener('change', renderList);

  // Logging a call only refreshes this view. Catch the others up when one is opened.
  document.querySelectorAll('[data-view], [data-goto]').forEach((button) => {
    button.addEventListener('click', () => {
      if (stale && (button.dataset.view || button.dataset.goto) !== 'outreach') {
        stale = false;
        refreshDashboard();
      }
    });
  });

  window.Outreach = { refresh };
})();
