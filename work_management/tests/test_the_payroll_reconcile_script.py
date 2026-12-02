"""scripts/console/payroll_2_reconcile.py: slip Basic vs WM, the gap classified.

The script is pasted into System Console on live, so it has to survive
RestrictedPython (no imports, no tuple unpacking, no set(), no .format()) and it
must write nothing. Here it runs through safe_exec exactly as System Console
calls it, against one worker with a hand-made slip, and the gap has to split
into the classes the way the arithmetic says.

    bench --site kentrout.local run-tests --app work_management \\
        --module work_management.tests.test_the_payroll_reconcile_script
"""

import os
import re
import unittest
from unittest import mock

import frappe

from work_management.tests.test_the_off_day_bonus_rule import BonusCase, required_days

SCRIPT = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))),
	"scripts", "console", "payroll_2_reconcile.py")


def source():
	with open(SCRIPT) as f:
		return f.read()


def code_only():
	return "\n".join(line.split("#")[0] for line in source().splitlines())


class TheScriptKeepsTheConsoleRules(unittest.TestCase):
	def test_no_imports(self):
		self.assertIsNone(re.search(r"^\s*(import|from)\s", code_only(), re.M))

	def test_no_tuple_unpacking_in_loops_or_assignments(self):
		self.assertIsNone(re.search(r"\bfor\s+\w+\s*,", code_only()))
		self.assertIsNone(re.search(r"^\s*\w+\s*,\s*\w+\s*=", code_only(), re.M))

	def test_none_of_the_forbidden_calls(self):
		code = code_only()
		for banned in ("set(", ".format(", "set_value", "has_permission"):
			with self.subTest(banned=banned):
				self.assertNotIn(banned, code.replace("set_single_value", "").replace("setdefault(", ""))

	def test_writes_nothing(self):
		code = code_only()
		for verb in ("db_set", ".insert(", ".save(", ".delete(", "db_insert", "UPDATE ", "DELETE ", "INSERT "):
			with self.subTest(verb=verb):
				self.assertNotIn(verb, code)

	def test_dry_run_defaults_true(self):
		self.assertIn("DRY_RUN = True", source())

	def test_names_the_classes_and_the_unmodelled_components(self):
		src = source()
		for text in ("(a) joining / relieving", "(b) rest-day rate", "(c) absence week",
				"(d) slip paid a day with no WM actuals", "Overtime", "Acting Allowance", "Wage Refund",
				"Not modelled by WM"):
			self.assertIn(text, src)


class OneWorkerReconciled(BonusCase):
	"""Present every required day of Oct 19 - Nov 14 except Absent on Wed 4 Nov.

	Slip: 31 days in 21 Oct - 20 Nov, less the absent day = 30 payment days at a
	daily wage of 500, Basic 15,000. WM: actuals on 21 Oct only (19 and 20 Oct are
	before the month), bonus 3 x 400 (the 2-8 Nov week lost to the absence).

	Expected classes:
	  (b) three earned weeks, Sunday paid 500 vs 400:      3 x 100 =    300
	  (c) the absence week's Sunday, no bonus:                          500
	  (d) 25 weekdays the slip paid with no WM actuals:   25 x 500 = 12,500
	  (e) 21 Oct: 500 wage vs the day's actuals:               500 - actuals
	and nothing unexplained.
	"""

	WAGE = 500

	def setUp(self):
		super().setUp()
		self.mark([d for d in required_days() if d != "2026-11-04"])
		self.mark(["2026-11-04"], status="Absent")
		frappe.db.set_value("Employee", self.worker, {"date_of_joining": "2020-01-01", "relieving_date": None},
			update_modified=False)
		slip = frappe.get_doc({"doctype": "Salary Slip", "employee": self.worker,
			"employee_name": frappe.db.get_value("Employee", self.worker, "employee_name"),
			"company": self.company, "start_date": "2026-10-21", "end_date": "2026-11-20",
			"posting_date": "2026-11-20", "payment_days": 30, "total_working_days": 31, "docstatus": 0})
		slip.name = "WM-TEST-SLIP-RECON"
		slip.db_insert()
		for comp, abbr, amount in (("Basic Salary", "BS", 15000), ("Overtime 1.5", "OT15", 750),
				("Acting Allowance", "ActAlw", 200)):
			row = frappe.get_doc({"doctype": "Salary Detail", "parent": slip.name, "parenttype": "Salary Slip",
				"parentfield": "earnings", "salary_component": comp, "abbr": abbr, "amount": amount})
			row.db_insert()
		self.actual_21 = frappe.db.sql("""SELECT COALESCE(SUM(amount),0) FROM `tabWork Actuals Employee`
			WHERE parent=%s AND employee=%s AND work_date='2026-10-21'""", (self.p.act, self.worker))[0][0]

	def run_script(self):
		from frappe.utils.safe_exec import safe_exec

		frappe.local.debug_log = []
		with mock.patch("frappe.utils.safe_exec.is_safe_exec_enabled", return_value=True):
			safe_exec(source(), script_filename="System Console")
		return "\n".join(str(x) for x in frappe.local.debug_log)

	def worker_block(self, out):
		"""This worker's lines: up to the next worker or the summary rule."""
		start = out.index(self.worker + " ")
		ends = [i for i in (out.find("\nHR-", start + 1), out.find("\n====", start + 1)) if i > 0]
		return out[start:min(ends)] if ends else out[start:]

	def amount(self, block, key):
		m = re.search(r"\b" + re.escape(key) + r":(-?[0-9.]+)", block)
		return float(m.group(1)) if m else 0.0

	def test_the_gap_splits_into_the_classes(self):
		out = self.run_script()
		block = self.worker_block(out)
		self.assertIn("Basic=15000.0", block)
		self.assertIn("bonus=1200.0", block)
		self.assertAlmostEqual(self.amount(block, "b"), 300, places=2)
		self.assertAlmostEqual(self.amount(block, "c"), 500, places=2)
		self.assertAlmostEqual(self.amount(block, "d"), 12500, places=2)
		self.assertAlmostEqual(self.amount(block, "e"), self.WAGE - float(self.actual_21), places=2)
		gap_line = [x for x in block.splitlines() if x.strip().startswith("GAP")][0]
		self.assertNotIn("unexplained:", gap_line)

	def test_d_lists_the_dates_and_their_attendance(self):
		block = self.worker_block(self.run_script())
		line = [x for x in block.splitlines() if x.strip().startswith("(d)")][0]
		self.assertIn("10-22 Present", line)
		self.assertIn("11-16 unmarked", line)
		self.assertNotIn("11-04", line, "an Absent day the slip did not pay is not (d)")

	def test_the_absence_week_is_named(self):
		block = self.worker_block(self.run_script())
		self.assertIn("11-02->11-08 forfeited: 11-04=Absent", block)

	def test_overtime_and_acting_are_listed_apart_not_in_the_gap(self):
		out = self.run_script()
		block = self.worker_block(out)
		self.assertIn("not modelled by WM: Acting Allowance=200.0, Overtime=750.0", block)
		gap = float(re.search(r"GAP\s+(-?[0-9.]+)", block).group(1))
		self.assertAlmostEqual(gap, 15000 - float(self.actual_21) - 1200, places=2)
		summary = out[out.index("Not modelled by WM (listed"):]
		self.assertRegex(summary, r"Overtime\s+750\.0")

	def test_a_joiner_lands_in_class_a(self):
		frappe.db.set_value("Employee", self.worker, "date_of_joining", "2026-11-11", update_modified=False)
		block = self.worker_block(self.run_script())
		self.assertIn("joined 2026-11-11", block)
		self.assertNotEqual(self.amount(block, "a"), 0)
		# the weeks before joining are (a), not absence weeks; 9-15 Nov is earned
		self.assertNotIn("forfeited", block)
		self.assertIn("bonus recovered by the joining/relieving fix", block)
