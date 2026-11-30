"""2026-11-30, the user: HR and the GM acknowledge payroll check issues without
typing a reason (a default is logged); a farm manager still gives one."""
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PAY = (ROOT / "api" / "payment.py").read_text()
JS = (ROOT / "public" / "js" / "work-payment.js").read_text()


class TestAckReason(unittest.TestCase):
	def test_server_needs_a_reason_only_from_a_farm_manager(self):
		body = PAY[PAY.index('elif action == "chk_ack":'):]
		body = body[:body.index("elif action ==", 20)]
		self.assertIn("elif not pc_reason and not (pc_hr or pc_gm):", body)
		self.assertIn('ak_reason = pc_reason or ("Acknowledged by the GM" if pc_gm else "Acknowledged by HR")', body)
		self.assertIn("fx.reason = ak_reason", body)

	def test_screen_skips_the_reason_for_hr_and_gm(self):
		self.assertIn("if(!r && !(me.hr||me.gm)){ r=pcReason(); if(!r) return; }", JS)
