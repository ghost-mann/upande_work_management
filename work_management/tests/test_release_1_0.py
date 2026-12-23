"""Release 1.0: the faults the December audit found, each pinned where it was fixed."""

import os
import re
import unittest
from unittest import mock

from work_management import duplicate_guard, missing_work

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def src(*p):
	with open(os.path.join(HERE, *p)) as f:
		return f.read()


ACT, ASG, PLN, RAT, MAS, PAY = (src("api", x + ".py") for x in
	("actuals", "assigner", "planner", "rates", "masterplan", "payment"))
JS = {n: src("public", "js", "work-" + n + ".js") for n in ("actuals", "assigner", "planner", "payment")}


class Row(dict):
	__getattr__ = dict.get

	def __setattr__(self, k, v):
		self[k] = v


class Doc(Row):
	def is_new(self):
		return False


class TestRejectedCanBeCorrected(unittest.TestCase):
	def test_state_moves_to_draft_before_the_document_is_loaded(self):
		i = ACT.index('d = frappe.get_doc("Work Management Actuals", existing[0])')
		self.assertIn('{"workflow_state": "Draft"', ACT[i - 400:i])

	def test_a_cancelled_record_is_never_resumed(self):
		self.assertIn('"docstatus": 0}', ACT[ACT.index("existing = frappe.db.get_all"):][:500])

	def test_plans_and_assignments_too(self):
		self.assertIn('"Work Management Planner", d.name, "workflow_state", "Draft"', PLN)
		self.assertIn('"Work Management Assigner", d.name, "workflow_state", "Draft"', ASG)


class TestApprovedCheckIsFixed(unittest.TestCase):
	def test_every_repricing_leaves_an_approved_check_alone(self):
		self.assertEqual(RAT.count("lk.status IN ('Approved', 'Sent')"), 3)

	def test_a_correction_never_pays_a_zeroed_day(self):
		self.assertEqual(RAT.count("AND we.amount > 0 AND IFNULL(we.count_in_payroll,0) = 1"), 2)


class TestZeroedDayStaysZero(unittest.TestCase):
	def run_with(self, zeroed):
		row = Row(name="r1", employee="E1", work_date="2026-12-09", actual_quantity=8, amount=0, count_in_payroll=1)
		doc = Doc(rate=48.375, task="T", employees=[row])
		with mock.patch.object(duplicate_guard, "_zeroed_rows", return_value=zeroed), \
				mock.patch.object(duplicate_guard, "period_rate", return_value=0):
			duplicate_guard.recompute(doc)
		return row.amount, doc.total_payment

	def test_absent_day(self):
		self.assertEqual(self.run_with({"r1"}), (0, 0))

	def test_an_ordinary_empty_amount_is_still_filled_in(self):
		self.assertEqual(self.run_with(set()), (387.0, 387.0))


class TestMissingWorkRequests(unittest.TestCase):
	def test_every_write_is_posted_by_the_screen(self):
		writes = re.search(r"var writes=\{(.*?)\};", JS["actuals"], re.S).group(1)
		for a in missing_work.WRITES:
			self.assertIn(a + ":1", writes)

	def test_bad_rows_are_refused_not_raised(self):
		for bad in ("x'{", '{"a":1}', "[1,null]", "", None):
			self.assertIsNotNone(missing_work.parse_rows(bad))


class TestScreens(unittest.TestCase):
	def test_a_slow_answer_never_replaces_a_newer_one(self):
		self.assertIn("if(asked!==ST._asgSeq) return;", JS["actuals"])
		self.assertIn("if(asked!==PC.seq) return;", JS["payment"])
		self.assertIn("if(asked!==ST.plan) return;", JS["assigner"])

	def test_the_gm_stand_in_sees_the_approve_button(self):
		self.assertIn('c.status==="GM Review" && (me.gm||me.gm_si)', JS["payment"])

	def test_one_correction_preview_at_a_time(self):
		self.assertEqual(JS["planner"].count("dropImpact();"), 2)

	def test_switching_plan_ends_an_edit(self):
		i = JS["assigner"].index("function onPlan(){")
		self.assertIn("if(ST.editingAsg) clearEdit();", JS["assigner"][i:i + 250])

	def test_a_rejection_carries_its_reason(self):
		self.assertIn('act("act_reject", nm, bodyId, stage, approveAction, {reason:why})', JS["actuals"])
		self.assertIn('": " + rj_why', ACT)


class TestCrews(unittest.TestCase):
	def test_a_stale_edit_cannot_make_a_second_assignment(self):
		self.assertIn('"This assignment has moved on: it is now "', ASG)

	def test_a_released_worker_carries_on_with_their_row(self):
		self.assertIn("if aw in add_back:", ASG)


class TestOthers(unittest.TestCase):
	def test_late_work_counts_only_what_this_system_pays(self):
		i = PAY.index("-- only what a top-up could pay")
		self.assertIn("TW_ONLY", PAY[i:i + 120])

	def test_added_activity_on_an_approved_plan_can_be_used(self):
		i = MAS.index("elif sv_post:\n")
		self.assertIn('row.consultant_state = "OK"', MAS[i:i + 500])

	def test_a_bulk_cancel_goes_back_on_a_refusal(self):
		s = src("work_management", "doctype", "work_management_payment", "work_management_payment.py")
		self.assertLess(s.index('savepoint("wm_bulk_cancel")'), s.index('rollback(save_point="wm_bulk_cancel")'))


if __name__ == "__main__":
	unittest.main()
