# Changelog

## Unreleased

- Added Missed Calls in test mode: start a pretend missed call, text back as the customer, and see the job a tech would
  get (`/api/missed-calls`). Nothing is sent to anyone. Emergencies and STOP get fixed replies. The other replies are
  written by Claude when `ANTHROPIC_API_KEY` is set and use scripted questions when it isn't.
- Added HVAC Outreach: CSV import, a call screen, call logging with undo, automatic follow-ups, do-not-contact
  protection, an owner demo page and a Command Center card (`/api/outreach`).
- Outreach leads marked Won don't queue a website build, and importing a list doesn't send HQ webhooks.
- The startup backup retries when Windows briefly locks the database file.

- Turned the dashboard into a command center with four views: Command Center, AI Engineering, Leadflow and
  Website Factory, restyled to match the design in `docs/design/`.
- Added Website Factory: site builds with a template, stage (`Queued` → `Live`), progress and URL (`/api/sites`).
- Added AI Engineering: a log of agent runs with `Queued`, `Running`, `Passed` and `Failed` status (`/api/agent-runs`).
- A lead that becomes Won now queues a site for it and a first copy-agent run, once per lead.
- `GET /api/dashboard` also returns the lead funnel, sites by stage and today's agent runs.
- Added 10 tests for the new routes, including organization isolation and the Won-lead automation.

- Hardened the database initializer to prevent duplicate-column migration failures during app restarts.
- Added a local auth foundation with registration, login, logout, session handling, and protected admin routes.
- Added stricter validation for lead and task payloads.
- Added security headers, CORS restrictions, and rate limiting.
- Added automated API regression tests for auth and validation.
- Added a sign-in / create-account screen to the dashboard, which now sends the CSRF token on every save, edit and delete.
- Added tests that requests without a valid CSRF token are rejected.
- Added a text-message consent checkbox on leads, stored with each lead.
- Added an optional, best-effort webhook that tells HQ about new leads (`HQ_WEBHOOK_URL`, `HQ_WEBHOOK_KEY`,
  `HQ_WEBHOOK_ORG_ID`), with one retry and a 5-second timeout per attempt.

## V0.1.0

- Initial LeadFlow OS CRM MVP with leads, follow-up tasks, dashboard stats, search/filter, and SQLite persistence.
