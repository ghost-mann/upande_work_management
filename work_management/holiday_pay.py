"""Double pay for work on a national holiday.

Work on a national holiday (a Holiday row with weekly_off = 0 on the worker's
holiday list: their Holiday List Assignment, else their company's, else
Employee.holiday_list, else the company default, else the list in Work
Management Settings) pays `holiday_pay_multiplier` times what the day earned, from
`holiday_pay_from` on, when the worker scanned in that day or HR approved it.
Every paid row kind doubles: task, hourly (incl. 12-hour guard shifts) and the
387 day pay, as long as it counts in payroll.

`amount` on Work Actuals Employee always holds the total (holiday_base +
holiday_extra), so every report, payment run and payroll feed follows without
change. The extra is always computed from the stored base, never from amount,
so settling twice never doubles a doubled day. When another writer (a rate
revaluation, the Absent rule) sets amount, that new amount is the base.

Rows already paid, with a payment reference, or in a payroll check that is
Approved or Sent are never touched.
"""

import frappe

DOUBLED = "Doubled"
NO_SCAN = "No scan — not doubled"
HR_YES = "HR approved double"
HR_NO = "HR refused double"
BEFORE = "Before start date"
HR_DECISIONS = (HR_YES, HR_NO)


def holiday_list_for(employee_list, company_default, settings_list):
	"""The holiday list that applies to a worker: their own, else the company's
	default, else the one in Work Management Settings."""
	for name in (employee_list, company_default, settings_list):
		if name:
			return name
	return None


def _num(v):
	try:
		return float(v or 0)
	except (TypeError, ValueError):
		return 0.0


def row_outcome(row, holiday_name, has_scan, multiplier, enabled, start):
	"""What one worker-day row should hold. Returns holiday_base, holiday_extra,
	amount (= base + extra), holiday_status and holiday_name."""
	amount = _num(row.get("amount"))
	prior_base = row.get("holiday_base")
	prior_extra = _num(row.get("holiday_extra"))
	if prior_base not in (None, "") and abs(amount - (_num(prior_base) + prior_extra)) < 0.01:
		base = _num(prior_base)
	else:
		base = amount  # first time, or another writer set amount: that is the base
	base = round(base, 2)
	prior_status = row.get("holiday_status") or None
	day = str(row.get("work_date") or "")[:10]

	extra = 0.0
	status = None
	name = holiday_name or None
	if not holiday_name or not int(row.get("count_in_payroll") or 0):
		name = None
	elif start and day < str(start)[:10]:
		status = BEFORE
	elif not enabled:
		# keep an HR decision so switching the setting back on honours it
		status = prior_status if prior_status in HR_DECISIONS else None
	elif prior_status == HR_NO:
		status = HR_NO
	elif prior_status == HR_YES or has_scan:
		status = prior_status if prior_status == HR_YES else DOUBLED
		extra = round(base * (_num(multiplier) - 1), 2)
	else:
		status = NO_SCAN
	if extra < 0:
		extra = 0.0
	return {"holiday_base": base, "holiday_extra": extra, "amount": round(base + extra, 2),
		"holiday_status": status, "holiday_name": name}


# ---------------------------------------------------------------- on the site

SETTINGS_FIELDS = ("holiday_double_pay", "holiday_pay_multiplier", "holiday_pay_from", "national_holiday_list")
LOCKED_CHECKS = ("Approved", "Sent")
SWEEP_DAYS = 45


def settings():
	"""Holiday pay settings, read from Singles directly: on a site not migrated
	yet the fields are missing and holiday pay is off."""
	vals = dict(frappe.db.sql("""SELECT field, value FROM `tabSingles`
		WHERE doctype = 'Work Management Settings' AND field IN %s""", (SETTINGS_FIELDS,)))
	mult = _num(vals.get("holiday_pay_multiplier")) or 2.0
	return {
		"enabled": str(vals.get("holiday_double_pay") or "0") == "1",
		"multiplier": mult,
		"start": vals.get("holiday_pay_from") or None,
		"national_list": vals.get("national_holiday_list") or None,
	}


def _national_dates(date_from, date_to):
	return [str(d[0]) for d in frappe.db.sql("""SELECT DISTINCT holiday_date FROM `tabHoliday`
		WHERE weekly_off = 0 AND holiday_date BETWEEN %s AND %s""", (date_from, date_to))]


def _open_rows(date_from, date_to, employees=None):
	"""Worker-days in range that are on a national holiday date or carry holiday
	pay already (so they can go back), with their payroll check's status."""
	dates = _national_dates(date_from, date_to)
	cond = "(we.work_date IN %(dates)s OR IFNULL(we.holiday_status, '') != '' OR IFNULL(we.holiday_extra, 0) != 0)" \
		if dates else "(IFNULL(we.holiday_status, '') != '' OR IFNULL(we.holiday_extra, 0) != 0)"
	emp = " AND we.employee IN %(emps)s" if employees else ""
	return frappe.db.sql("""
		SELECT we.name, we.parent, we.employee, we.work_date, we.amount, we.holiday_base, we.holiday_extra,
			we.holiday_status, we.holiday_name, we.count_in_payroll, we.paid, we.payment_ref, pc.status AS check_status
		FROM `tabWork Actuals Employee` we
		INNER JOIN `tabWork Management Actuals` ac ON ac.name = we.parent
		LEFT JOIN `tabWork Management Payroll Check` pc ON pc.name = we.payroll_check
		WHERE we.parenttype = 'Work Management Actuals' AND we.work_date BETWEEN %(f)s AND %(t)s
		  AND ac.docstatus < 2
		  AND IFNULL(we.paid, 0) = 0 AND IFNULL(we.payment_ref, '') = ''
		  AND IFNULL(pc.status, '') NOT IN ('Approved', 'Sent')
		  AND """ + cond + emp, {"f": date_from, "t": date_to, "dates": tuple(dates) or ("",),
			"emps": tuple(employees or ()) or ("",)}, as_dict=True)


def _hla():
	"""Submitted Holiday List Assignments: {assigned_to: [(from_date, list), ...] newest first}.
	HRMS v16 resolves a worker's list through these (employee, then company), and
	so does payroll."""
	if not frappe.db.exists("DocType", "Holiday List Assignment"):
		return {}
	out = {}
	for a in frappe.db.sql("""SELECT assigned_to, holiday_list, from_date FROM `tabHoliday List Assignment`
			WHERE docstatus = 1 ORDER BY from_date DESC""", as_dict=True):
		out.setdefault(a.assigned_to, []).append((str(a.from_date)[:10], a.holiday_list))
	return out


def _assigned(hla, assigned_to, day):
	for from_date, lst in hla.get(assigned_to) or []:
		if from_date <= day:
			return lst
	return None


def _list_for(employee, company, day, employee_list, company_default, settings_list, hla):
	"""The worker's holiday list on `day`: their Holiday List Assignment, else their
	company's (as HRMS resolves it), else Employee.holiday_list, else the company
	default, else the list in Work Management Settings."""
	return (_assigned(hla, employee, day) or _assigned(hla, company, day)
		or holiday_list_for(employee_list, company_default, settings_list))


def _holidays_by_employee(employees, date_from, date_to, national_list):
	"""{employee: {date: holiday name}} for national holidays on each worker's list."""
	if not employees:
		return {}
	dates = _national_dates(date_from, date_to)
	if not dates:
		return {}
	emp_rows = frappe.db.sql("""SELECT name, holiday_list, company FROM `tabEmployee` WHERE name IN %s""",
		(tuple(employees),), as_dict=True)
	co_default = dict(frappe.db.sql("""SELECT name, default_holiday_list FROM `tabCompany`"""))
	hla = _hla()
	list_of = {}
	for e in emp_rows:
		for d in dates:
			list_of[(e.name, d)] = _list_for(e.name, e.company, d, e.holiday_list, co_default.get(e.company),
				national_list, hla)
	lists = tuple({v for v in list_of.values() if v})
	by_list = {}
	if lists:
		for h in frappe.db.sql("""SELECT parent, holiday_date, description FROM `tabHoliday`
				WHERE parent IN %s AND weekly_off = 0 AND holiday_date BETWEEN %s AND %s""",
				(lists, date_from, date_to), as_dict=True):
			name = frappe.utils.strip_html(h.description or "").strip()[:140] or "Public holiday"
			by_list.setdefault(h.parent, {})[str(h.holiday_date)] = name
	out = {}
	for (emp, d), lst in list_of.items():
		name = by_list.get(lst, {}).get(d)
		if name:
			out.setdefault(emp, {})[d] = name
	return out


def _scans(employees, date_from, date_to):
	if not employees:
		return set()
	return {(e, str(d)) for e, d in frappe.db.sql("""SELECT DISTINCT employee, DATE(`time`) FROM `tabEmployee Checkin`
		WHERE employee IN %s AND `time` >= %s AND `time` < DATE_ADD(%s, INTERVAL 1 DAY)""",
		(tuple(employees), date_from, date_to))}


def _retotal(parent):
	t = frappe.db.sql("""SELECT COALESCE(SUM(amount), 0) FROM `tabWork Actuals Employee` WHERE parent = %s""", (parent,))
	if t:
		frappe.db.set_value("Work Management Actuals", parent, "total_payment", round(_num(t[0][0]), 2),
			update_modified=False)


def _now():
	return frappe.utils.now()


def _differs(a, b):
	if isinstance(a, (int, float)) or isinstance(b, (int, float)):
		return abs(_num(a) - _num(b)) >= 0.005
	return (a or None) != (b or None)


def settle(date_from, date_to, employees=None):
	"""Bring every open worker-day in the range in line with the holiday rule.
	Returns {"rows": rows changed, "extra": change in holiday extra}."""
	date_from, date_to = str(date_from)[:10], str(date_to)[:10]
	employees = [e for e in (employees or []) if e] or None
	cfg = settings()
	rows = [x for x in _open_rows(date_from, date_to, employees)
		if not int(x.paid or 0) and not x.payment_ref and (x.check_status or "") not in LOCKED_CHECKS]
	if not rows:
		return {"rows": 0, "extra": 0}
	emps = sorted({x.employee for x in rows})
	hols = _holidays_by_employee(emps, date_from, date_to, cfg["national_list"])
	scans = _scans(emps, date_from, date_to)
	changed, delta, parents = 0, 0.0, set()
	for x in rows:
		day = str(x.work_date)[:10]
		out = row_outcome(x, hols.get(x.employee, {}).get(day), (x.employee, day) in scans,
			cfg["multiplier"], cfg["enabled"], cfg["start"])
		vals = {k: v for k, v in out.items() if _differs(v, x.get(k))}
		if not vals:
			continue
		if "amount" in vals:
			vals["holiday_changed_at"] = _now()
			parents.add(x.parent)
		frappe.db.set_value("Work Actuals Employee", x.name, vals, update_modified=False)
		changed += 1
		delta += out["holiday_extra"] - _num(x.holiday_extra)
	for p in parents:
		_retotal(p)
	return {"rows": changed, "extra": round(delta, 2)}


def reprice(row, base):
	"""Give a row a new base pay and keep its holiday extra in proportion, so
	a screen that re-prices pay (rate revaluation, a quantity edit, a payroll
	check fix) never drops or doubles the extra. Works on rows inside a payment
	run too, which settle() leaves alone. Returns the new amount."""
	base = round(_num(base), 2)
	cur = frappe.db.get_value("Work Actuals Employee", row, ["amount", "holiday_extra"], as_dict=True)
	if not cur:
		return base
	extra = _num(cur.holiday_extra)
	if abs(extra) < 0.005:
		frappe.db.set_value("Work Actuals Employee", row, {"amount": base}, update_modified=False)
		return base
	old_base = _num(cur.amount) - extra
	new_extra = round(base * extra / old_base, 2) if old_base > 0 else 0.0
	total = round(base + new_extra, 2)
	frappe.db.set_value("Work Actuals Employee", row, {"amount": total, "holiday_base": base,
		"holiday_extra": new_extra}, update_modified=False)
	return total


def settle_rows(rows):
	"""settle() for the worker-days of these Work Actuals Employee rows: for
	screens that just rewrote their pay (rate revaluation, a quantity edit, a
	payroll check fix). Called from the api modules with frappe.call."""
	rows = [r for r in (rows or []) if r]
	if not rows:
		return {"rows": 0, "extra": 0}
	got = frappe.db.sql("""SELECT DISTINCT employee, work_date FROM `tabWork Actuals Employee`
		WHERE name IN %s AND IFNULL(employee, '') != '' AND work_date IS NOT NULL""", (tuple(rows),), as_dict=True)
	if not got:
		return {"rows": 0, "extra": 0}
	dates = sorted(str(g.work_date)[:10] for g in got)
	return settle(dates[0], dates[-1], sorted({g.employee for g in got}))


def on_actuals_update(doc, method=None):
	rows = [r for r in (doc.get("employees") or []) if r.get("work_date") and r.get("employee")]
	if not rows:
		return
	dates = sorted(str(r.work_date)[:10] for r in rows)
	settle(dates[0], dates[-1], sorted({r.employee for r in rows}))


def sweep():
	"""Daily: a scan that arrived late, a holiday added to a list, a setting changed."""
	today = frappe.utils.today()
	out = settle(frappe.utils.add_days(today, -SWEEP_DAYS), today)
	frappe.db.commit()
	return out
