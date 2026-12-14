"""Holiday double pay: settle() applies the rule to open worker-days."""

import ast
import unittest
from pathlib import Path
from unittest import mock

from work_management import holiday_pay

ROOT = Path(__file__).resolve().parents[1]
SRC = (ROOT / "holiday_pay.py").read_text()
ON = {"enabled": True, "multiplier": 2.0, "start": "2026-12-12", "national_list": "Local Holidays 2026"}
OFF = dict(ON, enabled=False)


def r(name="R1", emp="E1", amount=450, base=None, extra=None, status=None, paid=0, ref="", check_status=None,
		date="2026-12-12"):
	return frappe_dict(name=name, parent="ACT-1", employee=emp, work_date=date, amount=amount, holiday_base=base,
		holiday_extra=extra, holiday_status=status, holiday_name="Jamhuri Day" if status else None, count_in_payroll=1, paid=paid,
		payment_ref=ref, check_status=check_status)


def frappe_dict(**kw):
	import frappe
	return frappe._dict(kw)


class Harness:
	def __init__(self, rows, scans=(("E1", "2026-12-12"),), settings=ON):
		self.db = mock.MagicMock()
		self.patches = [
			mock.patch.object(holiday_pay.frappe, "db", new=self.db),
			mock.patch.object(holiday_pay, "settings", return_value=settings),
			mock.patch.object(holiday_pay, "_open_rows", return_value=rows),
			mock.patch.object(holiday_pay, "_holidays_by_employee",
				return_value={"E1": {"2026-12-12": "Jamhuri Day"}, "E2": {"2026-12-12": "Jamhuri Day"}}),
			mock.patch.object(holiday_pay, "_scans", return_value={(e, d) for e, d in scans}),
			mock.patch.object(holiday_pay, "_retotal"),
			mock.patch.object(holiday_pay, "_now", return_value="2026-12-14 10:00:00"),
		]

	def __enter__(self):
		for p in self.patches:
			p.start()
		return self

	def __exit__(self, *a):
		for p in self.patches:
			p.stop()

	def writes(self):
		return [c for c in self.db.set_value.call_args_list if c.args[0] == "Work Actuals Employee"]


class TestWiring(unittest.TestCase):
	def test_hooks(self):
		h = (ROOT / "hooks.py").read_text()
		self.assertIn('"work_management.holiday_pay.on_actuals_update"', h)
		self.assertIn('"work_management.holiday_pay.sweep"', h)
		self.assertIn('"work_management.duplicate_guard.on_actuals_update"', h)

	def test_functions_exist(self):
		names = {n.name for n in ast.parse(SRC).body if isinstance(n, ast.FunctionDef)}
		for f in ("settings", "settle", "on_actuals_update", "sweep", "row_outcome", "holiday_list_for"):
			self.assertIn(f, names)

	def test_selection_excludes_locked(self):
		body = SRC[SRC.index("def _open_rows"):]
		self.assertIn("IFNULL(we.paid, 0) = 0", body)
		self.assertIn("IFNULL(we.payment_ref, '') = ''", body)
		self.assertIn("weekly_off = 0", SRC)


class TestSettle(unittest.TestCase):
	def test_locked_rows_skipped(self):
		rows = [r("A", paid=1), r("B", ref="PAY-1"), r("C", check_status="Approved"), r("D", check_status="Sent")]
		with Harness(rows) as h:
			out = holiday_pay.settle("2026-12-12", "2026-12-12")
			self.assertEqual(h.writes(), [])
		self.assertEqual(out["rows"], 0)

	def test_cancelled_check_is_open(self):
		with Harness([r(check_status="Cancelled")]) as h:
			holiday_pay.settle("2026-12-12", "2026-12-12")
			self.assertEqual(len(h.writes()), 1)

	def test_doubles_and_reports(self):
		with Harness([r()]) as h:
			out = holiday_pay.settle("2026-12-12", "2026-12-12")
			vals = h.writes()[0].args[2]
		self.assertEqual(vals["amount"], 900)
		self.assertEqual(vals["holiday_status"], "Doubled")
		self.assertIn("holiday_changed_at", vals)
		self.assertEqual(out, {"rows": 1, "extra": 450})

	def test_late_scan_doubles_on_refresh(self):
		with Harness([r(emp="E2")], scans=()) as h:
			holiday_pay.settle("2026-12-12", "2026-12-12")
			first = h.writes()[0].args[2]
		self.assertNotIn("amount", first)
		self.assertEqual(first["holiday_status"], "No scan — not doubled")
		with Harness([r(emp="E2", amount=450, base=450, extra=0, status="No scan — not doubled")],
				scans=(("E2", "2026-12-12"),)) as h:
			holiday_pay.settle("2026-12-12", "2026-12-12")
			second = h.writes()[0].args[2]
		self.assertEqual((second["amount"], second["holiday_status"]), (900, "Doubled"))

	def test_disabled_restores_base_on_open_rows(self):
		with Harness([r(amount=900, base=450, extra=450, status="Doubled")], settings=OFF) as h:
			out = holiday_pay.settle("2026-12-12", "2026-12-12")
			vals = h.writes()[0].args[2]
		self.assertEqual((vals["amount"], vals["holiday_extra"]), (450, 0))
		self.assertEqual(out["extra"], -450)

	def test_unchanged_rows_not_written(self):
		with Harness([r(amount=900, base=450, extra=450, status="Doubled")]) as h:
			holiday_pay.settle("2026-12-12", "2026-12-12")
			holiday_pay.settle("2026-12-12", "2026-12-12")
			self.assertEqual(h.writes(), [])

	def test_writes_skip_modified(self):
		with Harness([r()]) as h:
			holiday_pay.settle("2026-12-12", "2026-12-12")
			self.assertEqual(h.writes()[0].kwargs.get("update_modified"), False)
