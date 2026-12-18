# Shift Bid: design draft

A single-page web app where a manager publishes shifts, employees rank them, and the manager computes an assignment. All exchange is by plain text and links over channels the team already has.

Working name: **Shift Match**. "Hungarian algorithm" appears only in the "How it works" section and the audit report.

## 1. Privacy: what we can claim

**Build**
- One self-contained HTML file: inline CSS and script, no dependencies, no minification. No Google Fonts or shared `style.css`; copy the theme colours in.
- A Content Security Policy `<meta>` tag first in `<head>`: `default-src 'none'`, script and style allowed by hash, `connect-src 'none'`, `form-action 'none'`.
- No cookies, `localStorage`, or service worker. Drafts are saved by copying text.
- Data in links goes after `#`, which the browser does not send to the web server.
- A download button and a published SHA-256, so IT can review one copy and run it offline.

**Limits to state in the app**
- CSP does not block every route out (for example, the page navigating elsewhere). Proof rests on the code being short enough to review.
- A hosted page can change after review. The offline copy can't.
- GitHub Pages still sees an ordinary page request (IP address, time).
- Links stay in browser history, which may sync. Assume email link scanners see the whole link.
- Browser extensions can read any page.

**So:** links carry shifts and rules only, never names, IDs or emails. The app says "this tool sends nothing", not "HIPAA/PCI compliant".

## 2. Shift format

A shift is a named repeating pattern of one or more weeks.

```
SHIFT BID: Support floor, Q1
TIMEZONE: America/Chicago
STARTS: 2027-01-04

SHIFT A "Early weekdays"  x3  priority 1
  Mon-Fri 07:00-15:30  lunch 11:00 30m  break 09:00 15m  break 13:30 15m

SHIFT B "Alternating weekend"  x1  priority 2
  Week 1: Tue-Sat 12:00-20:30
  Week 2: Sun-Thu 12:00-20:30
```

- Days not listed are off. An end time earlier than the start means the next day. Lunch and breaks are optional.
- Input is forgiving (`7a-330p`, `M-F`, tabs pasted from a spreadsheet). The app always shows its normalised reading for the manager to confirm.
- Anything it can't read is flagged by line. Nothing is silently guessed or dropped.
- Time zones: the manager's zone is authoritative. Employee local times are labelled as converted for a given week, with a warning when daylight saving differs later in the period.

## 3. Flow

1. **Manager** pastes or builds shifts, and gets an invitation: link plus the same content as text.
2. **Employee** reorders the listed shifts (no free typing), optionally auto-sorts (earliest start, weekends off, chosen days off), and copies a ballot.
3. **Manager** pastes all ballots and the roster. The app rejects ballots for a different bid version and flags duplicates, missing people, unknown names and incomplete rankings.
4. **Results:** a group summary, a message per person, an audit report, and CSV.

A ballot is readable text: bid ID, name, numbered shift list, and a short fingerprint of those lines.

## 4. Assignment rules (decided)

- No weighting by seniority or performance.
- Cost = the rank a person gave the shift. Lowest total wins.
- The tie rule is chosen at setup and shown to employees before they rank:
  - `lottery` (default): a draw seeded from all ballots. Going down the draw, each person gets their best shift that keeps the total lowest.
  - `spread`: prefer the result with fewer low choices, then the draw.
  - `order`: a list the manager fixes at setup, used in place of the draw.
- More slots than people: higher-priority shifts must be filled; the last priority level needed is filled as matching sees fit; lower ones are dropped.
- More people than slots: setup must say who goes unassigned (`lottery` or `order`).

## 5. Verification (decided)

- The manager saves the full setup (including roster) as text. Links carry only what an employee needs to rank.
- Employees type their name (and ID if asked). A ballot is plain text: bid, name, ID, ranking. No codes or check words.
- Group results lead with who got what and who is on each shift, by name. Rankings, the draw number and totals sit below a marked "details for checking" line. Real security comes from where and how the team shares these messages, not from the app.
- **Employee check:** paste the group results and your own ballot. The app confirms your ranking is unchanged and reruns the whole matching.
- Everyone compares one result code, so different people can't be sent different results.
- Audit report: cost table and "price" numbers that show no lower total exists, checkable in a spreadsheet.
- Every page and output shows the version date, with a warning not to trust a copy where it is missing or has changed. The app also says that a page cannot vouch for itself: comparing the file's SHA-256 is the stronger check.

Residual limits: in a small team, coworkers may recognise a ranking. A manager who invents extra ballots changes the headcount and the draw; employees should check the headcount. Nothing stops a manager ignoring the results.

## 6. Status

Built in `shift_bid.html`. After any edit to it: `node tools/stamp_shift_bid.js`, then `node --test tests/shift_bid.test.js`. Change `VERSION` whenever behaviour changes.

## Adversarial review (2026-12-17)

Fixed, each with a regression test or probe:
page hang from day names such as `mon-__proto__`; week-off rotations rejected; bid ID differing between browsers
for renamed time zones; smart quotes or dashes in a name voiding the ballot; wrapped ranking lines; a second
ballot in someone else's name displacing the real one; spoofable result code on the check screen; tab-separated
and "Last, First, ID" rosters; unbounded input, link and opening sizes; CSV formulas in semicolon locales;
saved-file split marker inside a ballot; browser form memory and spell-check services; a failed link leaving an
earlier bid on screen.

Open, needing a decision:
- The ORDER list can be changed after bidding. A fingerprint of it in the invitation would prevent that, at the
  cost that any later change to the list voids ballots already sent.
- The draw cannot be predicted by employees, but a manager who adds or alters ballots can re-roll it.
- A reload loses an unsent ranking (nothing is stored by design); a "leave page?" prompt would help.

## Shared names, wrong names, repeats (2026-12-18)

Name twins are normal in a call center, so a shared name is not an error. Each ballot gets a label in the results:
the name, plus the employee ID when people share a name. The app only stops when it cannot tell ballots apart.

- Same name, every ballot has a different ID: counted as different people, labelled with their IDs.
- Same name, blank or repeated IDs, or a mix: the manager sees a callout with hints for that situation (name twins,
  same person re-sent, ID typo, and so on) and an editor for each ballot. They can correct the name and ID from their
  own records, leave a ballot out, keep only one, or confirm that people are different. A reason is required.
- Any ballot can be edited from "All ballots received", for wrong-name and ID-typo cases that nothing else flags.
- Changes are plain `--- MANAGER CORRECTION ---` and `--- MANAGER SET ASIDE ---` blocks in the ballots box, so they
  are saved with the work. A ballot is identified by what it said when it arrived (name, ID, ranking, copy number).
- Every change is printed under "CHANGES THE MANAGER MADE TO BALLOTS" in the group results and in the audit report.
  Employees running Check results are told if their ballot was corrected or not counted, and why.
- Hints say when to ask for a new ballot (unreadable, older shift list) and when to send a fresh invitation to
  everyone (most ballots come from an older version of the shift list).

### Workflow (2026-12-18)

The manager sees four stages with where they are now: Received, Reconcile, Ready to match, Results. Ballots that
belong together (same name as sent, or the same name now) form a *set*. A set that needs a decision is edited as a
whole: every name, ID and count setting is held in the page until one Apply, with one reason, and a live preview of
what the results will call each ballot. Nothing is saved by a partial edit. A reconciled set stays on screen as a
finished item (what happened to each ballot and why) with "Edit this set again". "Every ballot read" is a read-only
table with a Correct button for single ballots; it never repeats the set editor for sets already being handled.

Names and IDs: every place that names a person (group results, per-person messages, audit report, proof CSV, the
manager's lists) uses "Name (ID 1042)" when the person has an ID, and just the name when they do not. Employee IDs are
not treated as secret. Only the invitation, which never contains people, leaves them out.
