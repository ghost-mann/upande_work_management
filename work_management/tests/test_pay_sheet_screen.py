"""The Pay sheet tab in the payroll check (Work Payment screen)."""

import os
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
JS = (ROOT / "public" / "js" / "work-payment.js").read_text()
MIRROR = os.environ.get("WM_MIRROR", "/home/austin/vscodeProjects/kaitet-work-management")


class TestPaySheetScreen(unittest.TestCase):
	def test_calls_the_app_methods(self):
		for m in ("work_management.pay_sheet.get", "work_management.pay_sheet.decide", "work_management.pay_sheet.xlsx"):
			self.assertIn(m, JS)

	def test_words(self):
		for w in ("Pay sheet", "Holiday extra", "changed after FM approval", "Approve double", "Refuse double",
				"Download Excel"):
			self.assertIn(w, JS)

	def test_tab_row_in_an_opened_check(self):
		body = JS[JS.index("function renderCheck"):]
		self.assertIn('data-pct="sheet"', body)
		self.assertIn('id="pc-sheet"', body)

	def test_decide_needs_a_reason(self):
		body = JS[JS.index("function pcsDecide"):]
		self.assertIn("pcReason()", body[:600])

	@unittest.skipUnless(Path(MIRROR, "web_pages", "work-payment.js").exists(), "mirror not present")
	def test_mirror_and_app_are_identical(self):
		self.assertEqual(Path(MIRROR, "web_pages", "work-payment.js").read_text(), JS)
