# Holiday double pay and the HR pay sheet — design

Date: 2026-12-12 · Site: kaitet-group.upande.com (Kaitet) · App: work_management

## Why

HR checks every worker's pay before it goes to payroll. Today they sign off a
**payroll check** (Work Payment screen → Payroll checks tab) that lists *issues*
— duplicates, unfinished approvals, off-day pay — but never shows them what each
worker is actually being paid. They need an Excel-like sheet, one row per worker,
and a click-through breakdown of where each figure came from.

At the same time, Kaitet's rule is that **a worker who shows up to work on a
national holiday is paid double**. The app does not do this today: holiday work
goes through an off-day request, and once a farm manager approves it, it is paid
at the normal rate. Jamhuri Day (12 Dec), Christmas (25 Dec) and Boxing Day
(26 Dec) fall in the current pay month, so the rule should be live before the
December payroll check.

The two are one piece of work: the holiday extra is a new pay figure, and HR's
sheet is where it gets checked.

## Goals

1. Work recorded on a **national holiday** pays **twice** what the day earned
   (task pay × 2, day wage × 2, hourly pay × 2), when the worker has a check-in
   scan that day.
2. HR sees a worker-by-worker pay sheet inside each payroll check, with a
   "Holiday extra" column, and can open any worker for a full breakdown.
3. Every screen and total (payment runs, Additional Salary, dashboards, budgets)
   agrees on the doubled amount, because there is one stored figure.

## Non-goals

- Weekly off days (a worker's normal rest day) stay at normal pay.
- Salaried staff: their pay goes through ERPNext payroll, not task pay; not
  doubled here.
- No change to who approves holiday work: the farm manager's off-day request
  approval stays exactly as it is.
- No read-only copy of the sheet on the People card of the dashboard (possible
  later; not now).

## Anti-goals (would be a failure even if it "works")

- A holiday day doubled without a scan and without HR deciding it.
- The sheet showing a total that differs from what the payment run sends to
  payroll.
- Doubling a day twice (e.g. recalculating the extra on an amount that already
  includes it).

## Facts this rests on (checked on live 2026-12-12)

- Employee holiday lists (e.g. "Sunday Week Off 2026", 982 active workers) hold
  both weekly offs (`Holiday.weekly_off = 1`) and the 11 Kenyan national holidays
  (`weekly_off = 0`). "Local Holidays 2026" holds the national holidays only.
- **228 active employees have no holiday list.**
- Work on any date in a worker's holiday list cannot be entered directly; it
  needs a `Work Off Day Request`, decided by that farm's FM (or GM)
  (`api/actuals.py`, actions `od_request` / `od_decide`).
- Pay is stored per worker-day on `Work Actuals Employee.amount`
  (= quantity × unit value, computed at entry in `api/actuals.py` ~line 1826).
  Payment runs and the Additional Salary sum these amounts.
- Payroll check already flags "Paid on an off day or holiday" (`off_paid`,
  `api/payment.py` ~4200).
- Scan coverage is ≥98% on every farm (Employee Checkin from the biometric
  devices via Node-RED; backlogs can deliver scans hours late).

## Approaches considered

**A. Store the extra on the worker-day row (chosen).** New field
`holiday_extra` on `Work Actuals Employee`; `amount` = base + extra. The extra is
set when the row is written and re-evaluated when the payroll check is built and
refreshed (late scans), and when HR overrides. Everything downstream already sums
`amount`, so payment runs, Additional Salary and dashboards follow with no change.
Trade-off: the stored amount can change after entry (until the row is stamped
into a payroll check).

**B. Add the extra only at payment time.** Rows stay at normal pay; the payment
run adds a holiday line. Scans are settled by then, but dashboards, budgets and
the sheet before payment show the un-doubled figure — two numbers that disagree.
Rejected (anti-goal 2).

**C. Separate ERPNext salary component ("Holiday pay") via its own Additional
Salary.** Clean in payroll, but needs a new component and a second Additional
Salary per worker per week (hrms allows one per component/date), and WM's own
screens still wouldn't show it. Rejected as more moving parts for the same result.

The user handed over the how ("finish"); A is the builder's call, recorded here.

## Design

### 1. The holiday rule (server)

A worker-day qualifies for the holiday extra when **all** hold:

- `work_date` is a national holiday for the worker: a `Holiday` row with
  `weekly_off = 0` in the employee's `holiday_list`; if the employee has no
  holiday list, the company's `default_holiday_list`, and failing that a
  Settings field `national_holiday_list` (default "Local Holidays 2026" on
  Kaitet; the builder makes it a Link to Holiday List).
- `work_date` is on or after the Settings date `holiday_pay_from`
  (**2026-12-12**, user's decision: from today, so Jamhuri Day counts; earlier
  holidays such as Mashujaa Day stay at normal pay even if entered late).
- the row counts in payroll (`count_in_payroll = 1`) — so salaried / non-payable
  staff are excluded by the existing test. **Every kind of paid row doubles**
  (user's decision): task pay, hourly pay including 12-hour guard shifts, and the
  387 present-no-work day pay (`absent_pay.py` and the day-pay path must apply
  the rule too).
- the worker has at least one `Employee Checkin` on that date (any log type),
  **or** HR has approved the double for that row (see 3).

Then `holiday_extra = base amount` (i.e. ×2 total) and
`amount = base + holiday_extra`. Base is what the row would pay without the rule
(qty × unit value, including the existing weekend-hours scaling). A new field
`holiday_status` records why: `Doubled`, `No scan — not doubled`,
`HR approved double`, `HR refused double`, or blank (not a holiday).

Where it runs (one shared function in a new module `work_management/holiday_pay.py`,
with the inlined mirror copy where the Server Script sandbox requires it — see
the repo rules for `api/` generation):

- when actuals rows are written (the code around `row.amount = amt`);
- when a payroll check is created or refreshed, for every row in its dates not
  yet stamped by an earlier check — this picks up scans that arrived late;
- never once the row's payroll check has reached **Approved** (or later), or
  the row is `paid = 1` / has a `payment_ref`. Rows stamped at farm approval stay
  open until then (user's decision): a late scan or HR's decision may still
  change a farm's total after its FM approved it. No re-approval; the sheet and
  the farm's line in the check show "changed after FM approval: +N KES" so the FM
  can see it.

Always compute from base, never from the current amount (anti-goal 3):
`base = amount - holiday_extra` before re-evaluating.

Settings: `holiday_double_pay` (Check, default 1 on migrate for Kaitet — builder
decides the default for other sites; off is safer), `holiday_pay_multiplier`
(Float, default 2) so "double" is one place, `national_holiday_list` (Link),
`holiday_pay_from` (Date, 2026-12-12 on Kaitet).

### 2. Existing off-day flow

Unchanged. Holiday work still needs the FM-approved off-day request before it can
be recorded; the extra is applied when the row is written afterwards. The payroll
check's `off_paid` issue should no longer list national-holiday rows that are
`Doubled` (they are expected); it keeps listing weekly-off pay and
`No scan — not doubled` holiday rows.

### 3. HR pay sheet inside the payroll check

On the Work Payment screen → Payroll checks → open a check: a new **Pay sheet**
tab beside the existing issue groups. Visible to everyone who can open the check
(FMs see their farm's rows only, as the check already scopes).

One row per worker for the check's dates, all farms in the check:

| Column | Meaning |
|---|---|
| Worker | name + ID, employment type |
| Farm | main farm (+N if several) |
| Days | worker-days recorded |
| Activities | count; hover lists them |
| Qty | total output (mixed units shown per activity in the breakdown) |
| Base pay | sum of amount − holiday_extra |
| Holiday extra | sum of holiday_extra; amber if any `No scan` day |
| Total | sum of amount — must equal what the payment run will send |
| Flags | open issues from the check for this worker (duplicates, no scan, off-day, qty flag) |

Excel-like: sticky header and first column, sortable columns, search box,
farm filter, totals row, **Download Excel** (xlsx, same columns, using the
existing xlsx writer the payroll pack uses).

Click a worker → a breakdown panel (drawer/expand under the row) with one line
per worker-day: date (holiday dates marked with the holiday's name), farm,
activity, block, quantity, unit rate, base, holiday extra, total, scan in/out
times, approval trail (entered by, FM, HR, GM), and the actuals document link.

HR actions on a `No scan — not doubled` holiday day, in the breakdown:
**Approve double** / **Refuse double**, reason required, recorded on the row
(`holiday_status`, plus who/when in a small log or the existing review fields).
Only the HR step of the check (and its stand-ins) may decide, while the check is
at HR Review (or earlier); FMs see the state. A `No scan` holiday day is an issue
in the check, but it does not block farm approval.

### 3a. Other code that rewrites `amount` (builder's call, from the review)

Every path that recomputes `amount` must recompute **base** and re-add the
extra, not overwrite it: rate revaluation (`api/rates.py` ~517/562),
`api/payroll_recompute.py`, and the restore in `absent_pay.py`. The payroll
check's `rate_mismatch` test (`api/payment.py` ~4182) compares
`amount - holiday_extra` with qty × rate. The sheet's totals use the same filter
the payment run does (`TW_ONLY`, no `payment_ref`), so they equal what is sent.

### 4. Tests

Site-less unit tests in the existing style (`work_management/tests/`):
- start date: a holiday before `holiday_pay_from` is not doubled;
- every row kind (task, hourly, guard shift, 387 day pay) doubles;
- a farm-approved row still changes until the check is Approved, then locks;
- holiday detection: national vs weekly off, employee list vs company default vs
  Settings fallback;
- extra computed from base; re-evaluation idempotent (run twice = same amount);
- no scan → not doubled; late scan → doubled on refresh; stamped/paid rows
  untouched;
- multiplier setting; switch off → extra 0 and amount back to base on
  un-stamped rows;
- sheet totals equal the sum the payment run uses.

## Left to the builder

- Exact field placement/labels on `Work Actuals Employee`; whether the HR
  decision log is a child table or fields.
- Sheet UI details (drawer vs expanded row), following the existing
  `pcd-tabs` / payroll-check styling.
- Whether the mirror (`kaitet-work-management`) needs the rule inlined for the
  sandbox, per `port_app.py` conventions.
- Default of `holiday_double_pay` on non-Kaitet sites.

## Go-live

Deploy + migrate; set `national_holiday_list`; switch `holiday_double_pay` on;
refresh the open December payroll check so Jamhuri Day rows already entered are
re-evaluated. Commits credit ghost-mann only.
