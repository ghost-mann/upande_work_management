"""2026-12-08, the user: "stop the clerks sending straight to GM approval".

An early close confirmed every open record on the plan at once with only the
closer's name on it, so 42 records in WMPC-1908139 went from the clerk to
"GM approved" with no farm manager or HR step. A close now puts them into the
normal chain: drafts are submitted, the farm's own farm manager closing counts
as the farm manager step, and HR and the GM approve as usual."""
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ACT = (ROOT / "api" / "actuals.py").read_text()


def close_block():
	b = ACT[ACT.index('elif action == "act_close_confirm":'):]
	return b[:b.index('elif action == "act_close_reject":')]


class TestEarlyCloseGoesThroughTheChain(unittest.TestCase):
	def setUp(self):
		self.b = close_block()

	def test_close_never_writes_confirmed_or_gm_approval(self):
		self.assertNotIn('"workflow_state", "CONFIRMED"', self.b)
		self.assertNotIn('"gm_approved_by"', self.b)
		self.assertNotIn('"docstatus", 1', self.b)

	def test_a_draft_is_submitted_into_the_chain(self):
		self.assertIn('cl_ws = STAGE_NEXT["actuals_submit"]', self.b)

	def test_the_farms_own_fm_closing_is_the_fm_step(self):
		self.assertIn("close_as_fm = 1 if (close_farm and str(close_farm).strip() in wmg_fm) else 0", self.b)
		self.assertIn('cl_ws == STAGE_STATE["actuals_farm_manager"]', self.b)
		self.assertIn('"fm_approved_by": frappe.session.user', self.b)
		self.assertIn('"quality_score": gm_rating', self.b)

	def test_nobody_approves_their_own_entry_by_closing(self):
		self.assertIn('frappe.session.user != (cl_by.get("entered_by") or cl_by.get("owner"))', self.b)

	def test_missing_day_records_keep_their_own_approvers(self):
		self.assertIn("AND IFNULL(ac.missing_work_fix, 0) = 0", self.b)

	def test_only_a_fully_approved_record_is_submitted(self):
		self.assertIn('if cl_ws == "CONFIRMED":', self.b)
		self.assertIn('wmg_finalise(ar.nm, "CONFIRMED")', self.b)
