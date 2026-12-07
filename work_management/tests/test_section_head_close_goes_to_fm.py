"""The farm manager decides early closes (2026-12-02, widened 2026-12-07).

A farm manager closes a plan on their own farm at once, rating the work -- no
request, no GM step. Anyone else who may ask (a section head, a farm manager of
another farm) sends the request to the plan's farm manager, who rates it and
approves, and that closes the plan. The GM and System Manager are the backup on
every farm; old requests still waiting for the GM can be answered by the farm
manager too.

    PYTHONPATH=. ~/frappe-v16-bench/env/bin/python -m unittest \\
        work_management.tests.test_section_head_close_goes_to_fm -v
"""

import os
import re
import unittest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read(*parts):
	with open(os.path.join(HERE, *parts)) as handle:
		return handle.read()


API = read("api", "actuals.py")
PLANNER_API = read("api", "planner.py")
ASSIGNER_API = read("api", "assigner.py")
JS = read("public", "js", "work-actuals.js")
PLANNER_JS = read("public", "js", "work-planner.js")
ASSIGNER_JS = read("public", "js", "work-assigner.js")


def action_block(action, api=API):
	at = api.index('elif action == "%s":' % action)
	nxt = re.search(r"^\s*elif action ==", api[at + 30:], re.M)
	return api[at:at + 30 + (nxt.start() if nxt else len(api))]


class TestWhoClosesAtOnce(unittest.TestCase):
	def setUp(self):
		self.block = action_block("act_close_roles")

	def test_the_farm_manager_of_the_plans_farm_or_the_gm(self):
		self.assertIn('out["can_close_now"] = 1 if (is_gm or wmg_close_fm_ok(plan_farm)) else 0', self.block)

	def test_whoever_can_close_is_not_offered_a_request(self):
		self.assertIn('out["can_request"] = 1 if (is_requester and not out["can_close_now"]) else 0', self.block)

	def test_an_old_gm_request_can_be_answered_by_the_farm_manager(self):
		self.assertIn('out["close_state"] in (CLOSE_FM_STATE, "Close Requested")', self.block)

	def test_the_gm_passes_the_farm_rule_on_every_farm(self):
		at = API.index("def wmg_close_fm_ok(farm):")
		self.assertRegex(API[at:at + 300], r"if WMG_GM:\s*\n\s*return 1")


class TestTheRequest(unittest.TestCase):
	def setUp(self):
		self.block = action_block("act_close_request")

	def test_every_request_goes_to_the_farm_manager(self):
		self.assertIn("new_cstate = CLOSE_FM_STATE\n", self.block)
		self.assertNotIn('new_cstate = CLOSE_FM_STATE if to_fm else "Close Requested"', self.block)
		self.assertIn('out["sent_to"] = "Farm Manager"', self.block)

	def test_the_requester_is_not_asked_for_a_rating(self):
		self.assertIn("to_fm = 1", self.block)
		self.assertIn("if not err and not to_fm and cl_rating not in", self.block)

	def test_a_second_request_is_refused_while_one_waits(self):
		self.assertIn("elif cstate == CLOSE_FM_STATE:", self.block)


class TestTheClose(unittest.TestCase):
	def setUp(self):
		self.block = action_block("act_close_confirm")

	def test_the_farm_manager_closes_their_farms_plan_with_or_without_a_request(self):
		self.assertIn('fm_close = wmg_close_fm_ok(frappe.db.get_value("Work Management Planner", plan, "farm"))', self.block)
		self.assertIn("elif not (is_gm or fm_close):", self.block)
		self.assertNotIn("cstate == CLOSE_FM_STATE and", self.block)

	def test_the_rating_is_required(self):
		self.assertIn('gm_rating not in ("1 - Good", "2 - Fair", "3 - Rework")', self.block)

	def test_the_farm_manager_is_recorded_as_rater_and_closer(self):
		self.assertIn('"custom_close_rated_by": frappe.session.user', self.block)
		self.assertIn('"custom_closed_by", frappe.session.user', self.block)


class TestTheQueue(unittest.TestCase):
	def test_a_farm_manager_sees_their_farms_waiting_requests_old_and_new(self):
		block = action_block("act_close_pending")
		self.assertIn('filters={"custom_close_state": ["in", ["Close Requested", CLOSE_FM_STATE]], "farm": ["in", wmg_fm]}', block)

	def test_the_farm_manager_gets_the_close_requests_tab(self):
		self.assertIn('if(r.is_gm || r.is_farm_manager) q.push({key:"close",label:"Close Requests"});', JS)

	def test_farm_rule(self):
		self.assertIn("def wmg_close_fm_ok(farm):", API)
		self.assertIn('CLOSE_FM_STATE = "Pending Farm Manager"', API)


class TestTheScreens(unittest.TestCase):
	def test_the_actuals_screen_offers_close_now_without_a_gm_request(self):
		self.assertNotIn("send a close request to the GM queue", JS)
		self.assertIn('openCloseModal(false, "", false, true)', JS)

	def test_planner_and_assigner_ask_the_server_who_may_close(self):
		for js in (PLANNER_JS, ASSIGNER_JS):
			self.assertIn('closeCall("act_close_roles"', js)
			self.assertIn("!!d.can_close_now", js)
			self.assertNotIn("This sends a close request to the GM", js)

	def test_roles_tell_the_screens_which_farms_are_theirs(self):
		self.assertIn('out["fm_farms"] = fm_farms', action_block("roles", PLANNER_API))
		self.assertIn('out["fm_farms"] = wmg_fm', ASSIGNER_API)


if __name__ == "__main__":
	unittest.main()
