"""Attendance sheet: no "?" for days nobody could have recorded (2026-12-02).

Haggai Wekesa Wanjala and Filex Wafula Barasa (Endebess) joined on 27 Nov 2026
and showed "no record" for 21-26 Nov, and again on Sunday 29 Nov because their
employee records had no holiday list. Now:
  * a day before joining / after leaving, with no work on it, is blank;
  * an employee with no holiday list of their own takes the company's default
    (as HRMS does), so their off days read O.
Work recorded on a day before joining still reads "?" so the sheet flags it.

    PYTHONPATH=. ~/frappe-v16-bench/env/bin/python -m unittest \
        work_management.tests.test_month_sheet_joining_and_holidays -v
"""

import inspect
import textwrap
import unittest
from pathlib import Path

from work_management.api import dashboard

SRC = inspect.getsource(dashboard.wm_dashboard)
JS = (Path(__file__).resolve().parents[1] / "public" / "js" / "work-management-dashboard.js").read_text()


def day_code():
	lines = SRC.splitlines(True)
	first = next(i for i, l in enumerate(lines) if "# DAY CODE (2026-12-02)" in l)
	last = next(i for i, l in enumerate(lines) if "# -- end day code --" in l)
	ns = {}
	exec(compile(textwrap.dedent("".join(lines[first:last])), "<day-code>", "exec"), ns)
	return ns["am_day_code"]


TODAY = "2026-12-02"
OFF = {"Local Holidays 2026|2026-11-29": 1}


class DayCode(unittest.TestCase):
	def setUp(self):
		self.code = day_code()

	def test_before_joining_is_blank(self):
		self.assertEqual(self.code({}, None, "2026-11-27", "", "2026-11-21", TODAY, OFF), "")

	def test_from_joining_unknown_is_still_a_question(self):
		self.assertEqual(self.code({}, None, "2026-11-27", "", "2026-11-27", TODAY, OFF), "?")

	def test_after_leaving_is_blank(self):
		self.assertEqual(self.code({}, None, "2026-01-01", "2026-11-25", "2026-11-26", TODAY, OFF), "")

	def test_work_before_joining_stays_flagged(self):
		self.assertEqual(self.code({"work": 387.0}, None, "2026-11-27", "", "2026-11-21", TODAY, OFF), "?")

	def test_scan_wins_over_joining_date(self):
		self.assertEqual(self.code({"in": "06:50"}, None, "2026-11-27", "", "2026-11-26", TODAY, OFF), "P")

	def test_holiday_list_gives_off_day(self):
		self.assertEqual(self.code({}, "Local Holidays 2026", "2026-11-27", "", "2026-11-29", TODAY, OFF), "O")

	def test_future_is_blank(self):
		self.assertEqual(self.code({}, None, "", "", "2026-12-05", TODAY, OFF), "")


class OnACrew(unittest.TestCase):
	"""James Wanjala Walubengo (400491), 2 Dec 2026: on the BBC Control Spots crew,
	no scan -- the sheet said ?, an assigned worker who does not come is absent."""
	def setUp(self):
		self.code = day_code()

	def test_on_crew_no_presence_is_absent(self):
		self.assertEqual(self.code({}, "Sunday Week Off 2026", "2025-09-21", "", "2026-12-01", TODAY, OFF, "BBC CONTROL SPOTS"), "A")

	def test_today_on_crew_is_absent(self):
		self.assertEqual(self.code({}, None, "", "", TODAY, TODAY, OFF, "BBC CONTROL SPOTS"), "A")

	def test_scan_still_wins(self):
		self.assertEqual(self.code({"in": "06:58"}, None, "", "", TODAY, TODAY, OFF, "BBC"), "P")

	def test_leave_still_wins(self):
		self.assertEqual(self.code({"leave": "Annual"}, None, "", "", TODAY, TODAY, OFF, "BBC"), "L")

	def test_off_day_beats_crew(self):
		self.assertEqual(self.code({}, "Local Holidays 2026", "", "", "2026-11-29", TODAY, OFF, "BBC"), "O")

	def test_future_crew_day_is_blank(self):
		self.assertEqual(self.code({}, None, "", "", "2026-12-05", TODAY, OFF, "BBC"), "")

	def test_no_crew_still_a_question(self):
		self.assertEqual(self.code({}, None, "", "", "2026-12-01", TODAY, OFF, ""), "?")

	def test_sheet_reads_crews_and_marks_the_cell(self):
		self.assertIn("am_crew.setdefault(r.employee", SRC)
		self.assertIn('c["crew_absent"] = am_on', SRC)
		self.assertIn("c.crew_absent?", JS)


class PeopleCards(unittest.TestCase):
	def test_assigned_and_present_cards(self):
		self.assertIn("var onHere=on.filter(ppHere);", JS)
		self.assertIn("'</b><span>assigned '+esc(shortDate(d.date))+'</span>", JS)
		self.assertIn("fmt(onHere.length)+'</b><span>present'", JS)


class Wiring(unittest.TestCase):
	def test_both_employee_queries_read_joining_leaving_and_company(self):
		self.assertEqual(SRC.count("e.date_of_joining doj, e.relieving_date rel"), 2)
		self.assertEqual(SRC.count("e.holiday_list hl, e.company co"), 2)

	def test_company_holiday_list_fallback(self):
		self.assertIn('frappe.db.get_value("Company", e.co, "default_holiday_list")', SRC)
		self.assertIn("e.hl = e.hl or am_co_hl.get(e.co) or None", SRC)

	def test_sheet_uses_the_helper(self):
		self.assertIn("code = am_day_code(c, e.hl,", SRC)

	def test_tooltip_explains_blank_days(self):
		self.assertIn('c.not_employed?"not employed (before joining / after leaving)"', JS)


if __name__ == "__main__":
	unittest.main()
