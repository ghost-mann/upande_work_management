"""The off-day bonus only requires days the worker was employed (Dec 2026).

Required days used to include days before `date_of_joining`, shown as "none" in
the reason, so ~13 November 2026 joiners (HR-TSK-KFL-0074, 0075, ...) lost their
first bonus. Now a week's required days run from date_of_joining to
relieving_date, both inclusive, still without the weekly off and public
holidays:

- a week with no required days left pays no bonus, and says why;
- a week whose remaining required days were all attended pays it.

The bonus stays a flat amount from Settings for every worker (client, Nov 2026).

    bench --site kentrout.local run-tests --app work_management \\
        --module work_management.tests.test_the_bonus_follows_employment_dates
"""

import unittest

import frappe

from work_management import pay_week
from work_management.tests.test_the_off_day_bonus_rule import BonusCase, required_days

# Mon 9 -> Sun 15 Nov 2026, Sunday the rest day
WEEK = [str(d) for d in pay_week.days_in("2026-11-09", "2026-11-15")]
SUNDAY = ["2026-11-15"]


class RequiredDaysIsPure(unittest.TestCase):
	def test_without_dates_every_non_rest_non_holiday_day(self):
		self.assertEqual(pay_week.required_days(WEEK, SUNDAY, []), WEEK[:6])

	def test_a_wednesday_joiner_owes_wednesday_to_saturday(self):
		self.assertEqual(pay_week.required_days(WEEK, SUNDAY, [], joined="2026-11-11"),
			["2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14"])

	def test_the_joining_day_and_the_relieving_day_are_both_required(self):
		self.assertEqual(pay_week.required_days(WEEK, SUNDAY, [], joined="2026-11-10", relieved="2026-11-12"),
			["2026-11-10", "2026-11-11", "2026-11-12"])

	def test_a_wednesday_leaver_owes_monday_to_wednesday(self):
		week = [str(d) for d in pay_week.days_in("2026-11-02", "2026-11-08")]
		self.assertEqual(pay_week.required_days(week, ["2026-11-08"], [], relieved="2026-11-04"),
			["2026-11-02", "2026-11-03", "2026-11-04"])

	def test_a_week_entirely_before_joining_requires_nothing(self):
		self.assertEqual(pay_week.required_days(WEEK, SUNDAY, [], joined="2026-11-16"), [])

	def test_a_week_entirely_after_relieving_requires_nothing(self):
		self.assertEqual(pay_week.required_days(WEEK, SUNDAY, [], relieved="2026-11-08"), [])

	def test_public_holidays_stay_excused_inside_employment(self):
		self.assertEqual(pay_week.required_days(WEEK, SUNDAY, ["2026-11-12"], joined="2026-11-11"),
			["2026-11-11", "2026-11-13", "2026-11-14"])

	def test_dates_and_datetimes_are_accepted(self):
		self.assertEqual(pay_week.required_days(pay_week.days_in("2026-11-09", "2026-11-15"), SUNDAY, [],
			joined=pay_week.as_date("2026-11-14")), ["2026-11-14"])


class ANewJoiner(BonusCase):
	"""Joins Wed 11 Nov 2026 and attends 11-14 Nov."""

	def setUp(self):
		super().setUp()
		frappe.db.set_value("Employee", self.worker, "date_of_joining", "2026-11-11", update_modified=False)
		self.mark(["2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14"])

	def test_gets_the_9_to_15_november_bonus(self):
		week = self.weeks(self.bonus_row())["2026-11-09"]
		self.assertEqual(week["amount"], 400, week["note"])
		self.assertEqual(week["working_days"], 4)
		self.assertEqual(week["attended"], 4)

	def test_the_weeks_before_joining_pay_nothing_and_say_why(self):
		weeks = self.weeks(self.bonus_row())
		for start in ("2026-10-19", "2026-10-26", "2026-11-02"):
			with self.subTest(week=start):
				self.assertEqual(weeks[start]["amount"], 0)
				self.assertEqual(weeks[start]["working_days"], 0)
				self.assertIn("not employed", weeks[start]["note"])
				self.assertIn("joined 2026-11-11", weeks[start]["note"])
				self.assertNotIn("none", weeks[start]["note"])

	def test_one_bonus_in_the_month(self):
		row = self.bonus_row()
		self.assertEqual(row["bonus"], 400, row["bonus_weeks"])
		self.assertAlmostEqual(row["total"], row["actuals"] + 400, places=2)

	def test_missing_a_day_after_joining_still_loses_the_week(self):
		frappe.db.delete("Attendance", {"employee": self.worker, "attendance_date": "2026-11-13"})
		week = self.weeks(self.bonus_row())["2026-11-09"]
		self.assertEqual(week["amount"], 0)
		self.assertIn("2026-11-13", week["note"])


class ALeaver(BonusCase):
	"""Relieved Wed 4 Nov 2026, attended everything up to and including it."""

	def setUp(self):
		super().setUp()
		frappe.db.set_value("Employee", self.worker, "relieving_date", "2026-11-04", update_modified=False)
		self.mark([d for d in required_days() if d <= "2026-11-04"])

	def test_gets_the_2_to_8_november_bonus(self):
		week = self.weeks(self.bonus_row())["2026-11-02"]
		self.assertEqual(week["amount"], 400, week["note"])
		self.assertEqual(week["working_days"], 3)

	def test_the_week_after_relieving_pays_nothing(self):
		week = self.weeks(self.bonus_row())["2026-11-09"]
		self.assertEqual(week["amount"], 0)
		self.assertIn("relieved 2026-11-04", week["note"])

	def test_three_bonuses_in_the_month(self):
		self.assertEqual(self.bonus_row()["bonus"], 1200)


class NoDatesNoChange(BonusCase):
	def test_a_worker_with_an_old_joining_date_is_judged_on_the_whole_week(self):
		frappe.db.set_value("Employee", self.worker, {"date_of_joining": "2020-01-01", "relieving_date": None},
			update_modified=False)
		self.mark(required_days())
		self.assertEqual(self.bonus_row()["bonus"], 1600)
