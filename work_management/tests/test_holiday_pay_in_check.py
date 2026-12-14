"""Holiday double pay: the payroll check and payment runs settle before they read pay."""

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PAY = (ROOT / "api" / "payment.py").read_text()
SETTLE = 'frappe.call("work_management.holiday_pay.settle"'


def action(name):
	m = re.search(r'\n(\s*)(?:el)?if action == "' + name + r'"(?: or [^\n]*)?:\n', PAY)
	assert m, name
	ind = m.group(1)
	nxt = re.search(r'\n' + ind + r'elif ', PAY[m.end():])
	return PAY[m.start():m.end() + (nxt.start() if nxt else len(PAY))]


class TestSettleFirst(unittest.TestCase):
	def test_check_actions_settle_before_status_or_totals(self):
		cases = {
			"chk_create": "cd.insert(",
			"chk_detail": "wmpc_duplicates(",
			"chk_farm_approve": "SET we.payroll_check",
			"chk_hr_approve": '"status": "GM Review"',
		}
		for name, later in cases.items():
			body = action(name)
			self.assertIn(SETTLE, body, name)
			if name == "chk_create":
				self.assertLess(body.index(later), body.index(SETTLE), name)
			else:
				self.assertLess(body.index(SETTLE), body.index(later), name)
		gm = action("chk_hr_approve")
		self.assertLess(gm.index(SETTLE), gm.index('"status": "Approved"'))

	def test_payment_runs_settle_before_reading(self):
		for name in ("pay_worker_submit", "pay_bulk_submit"):
			bodies = [m for m in re.finditer(r'\n\s*(?:el)?if action == "' + name + r'":\n', PAY)]
			self.assertTrue(bodies, name)
			start = bodies[-1].start()
			body = PAY[start:start + 4000]
			self.assertIn(SETTLE, body, name)
			self.assertLess(body.index(SETTLE), body.index("FROM `tabWork Actuals Employee`"), name)


class TestIssues(unittest.TestCase):
	def test_holiday_no_scan_issue(self):
		self.assertIn('"holiday_no_scan": ("ack", "HR", "Holiday worked, no scan — not doubled")', PAY)
		self.assertIn('add("holiday_no_scan"', PAY)

	def test_off_paid_skips_doubled_days(self):
		i = PAY.index('add("off_paid"')
		chunk = PAY[i - 300:i]
		self.assertIn("r.hstatus not in (\"Doubled\", \"HR approved double\")", chunk)
		self.assertIn("IFNULL(we.holiday_status, '') hstatus", PAY)
