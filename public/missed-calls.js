// Missed Calls, test mode: play the customer, watch the job fill in.
// Uses fetchJson, showError and escapeHtml from app.js, and setView from engines.js.
(function missedCallsModule() {
  const SOURCE_LABELS = { fixed: 'Fixed message', script: 'Scripted question', ai: 'Written by AI' };
  const URGENCY_PILLS = { Emergency: 'failed', Urgent: 'running', Routine: 'passed', Unknown: 'queued' };
  const STATUS_LABELS = { Collecting: 'Still collecting details', Ready: 'Ready for a tech', Handled: 'Handled' };

  const el = (id) => document.getElementById(id);
  const replyForm = el('missed-reply');
  const input = replyForm.elements.body;
  let data = { ai: false, calls: [] };
  let selectedId = null;
  let pending = null; // the text being answered, shown right away

  const selected = () => data.calls.find((call) => call.id === selectedId);
  const pill = (call) => `<span class="pill pill-${URGENCY_PILLS[call.urgency]}">${call.urgency === 'Unknown' ? 'Urgency unknown' : call.urgency}</span>`;
  const bubble = (sender, body, label) => `<div class="bubble bubble-${sender}"><p>${escapeHtml(body)}</p><small>${label}</small></div>`;

  function renderChat() {
    const call = selected();
    const chat = el('missed-chat');
    replyForm.hidden = !call || call.status === 'Handled';
    if (!call) {
      chat.innerHTML = '<div class="empty-state">Start a test call to see the first text.</div>';
      return;
    }
    chat.innerHTML = call.messages
      .map((message) => bubble(message.sender, message.body, message.sender === 'customer' ? 'Customer (you)' : SOURCE_LABELS[message.source]))
      .join('')
      + (pending && pending.id === call.id ? `${bubble('customer', pending.text, 'Customer (you)')}<div class="item-meta">Writing a reply…</div>` : '')
      + (call.opted_out ? '<div class="item-meta">Opted out. The customer gets no more replies.</div>' : '');
    chat.scrollTop = chat.scrollHeight;
  }

  function renderJobs() {
    el('missed-jobs').innerHTML = data.calls.length
      ? data.calls.map((call) => `
        <article class="list-item${call.urgency === 'Emergency' && call.status !== 'Handled' ? ' is-emergency' : ''}${call.id === selectedId ? ' is-selected' : ''}">
          <div class="item-header">
            <div>
              <h4>${escapeHtml(call.problem || 'Problem not given yet')}</h4>
              <div class="item-meta">${STATUS_LABELS[call.status]} · ${escapeHtml(call.company)}</div>
            </div>
            ${pill(call)}
          </div>
          <div class="item-details">
            <span>Address: ${escapeHtml(call.address || 'not given yet')}</span>
            <span>Call back: ${escapeHtml(call.customer_name ? `${call.customer_name}, ` : '')}${escapeHtml(call.customer_phone)}</span>
          </div>
          <div class="item-actions">
            <button type="button" class="action-btn secondary" data-open="${call.id}">Show texts</button>
            <button type="button" class="action-btn" data-status="${call.status === 'Handled' ? 'Ready' : 'Handled'}" data-id="${call.id}">${call.status === 'Handled' ? 'Reopen' : 'Mark handled'}</button>
            <button type="button" class="delete-btn" data-delete="${call.id}">Delete test</button>
          </div>
        </article>`).join('')
      : '<div class="empty-state">No test jobs yet.</div>';
  }

  function renderCommandCenter() {
    const open = data.calls.filter((call) => call.status === 'Ready').slice(0, 4);
    el('cc-missed').innerHTML = open.length
      ? open.map((call) => `
        <div class="compact-row">
          <div class="compact-main">
            <div class="compact-title">${escapeHtml(call.problem || 'Needs a call back')}</div>
            <div class="compact-meta">${escapeHtml(call.company)}</div>
          </div>
          ${pill(call)}
        </div>`).join('')
      : '<div class="empty-state">No test jobs waiting.</div>';
  }

  function render() {
    if (!selected()) selectedId = data.calls.length ? data.calls[0].id : null;
    el('missed-ai').textContent = data.ai
      ? 'AI replies are on. Each one is billed to your Claude account.'
      : 'AI replies are off, so you will see scripted questions.';
    renderChat();
    renderJobs();
    renderCommandCenter();
  }

  async function request(url, method, body) {
    try {
      data = await fetchJson(url, { method, body: body ? JSON.stringify(body) : undefined });
      return data;
    } catch (error) {
      showError(error);
      return null;
    }
  }

  el('missed-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = event.target.querySelector('button');
    button.disabled = true;
    const result = await request('/api/missed-calls', 'POST', Object.fromEntries(new FormData(event.target)));
    button.disabled = false;
    if (!result) return;
    selectedId = result.id;
    render();
    input.focus();
  });

  // The box stays usable while a reply is being written, so an emergency can still get through.
  replyForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const text = input.value.trim();
    const call = selected();
    if (!text || !call) return;
    const mine = { id: call.id, text };
    pending = mine;
    input.value = '';
    renderChat();
    const result = await request(`/api/missed-calls/${call.id}/messages`, 'POST', { body: text });
    if (pending === mine) pending = null;
    if (!result && !input.value) input.value = text;
    render();
    input.focus();
  });

  el('missed-jobs').addEventListener('click', async (event) => {
    const { open, status, id, delete: deleteId } = event.target.dataset;
    if (open) {
      selectedId = Number(open);
      render();
      el('missed-chat').scrollIntoView({ block: 'nearest' });
    } else if (status) {
      if (await request(`/api/missed-calls/${id}`, 'PUT', { status })) render();
    } else if (deleteId && window.confirm('Delete this test call and its texts?')) {
      if (await request(`/api/missed-calls/${deleteId}`, 'DELETE')) render();
    }
  });

  async function refresh() {
    data = await fetchJson('/api/missed-calls');
    render();
  }

  window.MissedCalls = { refresh };
})();
