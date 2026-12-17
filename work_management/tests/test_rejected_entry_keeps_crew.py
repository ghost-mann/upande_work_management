"""A rejected entry is sent back to be fixed, so it still holds its crew and its plan.

2026-12-16: HR rejected WMAC-1902201 (Lokitela, 7-11 Dec) while its plan was closed.
The hourly release sweep read the worker's "last day of work" ignoring Rejected
entries, found none, and moved both workers' release date to 6 Dec -- the day before
the plan started. Every day in the entry was then outside their time on the crew, so
nobody could save it, and the Actuals picker hid the closed plan as well, so nobody
could even open it. A Rejected entry (docstatus 0) is resumable work; only a
cancelled one (docstatus 2) is gone.
"""

import re
import unittest
from pathlib import Path

APP = Path(__file__).resolve().parents[1]
API = APP / "api"


def last_day_subqueries(src):
	"""Every 'last day with work' subquery: MAX(work_date) over the actuals rows."""
	out = []
	for m in re.finditer(r"MAX\((?:w|we)\.work_date\) FROM", src):
		out.append(src[m.start():m.start() + 600])
	return out


class TestLastDayCountsRejectedEntries(unittest.TestCase):
	def check(self, path, expected):
		src = path.read_text()
		subs = last_day_subqueries(src)
		self.assertEqual(len(subs), expected, path.name)
		for s in subs:
			body = s[:s.index(")) lw")] if ")) lw" in s else s[:s.index('"""')]
			self.assertNotIn("!= 'Rejected'", body, path.name)
			self.assertIn("docstatus < 2", body, path.name)  # cancelled entries still don't count

	def test_actuals_api(self):
		# wmg_left_err, wmg_fix_left_dates, wmg_plan_done, act_close_confirm
		self.check(API / "actuals.py", 4)

	def test_hourly_sweep(self):
		self.check(APP / "release_dates.py", 1)


class TestPickerKeepsClosedPlansWithUnfinishedEntries(unittest.TestCase):
	def setUp(self):
		src = (API / "actuals.py").read_text()
		i = src.index('action == "act_assigned"')
		self.body = src[i:src.index("elif action ==", i + 10)]

	def test_unfinished_entries_are_read(self):
		self.assertRegex(self.body, r"workflow_state IN \('Draft', ?'Rejected'\)[\s\S]{0,200}missing_work_fix")

	def test_closed_plan_kept_when_an_entry_is_unfinished(self):
		i = self.body.index('in ("Closed", "Completed")')
		line = self.body[self.body.rindex("\n", 0, i):self.body.index("\n", i)]
		self.assertIn("not unfinished.get(a.name)", line)


if __name__ == "__main__":
	unittest.main()
