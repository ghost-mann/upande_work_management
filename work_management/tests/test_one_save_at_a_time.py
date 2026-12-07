"""Two saves of the same actuals arriving together make one draft (2026-12-02).

A double click on Save Draft made WMAC-1781403 and WMAC-1781404 (Endebess
security, 30 Nov), identical, and each then blocked the other as "one worker,
one day, one task". The screen now sends one save at a time, and the server
serialises saves per assignment. Checked live on a site with two threads
saving at once: both answers name the same single draft.

    PYTHONPATH=. ~/frappe-v16-bench/env/bin/python -m unittest \\
        work_management.tests.test_one_save_at_a_time -v
"""

import os
import unittest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read(*parts):
	with open(os.path.join(HERE, *parts)) as handle:
		return handle.read()


API = read("api", "actuals.py")
JS = read("public", "js", "work-actuals.js")


class TestTheServerSerialisesSaves(unittest.TestCase):
	def test_the_assignment_is_locked_before_looking_for_its_draft(self):
		lock = API.index('frappe.db.get_value("Work Management Assigner", assignment, "name", for_update=True)')
		look = API.index('existing = frappe.db.get_all("Work Management Actuals",', lock - 2000)
		self.assertLess(lock, look)

	def test_the_snapshot_is_ended_before_the_lock(self):
		lock = API.index('frappe.db.get_value("Work Management Assigner", assignment, "name", for_update=True)')
		self.assertIn("frappe.db.commit()", API[lock - 200:lock])


class TestTheScreenSendsOneSaveAtATime(unittest.TestCase):
	def test_every_save_goes_through_the_guard(self):
		self.assertNotIn("call(args).then(handleResp)", JS)
		self.assertIn("if(ST._saving) return;", JS)

	def test_the_buttons_stay_off_while_saving(self):
		self.assertIn('el("b-acdraft").disabled=!draftReady || !!ST._saving;', JS)


if __name__ == "__main__":
	unittest.main()
