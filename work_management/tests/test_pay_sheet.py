"""Pay sheet: every worker's pay in a payroll check, for HR to check before payroll."""

import io
import unittest
from unittest import mock

import frappe
import openpyxl

from work_management import pay_sheet

CFG = {"farm_approver_role": {"Saboti": "Saboti FM", "Vale": "Vale FM"}, "hr_head_roles": ["HR Manager"]}
CHECK = frappe._dict(name="WMPC-1", status="HR Review", period_from="2026-12-07", period_to="2026-12-13",
	is_top_up=0, amount=1350)


def day(row, emp, farm, amount, extra=0, status=None, holiday=None, date="2026-12-12", task="T1"):
	return frappe._dict(row=row, actuals="ACT-" + row, employee=emp, employee_name="Name " + emp,
		employment_type="Task Worker", work_date=date, holiday_name=holiday, farm=farm, task=task,
		task_name="Task " + task, block="B1", qty=10, rate=45, base=amount - extra, holiday_extra=extra,
		amount=amount, holiday_status=status, scan_in=None, scan_out=None, entered_by="clerk@x",
		fm_approved_by="fm@x", hr_approved_by=None, gm_approved_by=None, holiday_changed_at=None)


DAYS = [
	day("R1", "E1", "Saboti", 900, 450, "Doubled", "Jamhuri Day"),
	day("R2", "E1", "Saboti", 0, 0, None, None, "2026-12-11"),
	day("R3", "E2", "Vale", 450, 0, "No scan — not doubled", "Jamhuri Day"),
]


class Access(unittest.TestCase):
	def scope(self, roles, standin=False):
		with mock.patch.object(pay_sheet, "get_config", return_value=CFG), \
				mock.patch.object(pay_sheet, "_roles", return_value=roles), \
				mock.patch.object(pay_sheet, "_hr_standin", return_value=standin):
			return pay_sheet.scope()

	def test_fm_sees_own_farm(self):
		self.assertEqual(self.scope(["Saboti FM"]), {"farms": ["Saboti"], "hr": False})

	def test_hr_gm_sm_see_all(self):
		for roles in (["HR Manager"], ["General Manager"], ["System Manager"]):
			self.assertEqual(self.scope(roles), {"farms": None, "hr": True})
		self.assertEqual(self.scope(["Employee"], standin=True), {"farms": None, "hr": True})

	def test_others_refused(self):
		with self.assertRaises(frappe.PermissionError):
			self.scope(["Employee"])


class Sheet(unittest.TestCase):
	def get(self, roles, farm=None):
		with mock.patch.object(pay_sheet, "get_config", return_value=CFG), \
				mock.patch.object(pay_sheet, "_roles", return_value=roles), \
				mock.patch.object(pay_sheet, "_hr_standin", return_value=False), \
				mock.patch.object(pay_sheet, "_check", return_value=CHECK), \
				mock.patch.object(pay_sheet, "_day_rows", side_effect=lambda c, farms: [d for d in DAYS
					if not farms or d.farm in farms]), \
				mock.patch.object(pay_sheet, "_farm_approvals", return_value=[]):
			return pay_sheet.get("WMPC-1", farm)

	def test_totals_equal_sum_of_days(self):
		out = self.get(["HR Manager"])
		self.assertEqual(out["totals"]["total"], 1350)
		self.assertEqual(out["totals"]["holiday_extra"], 450)
		self.assertEqual(out["totals"]["base"], 900)
		self.assertEqual(sum(w["total"] for w in out["workers"]), 1350)
		self.assertTrue(out["can_decide"])

	def test_worker_rows(self):
		out = self.get(["HR Manager"])
		e1 = [w for w in out["workers"] if w["employee"] == "E1"][0]
		self.assertEqual((e1["days"], e1["base"], e1["holiday_extra"], e1["total"]), (2, 450, 450, 900))
		self.assertEqual(len(e1["days_of"]), 2)
		e2 = [w for w in out["workers"] if w["employee"] == "E2"][0]
		self.assertEqual(e2["no_scan_days"], 1)
		self.assertIn("Holiday, no scan", e2["flags"])

	def test_fm_scoped(self):
		out = self.get(["Saboti FM"])
		self.assertEqual({w["employee"] for w in out["workers"]}, {"E1"})
		self.assertFalse(out["can_decide"])
		out = self.get(["Saboti FM"], farm="Vale")
		self.assertEqual({w["employee"] for w in out["workers"]}, {"E1"})


def raise_validation(msg, *a, **k):
	raise frappe.ValidationError(msg)


class Decide(unittest.TestCase):
	def decide(self, roles, decision="approve", note="Was on the gate all day", row=None, check_status="HR Review"):
		row = row or frappe._dict(name="R3", employee="E2", work_date="2026-12-12", holiday_name="Jamhuri Day",
			holiday_status="No scan — not doubled", paid=0, payment_ref=None, payroll_check="WMPC-1")
		db = mock.MagicMock()
		db.get_value.return_value = row
		with mock.patch.object(pay_sheet, "get_config", return_value=CFG), \
				mock.patch.object(pay_sheet, "_roles", return_value=roles), \
				mock.patch.object(pay_sheet, "_hr_standin", return_value=False), \
				mock.patch.object(pay_sheet.frappe, "db", new=db), \
				mock.patch.object(pay_sheet, "_check_of_row", return_value=frappe._dict(name="WMPC-1", status=check_status)), \
				mock.patch.object(pay_sheet.frappe, "session", new=frappe._dict(user="hr@x")), \
				mock.patch.object(pay_sheet, "_day_rows_for", return_value=[DAYS[2]]), \
				mock.patch.object(pay_sheet.frappe, "throw", side_effect=raise_validation), \
				mock.patch.object(pay_sheet.holiday_pay, "settle") as settle:
			out = pay_sheet.decide("R3", decision, note)
		return out, db, settle

	def test_approve_sets_status_and_settles(self):
		out, db, settle = self.decide(["HR Manager"])
		vals = db.set_value.call_args.args[2]
		self.assertEqual(vals["holiday_status"], "HR approved double")
		self.assertEqual(vals["holiday_decided_by"], "hr@x")
		self.assertEqual(vals["holiday_decision_note"], "Was on the gate all day")
		settle.assert_called_once_with("2026-12-12", "2026-12-12", ["E2"])
		self.assertEqual(out["row"], "R3")

	def test_refuse(self):
		_, db, _ = self.decide(["HR Manager"], decision="refuse")
		self.assertEqual(db.set_value.call_args.args[2]["holiday_status"], "HR refused double")

	def test_refusals(self):
		with self.assertRaises(frappe.ValidationError):
			self.decide(["HR Manager"], note=" ")
		with self.assertRaises(frappe.PermissionError):
			self.decide(["Saboti FM"])
		with self.assertRaises(frappe.ValidationError):
			self.decide(["HR Manager"], check_status="Approved")
		with self.assertRaises(frappe.ValidationError):
			self.decide(["HR Manager"], row=frappe._dict(name="R2", employee="E1", work_date="2026-12-11",
				holiday_name=None, holiday_status=None, paid=0, payment_ref=None, payroll_check="WMPC-1"))
		with self.assertRaises(frappe.ValidationError):
			self.decide(["HR Manager"], decision="maybe")


class Excel(unittest.TestCase):
	def test_header(self):
		sheet = {"check": dict(CHECK), "workers": pay_sheet.aggregate(DAYS), "totals": {}}
		wb = openpyxl.load_workbook(io.BytesIO(pay_sheet.workbook_bytes(sheet)))
		ws = wb["Pay sheet"]
		self.assertEqual([c.value for c in ws[1]], ["Worker", "ID", "Type", "Farm", "Days", "Activities",
			"Base pay", "Holiday extra", "Total", "Flags"])
		self.assertIn("Days", wb.sheetnames)
		self.assertEqual(wb["Days"].max_row, 4)
