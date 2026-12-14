"""Holiday double pay: the rule for one worker-day (pure, site-less)."""

import unittest

from work_management.holiday_pay import holiday_list_for, row_outcome

START = "2026-12-12"


def row(amount=450, base=None, extra=None, status=None, date="2026-12-12", counted=1):
	return {"amount": amount, "holiday_base": base, "holiday_extra": extra, "holiday_status": status,
		"work_date": date, "count_in_payroll": counted}


def run(r, holiday="Jamhuri Day", scan=True, mult=2, enabled=True, start=START):
	return row_outcome(r, holiday, scan, mult, enabled, start)


class TestRowOutcome(unittest.TestCase):
	def test_scan_doubles(self):
		o = run(row())
		self.assertEqual(o["holiday_base"], 450)
		self.assertEqual(o["holiday_extra"], 450)
		self.assertEqual(o["amount"], 900)
		self.assertEqual(o["holiday_status"], "Doubled")
		self.assertEqual(o["holiday_name"], "Jamhuri Day")

	def test_no_scan_not_doubled(self):
		o = run(row(), scan=False)
		self.assertEqual((o["holiday_extra"], o["amount"]), (0, 450))
		self.assertEqual(o["holiday_status"], "No scan — not doubled")

	def test_idempotent(self):
		o = run(row())
		again = run(row(o["amount"], o["holiday_base"], o["holiday_extra"], o["holiday_status"]))
		self.assertEqual(o, again)

	def test_other_writer_reset_amount(self):
		o = run(row(500, 450, 450, "Doubled"))
		self.assertEqual(o["holiday_base"], 500)
		self.assertEqual(o["amount"], 1000)

	def test_before_start(self):
		o = run(row(date="2026-10-20"))
		self.assertEqual(o["amount"], 450)
		self.assertEqual(o["holiday_extra"], 0)
		self.assertEqual(o["holiday_status"], "Before start date")

	def test_disabled_returns_to_base(self):
		o = run(row(900, 450, 450, "Doubled"), enabled=False)
		self.assertEqual((o["amount"], o["holiday_extra"]), (450, 0))

	def test_hr_decisions_stick(self):
		o = run(row(status="HR approved double"), scan=False)
		self.assertEqual((o["amount"], o["holiday_status"]), (900, "HR approved double"))
		o = run(row(status="HR refused double"), scan=True)
		self.assertEqual((o["amount"], o["holiday_status"]), (450, "HR refused double"))

	def test_not_counted_in_payroll(self):
		o = run(row(counted=0))
		self.assertEqual((o["amount"], o["holiday_extra"], o["holiday_status"]), (450, 0, None))

	def test_not_a_holiday(self):
		o = run(row(900, 450, 450, "Doubled"), holiday=None)
		self.assertEqual((o["amount"], o["holiday_extra"], o["holiday_status"]), (450, 0, None))

	def test_multiplier_setting(self):
		o = run(row(400), mult=1.5)
		self.assertEqual((o["holiday_extra"], o["amount"]), (200, 600))

	def test_zero_amount(self):
		o = run(row(0))
		self.assertEqual((o["holiday_extra"], o["amount"]), (0, 0))


class TestListFallback(unittest.TestCase):
	def test_list_fallback(self):
		self.assertEqual(holiday_list_for(None, "Sunday Week Off 2026", "Local Holidays 2026"), "Sunday Week Off 2026")
		self.assertEqual(holiday_list_for(None, None, "Local Holidays 2026"), "Local Holidays 2026")
		self.assertEqual(holiday_list_for("Emp List", "Co", "S"), "Emp List")
		self.assertIsNone(holiday_list_for("", None, None))
