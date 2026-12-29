"""Attendance sheet: "present, no work" leaves out days with an approved reason.

Endebess, 28 Dec 2026: the sheet said 271 while Actuals > Missing work said 3; 256
of them had an approved "no work" reason the sheet never looked at. The two are now
separate figures, and a reason still waiting for approval stays in the first.
"""

import inspect
import textwrap
import unittest
from pathlib import Path

from work_management.api import dashboard

SRC = inspect.getsource(dashboard.wm_dashboard)
JS = (Path(__file__).resolve().parents[1] / "public" / "js" / "work-management-dashboard.js").read_text()


def idle_key():
	lines = SRC.splitlines(True)
	first = next(i for i, l in enumerate(lines) if "# IDLE DAY (2026-12-28)" in l)
	last = next(i for i, l in enumerate(lines) if "# -- end idle day --" in l)
	ns = {}
	exec(compile(textwrap.dedent("".join(lines[first:last])), "<idle-day>", "exec"), ns)
	return ns["am_idle_key"]


class IdleDay(unittest.TestCase):
	def test_no_reason_needs_action(self):
		self.assertEqual(idle_key()({}), "present_no_work")

	def test_approved_reason_is_its_own_figure(self):
		self.assertEqual(idle_key()({"why": "Rain / weather", "why_state": "Approved"}), "no_work_reason")

	def test_waiting_or_sent_back_still_needs_action(self):
		for state in ("Pending Farm Manager", "Pending HR", "Pending GM", "Sent back"):
			self.assertEqual(idle_key()({"why": "Other", "why_state": state}), "present_no_work", state)


class Wiring(unittest.TestCase):
	def test_the_sheet_reads_the_reasons(self):
		self.assertIn("FROM `tabWork Missing Day Excuse`", SRC)
		self.assertIn('"no_work_reason": 0', SRC)

	def test_the_screen_shows_both(self):
		for bit in ("r.tot.no_work_reason", 'data-show="why"', 'PP.show==="why"', "No work, reason approved"):
			self.assertIn(bit, JS)


if __name__ == "__main__":
	unittest.main()
