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
	"""2026-12-08: only the GM role could clear GM issues; the GM's stand-in now clears
	them too."""

	def test_stand_in_may_clear_gm_issues(self):
		may = PAY[PAY.index("def wmi_may(owner):"):]
		may = may[:may.index('if owner == "HR":')]
		self.assertIn("return pc_gm or pc_gm_si", may)

	def test_screen_offers_the_stand_in_the_acknowledge_button(self):
		self.assertIn('(parts[0]==="GM"&&me.gm_si)', JS)
		self.assertIn('"gm_si": 1 if pc_gm_si else 0', PAY)

	def test_refused_approve_gives_the_button_back(self):
		self.assertIn('if(r.error){ if(btn) btn.disabled=false;', JS)
		self.assertIn('pcDo({action:"chk_gm_approve"}, "Approved: HR can send it to payroll", this)', JS)


class TestAnyoneOnTheStepAcknowledges(unittest.TestCase):
	"""2026-12-23, the user: keep it open. The GM approves every record, so refusing an
	acknowledgement from whoever is on the record locked him out of the check on 8, 18
	and 23 December. Whoever owns the issue clears it; the log says when the record was
	their own."""

	def ack(self):
		body = PAY[PAY.index('elif action == "chk_ack":'):]
		return body[:body.index("elif action ==", 20)]

	def test_being_on_the_record_does_not_refuse_it(self):
		self.assertNotIn("somebody else must acknowledge", PAY)
		self.assertNotIn("you cannot acknowledge them", PAY)

	def test_the_owner_of_the_issue_still_does(self):
		self.assertIn('elif not wmi_may(ak_now[kk]["owner"]):', self.ack())

	def test_the_log_says_it_was_their_own_record(self):
		self.assertIn('" (entered or approved the record themselves)"', self.ack())
