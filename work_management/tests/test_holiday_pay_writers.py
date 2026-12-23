"""Holiday double pay survives the other screens that rewrite pay."""

import re
import unittest
from pathlib import Path
from unittest import mock

import frappe

from work_management import absent_pay, holiday_pay

ROOT = Path(__file__).resolve().parents[1]
PAY = (ROOT / "api" / "payment.py").read_text()
RATES = (ROOT / "api" / "rates.py").read_text()
SETTLE = 'frappe.call("work_management.holiday_pay.settle_rows"'
REPRICE = 'frappe.call("work_management.holiday_pay.reprice"'


def action(src, name):
	m = re.search(r'(?:el)?if action == "' + name + r'"[^\n]*:\n', src)
	assert m, name
	nxt = re.search(r'\n\s+elif action == "', src[m.end():])
	return src[m.start():m.end() + (nxt.start() if nxt else len(src))]


class TestAbsentPay(unittest.TestCase):
	def test_zero_saves_the_base_and_restore_settles(self):
		db = mock.MagicMock()
		row = frappe._dict(name="R1", parent="ACT-1", actual_quantity=10, amount=900, holiday_extra=450,
			employee_name="W", farm="F")
		db.sql.return_value = [row]
		fx = mock.MagicMock()
		with mock.patch.object(absent_pay.frappe, "db", new=db), \
				mock.patch.object(absent_pay.frappe, "new_doc", return_value=fx), \
				mock.patch.object(absent_pay, "_open_check", return_value=None), \
				mock.patch.object(absent_pay, "_retotal"), \
				mock.patch.object(absent_pay.frappe, "session", new=frappe._dict(user="hr@x")), \
				mock.patch.object(absent_pay.frappe.utils, "now", return_value="2026-12-14 10:00:00"), \
				mock.patch.object(holiday_pay, "settle") as zs:
			absent_pay.zero_day("E1", "2026-12-12")
		zs.assert_called_once_with("2026-12-12", "2026-12-12", ["E1"])
		self.assertEqual(fx.amount_before, 450)

		db = mock.MagicMock()
		db.get_value.return_value = frappe._dict(amount=0, paid=0, payment_ref=None)
		fix = frappe._dict(name="FX1", zeroed_row="R1", zeroed_actuals="ACT-1", amount_before=450,
			reason=absent_pay.TAG + ".", payroll_check=None)
		calls = []
		with mock.patch.object(absent_pay.frappe, "db", new=db), \
				mock.patch.object(absent_pay.frappe, "get_all", return_value=[fix]), \
				mock.patch.object(absent_pay, "_retotal"), \
				mock.patch.object(absent_pay.frappe.utils, "now", return_value="2026-12-14 10:00:00"), \
				mock.patch.object(holiday_pay, "settle", side_effect=lambda *a, **k: calls.append((a, k))):
			absent_pay.restore_day("E1", "2026-12-12")
		db.set_value.assert_any_call("Work Actuals Employee", "R1", "amount", 450, update_modified=False)
		self.assertEqual(calls, [(("2026-12-12", "2026-12-12", ["E1"]), {})])

	def test_zero_query_reads_holiday_extra(self):
		src = (ROOT / "absent_pay.py").read_text()
		body = src[src.index("def zero_day"):src.index("def restore_day")]
		self.assertIn("we.holiday_extra", body)


class TestSettleRows(unittest.TestCase):
	def test_settle_rows_groups_by_range(self):
		db = mock.MagicMock()
		db.sql.return_value = [frappe._dict(employee="E1", work_date="2026-12-12"),
			frappe._dict(employee="E2", work_date="2026-12-14")]
		with mock.patch.object(holiday_pay.frappe, "db", new=db), \
				mock.patch.object(holiday_pay, "settle", return_value={"rows": 1, "extra": 5}) as s:
			holiday_pay.settle_rows(["R1", "R2"])
		s.assert_called_once_with("2026-12-12", "2026-12-14", ["E1", "E2"])

	def test_settle_rows_empty(self):
		with mock.patch.object(holiday_pay, "settle") as s:
			self.assertEqual(holiday_pay.settle_rows([]), {"rows": 0, "extra": 0})
		s.assert_not_called()


class TestReprice(unittest.TestCase):
	def run_it(self, cur, base):
		db = mock.MagicMock()
		db.get_value.return_value = frappe._dict(cur)
		with mock.patch.object(holiday_pay.frappe, "db", new=db):
			total = holiday_pay.reprice("R1", base)
		return total, db.set_value.call_args

	def test_doubled_row_keeps_its_ratio(self):
		total, call = self.run_it({"amount": 900, "holiday_extra": 450}, 500)
		self.assertEqual(total, 1000)
		self.assertEqual(call.args[2], {"amount": 1000, "holiday_base": 500, "holiday_extra": 500})
		self.assertEqual(call.kwargs, {"update_modified": False})

	def test_plain_row_gets_the_base(self):
		total, call = self.run_it({"amount": 450, "holiday_extra": 0}, 500)
		self.assertEqual(total, 500)
		self.assertEqual(call.args[2], {"amount": 500})

	def test_zero_base(self):
		total, call = self.run_it({"amount": 900, "holiday_extra": 450}, 0)
		self.assertEqual(total, 0)
		self.assertEqual(call.args[2], {"amount": 0, "holiday_base": 0, "holiday_extra": 0})


class TestGeneratedApi(unittest.TestCase):
	def test_payment_actions_settle(self):
		for name in ("pay_worker_edit_day", "pay_fix_unvalued", "pay_recalc_wages", "pay_worker_edit_days"):
			self.assertIn(SETTLE, action(PAY, name), name)

	def test_rate_from_base_not_total(self):
		for name in ("pay_worker_edit_day", "pay_worker_edit_days"):
			body = action(PAY, name)
			self.assertIn("old_amt = frappe.utils.flt(row.amount) - frappe.utils.flt(row.holiday_extra)", body, name)
			self.assertIn('"holiday_extra"', body, name)

	def test_recalc_wages_compares_base(self):
		body = action(PAY, "pay_recalc_wages")
		self.assertIn("IFNULL(we.holiday_extra, 0) hx", body)
		self.assertIn("frappe.utils.flt(r.amount) - frappe.utils.flt(r.hx)", body)

	def test_check_fix_settles(self):
		i = PAY.index('"actual_quantity": fr_new_q')
		self.assertIn(SETTLE, PAY[i:i + 600])

	def test_rate_mismatch_ignores_holiday_extra(self):
		i = PAY.index('add("rate_mismatch"')
		chunk = PAY[i - 900:i]
		self.assertIn("frappe.utils.flt(r.amount) - frappe.utils.flt(r.hx)", chunk)
		self.assertIn("IFNULL(we.holiday_extra, 0) hx", PAY)

	def test_edits_reprice(self):
		for name in ("pay_worker_edit_day", "pay_recalc_wages", "pay_worker_edit_days"):
			self.assertIn(REPRICE, action(PAY, name), name)
		i = PAY.index('"actual_quantity": fr_new_q')
		self.assertIn(REPRICE, PAY[i:i + 400])

	def test_rates_revalue_and_revert_on_base(self):
		self.assertGreaterEqual(RATES.count(SETTLE), 3)
		self.assertGreaterEqual(RATES.count(REPRICE), 3)
		self.assertNotIn('"Work Actuals Employee", r.rowname, "amount"', RATES)
		self.assertNotIn('"Work Actuals Employee", ln.ref_name, "amount",', RATES)
		self.assertNotIn('"Work Actuals Employee", ca_we.name, "amount"', RATES)
		self.assertIn("old_amt = frappe.utils.flt(r.amount) - frappe.utils.flt(r.hx)", RATES)
		self.assertIn("ln.old_amount = frappe.utils.flt(ca_we.amount) - frappe.utils.flt(ca_we.hx)", RATES)


class TestDeskSave(unittest.TestCase):
	def doc(self, amount, extra, base):
		row = frappe._dict(employee="E1", work_date="2026-12-12", actual_quantity=10, count_in_payroll=1,
			amount=amount, holiday_extra=extra, holiday_base=base)
		return frappe._dict(rate=45, task="T", employees=[row]), row

	def test_doubled_row_survives_a_desk_save(self):
		from work_management import duplicate_guard
		doc, row = self.doc(900, 450, 450)
		with mock.patch.object(duplicate_guard, "period_rate", return_value=0):
			duplicate_guard.recompute(doc)
		self.assertEqual(row.amount, 900)
		self.assertEqual(doc.total_payment, 900)

	def test_wrong_base_is_corrected_and_extra_kept_consistent(self):
		from work_management import duplicate_guard
		doc, row = self.doc(1000, 500, 500)
		with mock.patch.object(duplicate_guard, "period_rate", return_value=0):
			duplicate_guard.recompute(doc)
		self.assertEqual(row.holiday_base, 450)
		self.assertEqual(row.amount, 900)


ACT = (ROOT / "api" / "actuals.py").read_text()


class TestActualsScreenSave(unittest.TestCase):
	"""The Actuals screen rebuilds a record's rows on every save."""

	def test_hr_decisions_survive_the_rebuild(self):
		self.assertGreaterEqual(ACT.count("hp_keep = wm_hp_keep(d)"), 2)
		i = ACT.index('row = d.append("employees", {})')
		chunk = ACT[i:i + 1600]
		self.assertIn("hp_keep.get(", chunk)
		self.assertIn("row.holiday_status", chunk)
		self.assertIn("row.holiday_decided_by", chunk)

	def test_pay_change_compares_settled_totals(self):
		i = ACT.index("if ep_before and (ep_moved or abs(")
		chunk = ACT[i - 1200:i]
		self.assertIn('d.total_payment = frappe.db.get_value("Work Management Actuals", d.name, "total_payment")', chunk)

	def test_screen_gets_the_settled_total(self):
		i = ACT.index('out["total_payment"] =')
		self.assertIn('frappe.db.get_value("Work Management Actuals", d.name, "total_payment")', ACT[i:i + 200])


class TestHolidayListAssignment(unittest.TestCase):
	HLA = {"E1": [("2026-12-01", "Emp Assigned"), ("2026-01-01", "Old Assigned")],
		"Kaitet Ltd.": [("2026-11-25", "Co Assigned")]}

	def test_assignment_wins_like_hrms(self):
		f = holiday_pay._list_for
		self.assertEqual(f("E1", "Kaitet Ltd.", "2026-12-12", "Own", "Co", "S", self.HLA), "Emp Assigned")
		self.assertEqual(f("E1", "Kaitet Ltd.", "2026-11-30", "Own", "Co", "S", self.HLA), "Old Assigned")
		self.assertEqual(f("E2", "Kaitet Ltd.", "2026-12-12", "Own", "Co", "S", self.HLA), "Co Assigned")
		self.assertEqual(f("E2", "Kaitet Ltd.", "2026-11-01", "Own", "Co", "S", self.HLA), "Own")
		self.assertEqual(f("E2", "Other", "2026-12-12", None, None, "S", self.HLA), "S")
		self.assertEqual(f("E2", "Other", "2026-12-12", None, None, None, {}), None)
