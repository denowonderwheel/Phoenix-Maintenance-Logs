# HANDOFF — Phoenix tracker and Athena

For a new chat picking up this app. How Athena's server works, its setup and its variables are in
`athena-server/README.md`. This repo is public: no keys, no manual PDFs, no personal details here.

Last updated: December 27, 2026

## Parked: what happens at Athena's spending limit

Discussed December 27, 2026 and left for later. **None of this is built.** Check with the owner
before starting.

**How it works today**
- At the $100 monthly cap (all users together) Athena refuses new questions until the month resets.
  A question under way may finish, up to $2 over. Manuals, manual search and the tracker still work.
- Supervisors and admins see a dashboard warning from 80%. Raising the cap means changing
  `ATHENA_MONTHLY_CAP_USD` in Railway.
- The daily limits (`DAILY_REQUESTS_PER_USER`, `DAILY_REQUESTS_TOTAL`, `DAILY_PAGES_PER_USER`,
  `DAILY_CLIPS_PER_USER`) are still on. They are counted in memory, so they start over whenever she sleeps.

**What the owner chose**
1. Remove the old daily limits. Keep the $100 monthly cap and the monthly natural-voice limit.
2. At the cap, send questions to the free manual search (a list of matching pages) instead of refusing.
3. An "Add more" button for admins that raises the cap for that month only ($25 a tap was suggested).
4. Hands-free: after 10 questions in a row with no touch, stop listening and show "Tap 🎤 to keep
   going". The worry is a phone left in hands-free that keeps hearing a radio or people talking.
5. A safety stop at $15 a day per person, admins included. It pauses that person only; they still get
   manual search. Keep the count in the bucket with the monthly tally, so sleeping doesn't clear it.
   Admins see an alert in the app and a "Let them continue" button.

**Suggested, not decided**
- Email admins when someone reaches the $15 stop, and at 80% and 100% of the monthly cap. Without it,
  an alert is only seen when an admin opens the app. It needs an email service key in Railway.
- "Let them continue" should ask to confirm, not work by voice, and add only another $15, so a stuck
  admin phone can't unlock itself.

## To revisit in the spring, when the park opens
- Keeping Athena's instructions ready for 3 hours instead of 1.
- Comparing a cheaper model's answers with the current one.
- Going over the questions she couldn't answer.
