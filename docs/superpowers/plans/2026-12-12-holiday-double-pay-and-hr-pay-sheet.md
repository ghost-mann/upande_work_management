# Holiday double pay and the HR pay sheet — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Work on a national holiday (from 2026-12-12) pays twice what the day earned when the worker scanned in or HR approves it, and HR checks every worker's pay on a new Pay sheet tab inside each payroll check.

**Architecture:** A new app module `work_management/holiday_pay.py` (normal Python, not the Server Script sandbox) owns the rule: a pure function decides each worker-day row's base, extra and status, and `settle()` applies it to un-locked rows in a date range. `amount` on `Work Actuals Employee` always holds the total (base + extra), so every existing consumer follows. The sandbox-generated `api/payment.py` only gains one-line `frappe.call("work_management.holiday_pay.settle", ...)` calls (precedent: `api/actuals.py` ~1360 calls `work_management.missing_work.find`). The Pay sheet is a new app module `work_management/pay_sheet.py` (data, HR decision, xlsx) plus a tab in the Work Payment screen.

**Tech Stack:** Frappe v16 / ERPNext 16, Python 3.14, vanilla JS screens, openpyxl (already used by `payroll_pack_book.py`).

**Spec:** `docs/superpowers/specs/2026-12-12-holiday-double-pay-and-hr-pay-sheet-design.md`

## Global Constraints

- Multiplier default **2**; start date default **2026-12-12**; national holidays = `Holiday.weekly_off = 0`.
- Holiday list lookup order: employee `holiday_list` → company `default_holiday_list` → Settings `national_holiday_list`.
- Every paid row kind doubles (task, hourly incl. 12-hour guard shifts, 387 day pay); only rows with `count_in_payroll = 1`.
- A row is never changed once `paid = 1`, `payment_ref` is set, or its `payroll_check` is in status Approved / Sent.
- Never double a doubled amount: extra is always computed from the stored base.
- `api/*.py` is GENERATED: edit `~/vscodeProjects/kaitet-work-management/server_scripts/wm_*.py`, then `python3 port_app.py`; `scripts/check_ported.py` must pass. Mirror code must compile in the sandbox (no names starting with `_`, no `def`).
- `public/js/work-payment.js` must be byte-identical to the mirror's `web_pages/work-payment.js`: edit the mirror copy and copy it over.
- Commits: author ghost-mann, **no Claude co-author line**. Work in a git worktree of both repos (shared checkout rule), branch `holiday-pay`.
- Tests run site-less: `PYTHONPATH=. ~/frappe-v16-bench/env/bin/python -m unittest discover -s work_management/tests -t .` (with `WM_MIRROR=<mirror worktree>` when in worktrees). Do not pass a precision to `flt` in code the site-less tests execute.

## Review Focus

1. A row changed by another writer after settle (rate revaluation resets `amount` to qty×rate) → next settle must treat the new amount as the base, not add the extra on top of an old total. Test in Task 2.
2. Absent-pay restore writes back a saved amount → it must save and restore the **base**, or the day ends up ×4. Test in Task 4.
3. A worker with no holiday list working on Christmas → still detected via the company default / Settings list. Test in Task 2.
4. Scan arrives after the row was written (biometric backlog) → refreshing the payroll check doubles it. Test in Task 3.
5. Setting switched off after rows were doubled → un-locked rows go back to base; locked rows keep what was sent. Test in Task 3.

---

### Task 1: Fields and settings

**Files:**
- Modify: `work_management/work_management/doctype/work_actuals_employee/work_actuals_employee.json`
- Modify: `work_management/work_management/doctype/work_management_settings/work_management_settings.json`
- Test: `work_management/tests/test_holiday_pay_fields.py`

**Interfaces:**
- Produces on `Work Actuals Employee`: `holiday_base` (Currency, read only), `holiday_extra` (Currency, read only), `holiday_status` (Select: blank / `Doubled` / `No scan — not doubled` / `HR approved double` / `HR refused double` / `Before start date`, read only), `holiday_name` (Data, read only), `holiday_decided_by` (Link User), `holiday_decision_note` (Small Text), `holiday_changed_at` (Datetime). All `no_copy: 1`.
- Produces on `Work Management Settings` (new section "Holiday pay"): `holiday_double_pay` (Check, default 0), `holiday_pay_multiplier` (Float, default 2), `holiday_pay_from` (Date), `national_holiday_list` (Link Holiday List).

- [ ] **Step 1:** Write `test_holiday_pay_fields.py`: load both JSONs; assert each field above exists with that fieldtype; assert `holiday_status` options equal the list above (newline-joined, starting with an empty line); assert `holiday_pay_multiplier` default `"2"` and `holiday_double_pay` default `"0"`.
- [ ] **Step 2:** Run it; expect FAIL (fields missing).
- [ ] **Step 3:** Add the fields to both JSONs (bump `modified`).
- [ ] **Step 4:** Run the whole suite; expect OK.
- [ ] **Step 5:** Commit `Holiday pay: fields on the worker-day and in Settings`.

### Task 2: The rule, as pure functions

**Files:**
- Create: `work_management/holiday_pay.py`
- Test: `work_management/tests/test_holiday_pay_rule.py`

**Interfaces:**
- Produces:
  - `holiday_list_for(employee_list: str|None, company_default: str|None, settings_list: str|None) -> str|None` — first non-empty.
  - `row_outcome(row: dict, holiday_name: str|None, has_scan: bool, multiplier: float, enabled: bool, start: str|None) -> dict` with keys `holiday_base`, `holiday_extra`, `amount`, `holiday_status`, `holiday_name`. `row` carries `amount`, `holiday_base`, `holiday_extra`, `holiday_status`, `work_date`, `count_in_payroll`.
- Base rule (the algorithm the tests pin): if `row.holiday_base` is set and `abs(row.amount - (row.holiday_base + row.holiday_extra)) < 0.01`, base = `holiday_base`; otherwise another writer set `amount`, so base = `row.amount`. Rounded to 2 dp with `round()`.
- Status rule: not a holiday or not counted → extra 0, status blank; `work_date < start` → extra 0, `Before start date`; not enabled → extra 0, status blank; `HR refused double` kept → extra 0; `HR approved double` kept or `has_scan` → extra = base × (multiplier − 1), status `HR approved double` / `Doubled`; else extra 0, `No scan — not doubled`.

- [ ] **Step 1:** Write tests (all values exact):
  - `test_scan_doubles`: amount 450, no prior base, holiday "Jamhuri Day", scan, ×2, enabled, start 2026-12-12, date 2026-12-12 → base 450, extra 450, amount 900, status `Doubled`.
  - `test_no_scan_not_doubled` → extra 0, amount 450, `No scan — not doubled`.
  - `test_idempotent`: feed the doubled result back in → identical output.
  - `test_other_writer_reset_amount`: row amount 500, holiday_base 450, holiday_extra 450 → base 500, amount 1000.
  - `test_before_start`: date 2026-10-20 → amount 450, `Before start date`.
  - `test_disabled_returns_to_base`: doubled row, enabled False → amount 450, extra 0.
  - `test_hr_decisions_stick`: status `HR approved double` without scan → doubled; `HR refused double` with scan → not.
  - `test_not_counted_in_payroll`: count_in_payroll 0 → unchanged, status blank.
  - `test_multiplier_setting`: ×1.5 on 400 → extra 200.
  - `test_zero_amount`: amount 0 (absent zeroed) → extra 0, amount 0.
  - `test_list_fallback`: `holiday_list_for(None, "Sunday Week Off 2026", "Local Holidays 2026") == "Sunday Week Off 2026"`; `(None, None, "Local Holidays 2026") == "Local Holidays 2026"`.
- [ ] **Step 2:** Run; expect FAIL (module missing).
- [ ] **Step 3:** Implement both functions in `holiday_pay.py` (no frappe import needed for them; import frappe at module top is fine as other modules do).
- [ ] **Step 4:** Run; expect OK.
- [ ] **Step 5:** Commit `Holiday pay: the rule for one worker-day`.

### Task 3: settle() and its triggers

**Files:**
- Modify: `work_management/holiday_pay.py`
- Modify: `work_management/hooks.py` (daily scheduler + doc_events)
- Test: `work_management/tests/test_holiday_pay_settle.py`

**Interfaces:**
- Consumes: `row_outcome`, `holiday_list_for` (Task 2); fields (Task 1).
- Produces:
  - `settings() -> dict` (`enabled`, `multiplier`, `start`, `national_list`), reading Singles directly (fields may not exist yet on un-migrated sites → disabled).
  - `settle(date_from: str, date_to: str, employees: list|None = None) -> dict` — returns `{"rows": n_changed, "extra": total_extra_delta}`. Whitelisted only via `frappe.call` from server code (not `@frappe.whitelist`).
  - `on_actuals_update(doc, method=None)` — settles `doc`'s rows' dates/employees.
  - `sweep()` — settles the last 45 days (daily).
- Selection: rows of `Work Management Actuals` (`parenttype`) in the range with `IFNULL(paid,0)=0`, empty `payment_ref`, and (`payroll_check` empty, or that check is not Approved or Sent; a Cancelled check counts as open). Holidays: one query for `Holiday` rows `weekly_off = 0` in range over the needed lists; scans: one query of `Employee Checkin` `(employee, DATE(time))` in range. Write with `frappe.db.set_value(..., update_modified=False)` only when something differs; set `holiday_changed_at = now()` when `amount` changes.
- hooks: `doc_events["Work Management Actuals"]["on_update"] = "work_management.holiday_pay.on_actuals_update"` (merge with any existing entry); add `"work_management.holiday_pay.sweep"` to `scheduler_events["daily"]`.

- [ ] **Step 1:** Write tests in the `test_absent_pay.py` style: wiring (hooks strings present; functions exist via `ast`), and behaviour with `frappe.db` replaced by a `MagicMock` (assign via `mock.patch.object(holiday_pay.frappe, "db", new=db)`; `frappe.db` is a site-local proxy): `test_locked_rows_skipped` (paid / payment_ref / Approved check → no `set_value`), `test_late_scan_doubles_on_refresh`, `test_disabled_restores_base_on_open_rows`, `test_unchanged_rows_not_written`.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run suite; expect OK. Then on `webstore.localhost` (has WM + live slice): migrate, set Settings (enabled, ×2, start 2026-12-12, national list "Local Holidays 2026" or create it), create a confirmed actuals row on 2026-12-12 for a worker with a checkin → amount doubled; one without → `No scan — not doubled`; add a checkin and run `bench --site webstore.localhost execute work_management.holiday_pay.sweep` → doubled.
- [ ] **Step 5:** Commit `Holiday pay: settle open worker-days, on save and daily`.

### Task 4: Other writers of `amount`

**Files:**
- Modify: `work_management/absent_pay.py` (~83 zero, ~97 `amount_before`, ~119 restore)
- Modify (mirror, then port): `server_scripts/wm_payment.py` and `server_scripts/wm_rates.py`
- Test: `work_management/tests/test_holiday_pay_writers.py`

**Interfaces:**
- Consumes: `settle` (Task 3).
- Changes:
  - `absent_pay`: `amount_before` stores the **base** (`amount - holiday_extra`); restore writes that base, then calls `holiday_pay.settle(day, day, [employee])`.
  - Every other `set_value("Work Actuals Employee", ..., "amount", ...)` listed in the spec audit (`api/rates.py` 563, 943, 1408; `api/payment.py` 1494, 2934, 3024, 3051, 3141, 3666, 4831; `duplicate_guard.py` 67) writes a base-derived value already, so the base rule in Task 2 handles them; each of those actions ends with one `frappe.call("work_management.holiday_pay.settle", date_from=..., date_to=..., employees=[...])` for the rows it touched. Where a site restores a previously saved total instead (read each one), save/restore the base as absent_pay does.
  - Payroll check `rate_mismatch` (`wm_payment.py`, ~4182 in api) compares `amount - IFNULL(holiday_extra,0)` with qty × rate.
- [ ] **Step 1:** Write tests: `absent_pay` source saves `amount - holiday_extra` (behaviour test with mocked db: zero then restore on a doubled 900/base 450 row ends at 450 before settle, and calls settle); grep-style test that each listed action in the generated `api/` contains `work_management.holiday_pay.settle`; `rate_mismatch` SQL contains `holiday_extra`.
- [ ] **Step 2:** Run; expect FAIL.
- [ ] **Step 3:** Implement; edit mirror scripts, `python3 port_app.py`, `python3 scripts/check_ported.py`.
- [ ] **Step 4:** Run suite (incl. `test_mirror_compiles_in_the_sandbox`); expect OK.
- [ ] **Step 5:** Commit in both repos `Holiday pay: keep the extra when other screens rewrite pay`.

### Task 5: Payroll check and payment runs settle first

**Files:**
- Modify (mirror, then port): `server_scripts/wm_payment.py` — actions `chk_create`, `chk_detail`, `chk_hr_approve`/`chk_gm_approve` (before status change), `pay_worker_submit`, `pay_bulk_submit`; issue `off_paid` (~4137/4200 in api).
- Test: `work_management/tests/test_holiday_pay_in_check.py`

**Interfaces:**
- Consumes: `settle` (Task 3).
- `off_paid` no longer reports rows whose `holiday_status` is `Doubled` or `HR approved double`; a new issue `holiday_no_scan` ("Holiday worked, no scan — not doubled", owner HR, `ack` kind like `off_paid`) lists `No scan — not doubled` rows; it never blocks farm approval.
- [ ] **Step 1:** Tests: generated `api/payment.py` calls settle inside each listed action, before the payroll check status update / before amounts are read (assert index order in the action's source slice); issue catalogue contains `holiday_no_scan` and it is not in the farm-blocking set; `off_paid` SQL excludes the two statuses.
- [ ] **Step 2:** Run; FAIL.
- [ ] **Step 3:** Implement in mirror; port; check_ported.
- [ ] **Step 4:** Suite OK; on webstore.localhost create a payroll check over 2026-12-12 and see the issue and doubled totals.
- [ ] **Step 5:** Commit both repos `Holiday pay: the payroll check and payment runs settle before they read pay`.

### Task 6: Pay sheet server side

**Files:**
- Create: `work_management/pay_sheet.py`
- Test: `work_management/tests/test_pay_sheet.py`

**Interfaces:**
- Produces (all `@frappe.whitelist()`):
  - `get(check: str, farm: str|None = None) -> dict`: `{"check": {...name, status, period_from, period_to}, "can_decide": bool, "workers": [...], "totals": {...}, "farm_changes": [{"farm", "approved_at", "extra_after"}]}`. Worker row keys: `employee, employee_name, employment_type, farm, farms, days, activities, base, holiday_extra, total, no_scan_days, flags`. Day rows (`days_of` key per worker, loaded with the sheet — volumes are ≤ ~3k workers × 31 days, so one query): `row, actuals, work_date, holiday_name, farm, task, task_name, block, qty, rate, base, holiday_extra, amount, holiday_status, scan_in, scan_out, entered_by, fm_approved_by, hr_approved_by, gm_approved_by`.
  - Row filter = the payment run's: `count_in_payroll = 1`, the payroll check's dates and farms, `TW_ONLY` condition from `api/config` / the existing check queries, `payment_ref` empty. `totals.total` must equal the check's own `amount` for an un-sent check.
  - Scoping: FMs (farm approver roles from `get_config()["farm_approver_role"]`) get only their farms; HR head roles, GM, System Manager get all; others → `frappe.PermissionError`.
  - `farm_changes`: per farm, sum of `holiday_extra` on rows with `holiday_changed_at > Payroll Check Farm.approved_at`.
  - `decide(row: str, decision: str, note: str) -> dict`: decision in `approve`/`refuse`; note required; only HR head roles, GM, or the `check_hr` stand-in, and only while the row's check is Farm Review/HR Review; row must be a holiday row. Sets `holiday_status`, `holiday_decided_by`, `holiday_decision_note`, then `settle(day, day, [employee])`; returns the new day row.
  - `xlsx(check: str, farm: str|None = None)`: same rows as `get`, one sheet "Pay sheet" (worker columns) + one sheet "Days"; sends with `frappe.response` filecontent as `payroll_pack_book.py` does.
- [ ] **Step 1:** Tests with mocked db/session: scoping (FM sees own farm only, other user raises), totals equal sum of day amounts, `decide` refuses without note / wrong role / Approved check / non-holiday row, `decide` calls settle; xlsx header row equals `["Worker","ID","Type","Farm","Days","Activities","Base pay","Holiday extra","Total","Flags"]`.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Suite OK; `bench --site webstore.localhost execute work_management.pay_sheet.get --kwargs '{"check":"<test check>"}'` returns totals equal to the check's amount.
- [ ] **Step 5:** Commit `Pay sheet: worker-by-worker pay for a payroll check`.

### Task 7: Pay sheet tab in the Work Payment screen

**Files:**
- Modify: mirror `web_pages/work-payment.js`, then copy to `work_management/public/js/work-payment.js`
- Test: `work_management/tests/test_pay_sheet_screen.py`

**Interfaces:**
- Consumes: `pay_sheet.get`, `pay_sheet.decide`, `pay_sheet.xlsx` via `frappe.call` / `/api/method/work_management.pay_sheet.*` (same call helper the screen already uses for app methods; if it only calls `wm_payment`, use `fetch` with the CSRF token like other app-method calls in the screen).
- UI, inside an opened check (`openCheck`), a tab row "Issues | Pay sheet" using the existing `.pcd-tabs` style; Pay sheet = farm filter + search + Download Excel button; table with sticky header and first column, sortable headers, totals row; amber cell for `no_scan_days > 0`; click a row → expanded day table beneath it (holiday dates show the holiday name chip); on `No scan — not doubled` days with `can_decide`: **Approve double** / **Refuse double** buttons that prompt for a reason (reuse `pcReason` pattern), call `decide`, then redraw that worker. Above the table, one note per `farm_changes` entry with extra ≠ 0: "<Farm>: changed after FM approval: +N KES".
- [ ] **Step 1:** Tests (string checks, like `test_every_action_the_screens_call_exists.py`): the JS references `work_management.pay_sheet.get`, `.decide`, `.xlsx`; contains "Pay sheet", "Holiday extra", "changed after FM approval"; mirror and app copies are byte-identical.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Suite OK; open `/work-payment` on webstore.localhost as an HR user and an FM user (not Administrator): sheet loads, totals match the check, decide works for HR and is hidden for FM, xlsx downloads.
- [ ] **Step 5:** Commit both repos `Pay sheet tab in the payroll check`.

### Task 8: Go-live notes and guide

**Files:**
- Modify: `docs/manual_content.py` (payroll check chapter: Pay sheet + holiday double pay paragraph)
- Test: existing `test_manual.py` (regenerates the PDF)

- [ ] **Step 1:** Add the manual text; run suite; expect OK and the guide PDF regenerated.
- [ ] **Step 2:** Commit `Guide: holiday double pay and the pay sheet`.
- Go-live (for the user, not this plan's executor): merge `holiday-pay` to master in both repos, push, deploy + migrate kaitet-group; set Settings: on, ×2, from 2026-12-12, national list "Local Holidays 2026"; refresh the open December check.
