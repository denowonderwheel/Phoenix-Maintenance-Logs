# HANDOFF — Phoenix tracker and Athena

For a new chat picking up this app. How Athena's server works, its setup and its variables are in
`athena-server/README.md`. This repo is public: no keys, no manual PDFs, no personal details here.

Last updated: December 27, 2026

## Parked: emailing admins about Athena's limits

Discussed December 27, 2026 and left for later, to revisit if need be. **Not built.**

- Today, an alert that Athena has paused for someone (the $15 a day safety stop), or is close to the
  monthly limit, only shows on the tracker's Dashboard. Nobody hears about it with the app closed.
- The idea: Athena's server emails the admins when someone reaches the safety stop, and at 80% and
  100% of the monthly limit. The pause works without it.
- It needs an email service key in Railway (athena → Variables), added by the owner. The park's
  scheduling app already uses Brevo, so the same account may do; check the plan first.
- Where it would go: `recordSpend` in `athena-server/athena.ts`, where the stop is recorded.

How the limits work today is in `athena-server/README.md` under "Spending and the monthly limit".

## To revisit in the spring, when the park opens
- Keeping Athena's instructions ready for 3 hours instead of 1.
- Comparing a cheaper model's answers with the current one.
- Going over the questions she couldn't answer.
