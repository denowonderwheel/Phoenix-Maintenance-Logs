# HANDOFF — Phoenix tracker and Athena

For a new chat picking up this app. How Athena's server works, its setup and its variables are in
`athena-server/README.md`. This repo is public: no keys, no manual PDFs, no personal details here.

Last updated: January 2, 2027

## Going back to the version before January 2, 2027

- **One person, right away:** the link "Open the previous version", on the sign-in card and at the very bottom of
  every page, opens `previous/` (for the demo `demo/previous/`). Same database, same logins; a yellow
  bar on top leads back to the current version.
- **Everyone:** put the old pages back from commit `df0297a`, the last one before the change, then commit and push:
  `git checkout df0297a -- index.html demo/index.html`
  First look at the Dashboard of each phone and tablet: inspection changes listed there as "Not sent yet" or
  "Not saved" are only on that device, and only the current version can send them. The previous
  version's page says so too, as long as the current one is still there to open.
- Nothing was converted, so both versions read the same records, also side by side. The previous version
  doesn't know **Mark fixed** or why a ride isn't marked as cleared any more: it doesn't show them, and drops
  them from an inspection that is saved again there.
- `previous/index.html` and `demo/previous/index.html` are the pages from that commit plus the yellow bar, without the
  "Reset to seed" button. With the next bigger change, replace them (and the date in the bar) with the
  version that was online until then, or take them out together with the two links.

## Inspection records since January 2, 2027

- The form belongs to one day (`App._inspDate`) and opens filled in with that day's saved inspection.
  Saving adds to what other devices have saved in the meantime (`_syncInspForm`, `_mergeInsp`); only if two
  people changed the same check does it ask.
- What a change may do that arrives late, or meets somebody else's, is decided in one place, `_putOn`:
  - A ✗ always goes on the record. Two of them for the same check are joined, with both notes.
  - "Ride cleared to open" only counts if whoever ticked it was asked about every open ✗ that's on the record
    by then, and nobody has closed the ride again or changed the daily notes since. Otherwise it waits for an
    answer from that person, and the rest of the change is saved by itself.
  - If a ✗ comes in that whoever cleared the ride wasn't asked about, the record goes back to "not cleared" and
    says why. Taking "cleared" back never needs a question.
  - A check that was OK in the meantime and fails again is a new ✗, even with the same note. (The form keeps the
    note when somebody taps OK, so the same words come back easily.) One exception: see the gap below.
- Every change to an inspection (Save, a signature, a photo, Mark fixed) goes through `_change`. It's first written
  down on the device (localStorage, `phx-unsent:<project id>:…`), not as the finished record but as the change
  itself. `_sendUnsent` then reads the newest version from the database, puts the change on top and writes the
  result in one step (a transaction). So it doesn't matter how late a change goes out or what others have saved by
  then. The comment "CHANGES ON THEIR WAY TO THE DATABASE" in `index.html` has the details. Don't write
  to an inspection with a plain `setDoc` of what's on the form: that puts old answers back.
- A change that's waiting for a connection goes out under the login that made it, and only then. One that the
  database doesn't take (the rules refuse it, someone else has signed by now, two answers for the same check,
  the inspection was deleted) stays on the device until someone saves it or throws it away. The Dashboard
  and the inspection page list both. Supervisors and admins can also open and save other people's.
- Deleting an inspection needs a connection, and only deletes the version that's on the screen.
- **Open problems** (red card on the Dashboard): a check marked ✗ stays there until the same item is OK on a
  later inspection, or someone marks it fixed.
- New fields on an inspection, next to the ones it always had:
  - `fixes: { "<section>-<item number>": { by, byName, at, note } }`, with `undone: true` instead of the note once it
    was put back on the list. The item number is the position in `INSPECTION_SECTIONS`, like the saved checks
    themselves: add new items at the end of a section, and don't reorder them.
  - `clearance: { by, byName, at, knew, before, closed, ended }`: who cleared the ride, the ✗ they were asked about,
    and when and why it was closed again.
  - `sent`: the last 30 changes that went into it, so that none goes in twice when an answer from the
    database got lost.
- "Today" is the date on the device (`localDay()`). Don't use `toISOString()` for it: that is UTC, where in
  the evening in New York it's already tomorrow.
- **Still to do:** the database rules aren't in this repository. If they take "today" from the database's own
  clock (UTC), they refuse a mechanic's saves and signatures from 8 PM in summer and 7 PM in winter until
  midnight. The app then says so and keeps the checks on the form and on the device. The rules need the same
  local date. According to the comments in the app, they also don't let a mechanic change the checks once
  someone else has signed. A ✗ from a phone that had no connection then stays on that phone, which says to
  tell a supervisor.

- **Known gap, to close next:** the record doesn't say when a check failed. A change that waited on a device (no
  connection, or the page was closed before it went out) therefore can't tell a ✗ from a newer one with the same
  note, if somebody else had set the check to OK in between. Its OK, its "Mark fixed" or its "cleared" then counts
  for the newer ✗ as well. To close it: give each failed check a `since`, set in `_changedFields` when it goes from
  not failed to failed, and compare it in `_mergeInsp`, `_putOn` and `_fixInTheWay`.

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
