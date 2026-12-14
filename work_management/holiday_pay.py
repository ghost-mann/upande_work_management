"""Double pay for work on a national holiday.

Work on a national holiday (a Holiday row with weekly_off = 0 on the worker's
holiday list, else the company default list, else the list in Work Management
Settings) pays `holiday_pay_multiplier` times what the day earned, from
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
