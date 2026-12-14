"""Pay sheet: every worker's pay in one payroll check, for HR to check before
payroll. One row per worker (days, activities, base pay, holiday extra, total,
flags); click a worker for their days. HR decides here whether a national
holiday worked without a scan is paid double (holiday_pay.py).

Who sees what: HR head roles, the GM, a System Manager and the check's HR
stand-in see every farm and may decide; a farm manager (the farm's approver
role) sees their own farms, read only; nobody else.

The rows are the check's: worker-days stamped with the check, and while it is
open, the payable days in its dates on its farms that no farm approval has
stamped yet (the same selection a farm approval stamps).
"""

import io

import frappe

from work_management import holiday_pay
from work_management.api.config import get_config

OPEN = ("Farm Review", "HR Review")
LOCKED = ("Approved", "Sent", "Cancelled")
FLAG_NO_SCAN = "Holiday, no scan"
FLAG_FARMS = "Several farms"
FLAG_CHANGED = "Changed after FM approval"
HEADER = ["Worker", "ID", "Type", "Farm", "Days", "Activities", "Base pay", "Holiday extra", "Total", "Flags"]
DAY_HEADER = ["Worker", "ID", "Date", "Holiday", "Farm", "Activity", "Block", "Qty", "Rate", "Base pay",
	"Holiday extra", "Amount", "Holiday status", "Scan in", "Scan out", "Entered by", "FM approved",
	"HR approved", "GM approved"]


# ------------------------------------------------------------------ access

def _roles():
	return frappe.get_roles()


def _hr_standin():
	if not frappe.db.exists("DocType", "Work Management Approval Stand In"):
		return False
	return bool(frappe.db.get_all("Work Management Approval Stand In", filters={
		"parenttype": "Work Management Settings", "user": frappe.session.user, "stage": "check_hr"}, limit=1))


def scope():
	"""{"farms": None (all) or [farms], "hr": may decide}. Raises for anyone else."""
	cfg = get_config()
	roles = set(_roles())
	if roles & {"General Manager", "System Manager"} or roles & set(cfg.get("hr_head_roles") or []) \
			or _hr_standin():
		return {"farms": None, "hr": True}
	farms = [f for f, r in (cfg.get("farm_approver_role") or {}).items() if r in roles]
	if farms:
		return {"farms": sorted(farms), "hr": False}
	raise frappe.PermissionError("Only HR, the GM or a farm manager can open the pay sheet.")


# ------------------------------------------------------------------ data

def _check(name):
	c = frappe.db.get_value("Work Management Payroll Check", name,
		["name", "status", "period_from", "period_to", "is_top_up", "amount"], as_dict=True)
	if not c:
		frappe.throw("No such payroll check: {0}".format(name))
	return c


def _tw_only():
	"""Only workers this system pays: the condition api/payment.py builds as TW_ONLY
	from the Settings lists (any of employment type, designation, category)."""
	meta = frappe.get_meta("Employee")
	clauses = []
	for col, child, field in (("employment_type", "Work Management Payable Employment Type", "employment_type"),
			("designation", "Work Management Payable Designation", "designation"),
			("custom_category", "Work Management Payable Category", "category")):
		if not meta.get_field(col) or not frappe.db.exists("DocType", child):
			continue
		vals = [str(r.get(field) or "").strip() for r in frappe.get_all(child,
			filters={"parenttype": "Work Management Settings"}, fields=[field])]
		vals = [frappe.db.escape(v) for v in vals if v]
		if vals:
			clauses.append("twe." + col + " IN (" + ", ".join(vals) + ")")
	if not clauses:
		clauses = ["twe.employment_type = 'Task Worker'"]
	return (" AND EXISTS (SELECT 1 FROM `tabEmployee` twe WHERE twe.name = we.employee AND ("
		+ " OR ".join(clauses) + "))")


DAY_SELECT = """
	SELECT we.name row, we.parent actuals, we.employee, we.employee_name, emp.employment_type,
		we.work_date, we.holiday_name, ac.farm, ac.task, tk.subject task_name, ac.block_section block,
		we.actual_quantity qty, ac.rate, we.amount - IFNULL(we.holiday_extra, 0) base,
		IFNULL(we.holiday_extra, 0) holiday_extra, we.amount, we.holiday_status, we.holiday_changed_at,
		we.holiday_decided_by, we.holiday_decision_note,
		(SELECT MIN(c.`time`) FROM `tabEmployee Checkin` c WHERE c.employee = we.employee
			AND c.`time` >= we.work_date AND c.`time` < DATE_ADD(we.work_date, INTERVAL 1 DAY)) scan_in,
		(SELECT MAX(c.`time`) FROM `tabEmployee Checkin` c WHERE c.employee = we.employee
			AND c.`time` >= we.work_date AND c.`time` < DATE_ADD(we.work_date, INTERVAL 1 DAY)) scan_out,
		COALESCE(ac.entered_by, ac.owner) entered_by, ac.fm_approved_by, ac.hr_approved_by, ac.gm_approved_by
	FROM `tabWork Actuals Employee` we
	INNER JOIN `tabWork Management Actuals` ac ON ac.name = we.parent
	LEFT JOIN `tabEmployee` emp ON emp.name = we.employee
	LEFT JOIN `tabTask` tk ON tk.name = ac.task
	WHERE we.parenttype = 'Work Management Actuals' AND """


def _day_rows(check, farms):
	"""The check's worker-days, on `farms` (None = all)."""
	farm_sql = " AND ac.farm IN %(farms)s" if farms else ""
	params = {"c": check.name, "f": check.period_from, "t": check.period_to, "farms": tuple(farms or ()) or ("",)}
	stamped = "we.payroll_check = %(c)s" + farm_sql
	if check.status in LOCKED:
		where = stamped
	else:
		check_farms = [f[0] for f in frappe.db.sql("""SELECT farm FROM `tabWork Management Payroll Check Farm`
			WHERE parent = %s AND status != 'Approved'""", (check.name,))]
		if farms:
			check_farms = [f for f in check_farms if f in farms]
		params["open_farms"] = tuple(check_farms) or ("",)
		unstamped = ("ac.workflow_state = 'CONFIRMED' AND IFNULL(we.count_in_payroll, 0) = 1 AND we.amount > 0"
			" AND IFNULL(we.paid, 0) = 0 AND IFNULL(we.payment_ref, '') = '' AND IFNULL(we.payroll_check, '') = ''"
			" AND we.work_date BETWEEN %(f)s AND %(t)s AND ac.farm IN %(open_farms)s" + _tw_only())
		if check.is_top_up:
			unstamped = unstamped  # a top-up's farms are the ones with late work: same test
		where = "((" + stamped + ") OR (" + unstamped + "))"
	return frappe.db.sql(DAY_SELECT + where + " ORDER BY we.employee, we.work_date, ac.task", params, as_dict=True)


def _day_rows_for(row):
	return frappe.db.sql(DAY_SELECT + "we.name = %(r)s", {"r": row}, as_dict=True)


def _farm_approvals(check):
	return frappe.db.sql("""SELECT farm, approved_at FROM `tabWork Management Payroll Check Farm`
		WHERE parent = %s AND status = 'Approved' AND approved_at IS NOT NULL""", (check,), as_dict=True)


# ------------------------------------------------------------------ shaping

def _n(v):
	return round(float(v or 0), 2)


def _day(d):
	out = {k: d.get(k) for k in ("row", "actuals", "holiday_name", "farm", "task", "task_name", "block",
		"holiday_status", "entered_by", "fm_approved_by", "hr_approved_by", "gm_approved_by",
		"holiday_decided_by", "holiday_decision_note")}
	out["work_date"] = str(d.work_date)[:10]
	out["qty"] = float(d.qty or 0)
	out["rate"] = float(d.rate or 0)
	for k in ("base", "holiday_extra", "amount"):
		out[k] = _n(d.get(k))
	out["scan_in"] = str(d.scan_in)[11:16] if d.get("scan_in") else None
	out["scan_out"] = str(d.scan_out)[11:16] if d.get("scan_out") and str(d.scan_out) != str(d.scan_in) else None
	return out


def aggregate(days, changed_rows=()):
	"""One row per worker, with their days under "days_of"."""
	by = {}
	for d in days:
		w = by.get(d.employee)
		if not w:
			w = by[d.employee] = {"employee": d.employee, "employee_name": d.employee_name or d.employee,
				"employment_type": d.get("employment_type"), "farm_pay": {}, "dates": set(), "tasks": set(),
				"base": 0.0, "holiday_extra": 0.0, "total": 0.0, "no_scan_days": 0, "days_of": [], "changed": 0}
		w["dates"].add(str(d.work_date)[:10])
		if d.task:
			w["tasks"].add(d.task)
		w["farm_pay"][d.farm] = w["farm_pay"].get(d.farm, 0) + float(d.amount or 0)
		w["base"] += float(d.base or 0)
		w["holiday_extra"] += float(d.holiday_extra or 0)
		w["total"] += float(d.amount or 0)
		if d.holiday_status == holiday_pay.NO_SCAN:
			w["no_scan_days"] += 1
		if d.row in changed_rows:
			w["changed"] = 1
		w["days_of"].append(_day(d))
	out = []
	for w in by.values():
		farms = sorted(w["farm_pay"], key=lambda f: -w["farm_pay"][f])
		flags = []
		if w["no_scan_days"]:
			flags.append(FLAG_NO_SCAN)
		if len(farms) > 1:
			flags.append(FLAG_FARMS)
		if w["changed"]:
			flags.append(FLAG_CHANGED)
		out.append({"employee": w["employee"], "employee_name": w["employee_name"],
			"employment_type": w["employment_type"], "farm": farms[0] if farms else None, "farms": farms,
			"days": len(w["dates"]), "activities": len(w["tasks"]), "base": _n(w["base"]),
			"holiday_extra": _n(w["holiday_extra"]), "total": _n(w["total"]), "no_scan_days": w["no_scan_days"],
			"flags": flags, "days_of": w["days_of"]})
	out.sort(key=lambda w: (str(w["farm"] or ""), str(w["employee_name"] or "")))
	return out


def _farm_changes(check, days):
	"""Per farm the farm manager approved: the holiday extra on its days that
	changed after that approval (a late scan, HR's decision)."""
	changes, rows = [], set()
	for fa in _farm_approvals(check):
		extra = 0.0
		for d in days:
			if d.farm == fa.farm and d.get("holiday_changed_at") and str(d.holiday_changed_at) > str(fa.approved_at):
				extra += float(d.holiday_extra or 0)
				rows.add(d.row)
		if rows:
			changes.append({"farm": fa.farm, "approved_at": str(fa.approved_at), "extra_after": _n(extra)})
	return changes, rows


# ------------------------------------------------------------------ API

@frappe.whitelist()
def get(check, farm=None):
	sc = scope()
	c = _check(check)
	farms = sc["farms"]
	if farm:
		if farms is None:
			farms = [farm]
		elif farm in farms:
			farms = [farm]
	days = _day_rows(c, farms)
	changes, changed_rows = _farm_changes(c.name, days)
	workers = aggregate(days, changed_rows)
	return {
		"check": {"name": c.name, "status": c.status, "period_from": str(c.period_from),
			"period_to": str(c.period_to), "amount": _n(c.amount)},
		"can_decide": bool(sc["hr"] and c.status in OPEN),
		"farms": farms,
		"workers": workers,
		"totals": {"workers": len(workers), "days": sum(w["days"] for w in workers),
			"base": _n(sum(w["base"] for w in workers)),
			"holiday_extra": _n(sum(w["holiday_extra"] for w in workers)),
			"total": _n(sum(w["total"] for w in workers)),
			"no_scan_days": sum(w["no_scan_days"] for w in workers)},
		"farm_changes": changes,
	}


def _check_of_row(row):
	"""The payroll check a worker-day is in: its stamp, else the open check over its date."""
	if row.payroll_check:
		return frappe.db.get_value("Work Management Payroll Check", row.payroll_check, ["name", "status"], as_dict=True)
	got = frappe.db.sql("""SELECT name, status FROM `tabWork Management Payroll Check`
		WHERE period_from <= %s AND period_to >= %s AND status NOT IN ('Sent', 'Cancelled')
		ORDER BY creation DESC LIMIT 1""", (row.work_date, row.work_date), as_dict=True)
	return got[0] if got else None


@frappe.whitelist(methods=["POST"])
def decide(row, decision, note=None):
	"""HR pays a national holiday worked without a scan double (approve) or single (refuse)."""
	sc = scope()
	if not sc["hr"]:
		raise frappe.PermissionError("Only HR or the GM can decide holiday pay.")
	if decision not in ("approve", "refuse"):
		frappe.throw("Decide approve or refuse.")
	note = (note or "").strip()
	if not note:
		frappe.throw("Give the reason for the decision.")
	r = frappe.db.get_value("Work Actuals Employee", row, ["name", "employee", "work_date", "holiday_name",
		"holiday_status", "paid", "payment_ref", "payroll_check"], as_dict=True)
	if not r:
		frappe.throw("No such worker-day: {0}".format(row))
	if not r.holiday_name or r.holiday_status == holiday_pay.BEFORE:
		frappe.throw("That day is not a national holiday paid under the holiday rule.")
	if int(r.paid or 0) or r.payment_ref:
		frappe.throw("That day is already paid.")
	c = _check_of_row(r)
	if not c or c.status not in OPEN:
		frappe.throw("Holiday pay can only be decided while the payroll check is with the farms or HR.")
	frappe.db.set_value("Work Actuals Employee", r.name, {
		"holiday_status": holiday_pay.HR_YES if decision == "approve" else holiday_pay.HR_NO,
		"holiday_decided_by": frappe.session.user,
		"holiday_decision_note": note,
	}, update_modified=False)
	day = str(r.work_date)[:10]
	holiday_pay.settle(day, day, [r.employee])
	got = _day_rows_for(r.name)
	return _day(got[0]) if got else {"row": r.name}


@frappe.whitelist()
def xlsx(check, farm=None):
	sheet = get(check, farm)
	frappe.response.filename = "Pay sheet " + sheet["check"]["name"] + (" " + farm if farm else "") + ".xlsx"
	frappe.response.filecontent = workbook_bytes(sheet)
	frappe.response.type = "binary"


def workbook_bytes(sheet):
	from openpyxl import Workbook
	from openpyxl.styles import Font

	wb = Workbook()
	ws = wb.active
	ws.title = "Pay sheet"
	ws.append(HEADER)
	for w in sheet["workers"]:
		ws.append([w["employee_name"], w["employee"], w["employment_type"], ", ".join(f for f in w["farms"] if f),
			w["days"], w["activities"], w["base"], w["holiday_extra"], w["total"], "; ".join(w["flags"])])
	dws = wb.create_sheet("Days")
	dws.append(DAY_HEADER)
	for w in sheet["workers"]:
		for d in w["days_of"]:
			dws.append([w["employee_name"], w["employee"], d["work_date"], d["holiday_name"], d["farm"],
				d["task_name"] or d["task"], d["block"], d["qty"], d["rate"], d["base"], d["holiday_extra"],
				d["amount"], d["holiday_status"], d["scan_in"], d["scan_out"], d["entered_by"], d["fm_approved_by"],
				d["hr_approved_by"], d["gm_approved_by"]])
	for s in (ws, dws):
		for cell in s[1]:
			cell.font = Font(bold=True)
		s.freeze_panes = "A2"
	out = io.BytesIO()
	wb.save(out)
	return out.getvalue()
