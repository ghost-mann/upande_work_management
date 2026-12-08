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
		self.assertIn("elif not pc_reason and not (pc_hr or pc_gm or pc_gm_si):", body)
		self.assertIn('ak_reason = pc_reason or ("Acknowledged by the GM" if pc_gm else', body)
		self.assertIn("Acknowledged by the GM's stand-in", body)
		self.assertIn("fx.reason = ak_reason", body)

	def test_screen_skips_the_reason_for_hr_and_gm(self):
		self.assertIn("if(!r && !(me.hr||me.gm||me.gm_si)){ r=pcReason(); if(!r) return; }", JS)


class TestGmStandInClearsGmIssues(unittest.TestCase):
	"""2026-12-08: the GM approved 42 records himself (FM and HR steps skipped). He may not
	acknowledge those, and only the GM role could clear GM issues, so WMPC-1908139 could
	never be GM-approved. The GM's stand-in now clears GM issues too."""

	def test_stand_in_may_clear_gm_issues(self):
		may = PAY[PAY.index("def wmi_may(owner):"):]
		may = may[:may.index('if owner == "HR":')]
		self.assertIn("return pc_gm or pc_gm_si", may)

	def test_nobody_clears_their_own_records(self):
		body = PAY[PAY.index('elif action == "chk_ack":'):]
		self.assertIn("so somebody else must acknowledge it", body)

	def test_screen_offers_the_stand_in_the_acknowledge_button(self):
		self.assertIn('(parts[0]==="GM"&&me.gm_si)', JS)
		self.assertIn('"gm_si": 1 if pc_gm_si else 0', PAY)

	def test_approval_error_names_the_approvers_own_records(self):
		body = PAY[PAY.index('elif action == "chk_hr_approve" or action == "chk_gm_approve":'):]
		body = body[:body.index('elif action == "chk_send_back":')]
		self.assertIn("are on records you entered or approved", body)
		self.assertIn("the GM's stand-in", body)

	def test_refused_approve_gives_the_button_back(self):
		self.assertIn('if(r.error){ if(btn) btn.disabled=false;', JS)
		self.assertIn('pcDo({action:"chk_gm_approve"}, "Approved: HR can send it to payroll", this)', JS)
