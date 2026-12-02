# Changelog

## Unreleased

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
