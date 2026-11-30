"""The off-day bonus, as the client confirmed it (Nov 2026).

KES 400 per pay week -- the weeks whose Sunday falls in the pay month -- when
every REQUIRED day of that week is Present or Work From Home. Required means:
not the worker's weekly off, and not a public holiday on their own list.

- the weekly off (Sunday) is not required; working it changes nothing here;
- a public holiday is excused: missing it never costs the bonus, working it
  pays actuals x the holiday multiplier (2) and keeps the bonus;
- 19 Oct, before the 21 Oct month opens, is still required (the week is whole);
- approved leave and Half Day still lose the week (leave: confirm with client).

The month that exposed it: November 2026, 21 Oct -> 20 Nov, with Mashujaa Day
on Tue 20 Oct. Everybody lost the 19-25 Oct bonus because the holiday was
required and nobody marks attendance on a holiday: 3 bonuses, not 4.

    bench --site kentrout.local run-tests --app work_management \\
        --module work_management.tests.test_the_off_day_bonus_rule
"""

import datetime
import unittest
from unittest import mock

import frappe

from work_management.tests import pipeline
from work_management.tests.pipeline import call

MONTH = ("2026-10-21", "2026-11-20")
WEEKS = ["2026-10-19", "2026-10-26", "2026-11-02", "2026-11-09"]
HOLIDAY = "2026-10-20"
HOLIDAY_LIST = "WM Test Sunday Off 2026"


def required_days():
	"""Mon-Sat of the four bonus weeks, without the holiday: 23 days."""
	out = []
	d = datetime.date(2026, 10, 19)
	while d <= datetime.date(2026, 11, 14):
		if d.weekday() != 6 and str(d) != HOLIDAY:
			out.append(str(d))
		d += datetime.timedelta(days=1)
	return out


class BonusCase(pipeline.SiteTestCase, unittest.TestCase):
	"""Two task workers on a Sunday-off list with 20 Oct as a public holiday,
	confirmed actuals on Mon 19, Tue 20 (the holiday) and Wed 21 Oct."""

	def setUp(self):
		super().setUp()
		self.settings(att_block_absent=0, att_block_leave=0, att_block_noscan_actuals=0,
			att_block_off=0, block_self_approval=0, payment_mode="Payroll feed",
			pay_week_starts_on="Monday", pay_week_ends_on="Sunday", pay_day="Monday",
			pay_frequency="Monthly", pay_month_start_day=21,
			pay_weekly_off_on_full_attendance=1, weekly_off_bonus_amount=400,
			public_holiday_pay_multiplier=2)
		gate = mock.patch("work_management.api.payroll.payroll_preconditions", return_value=None)
		gate.start()
		self.addCleanup(gate.stop)

		self.holiday_list()
		p = self.p = pipeline.Pipeline(from_date="2026-10-19", days=3)
		# the list is the worker's own: the bonus asks hrms first, then the
		# Employee field; actuals pricing reads the Employee field
		for w in p.workers:
			frappe.db.set_value("Employee", w, "holiday_list", HOLIDAY_LIST, update_modified=False)
		self.company = frappe.db.get_value("Employee", p.workers[0], "company")
		p.master_plan()
		p.plan(quantity=6)   # 3 days x 2 workers x 1: submitted at target
		p.assignment()
		self.submitted = p.actuals(submit=True, qty=1)
		call(p.ep.act, action="act_approve", name=p.act, stage="actuals_farm_manager")
		out = call(p.ep.act, action="act_approve", name=p.act, stage="actuals_hr_head")
		self.assertEqual(out.get("workflow_state"), "CONFIRMED", (out, self.submitted))
		self.worker = p.workers[0]

	def holiday_list(self):
		if frappe.db.exists("Holiday List", HOLIDAY_LIST):
			return
		holidays = [{"holiday_date": HOLIDAY, "description": "Mashujaa Day", "weekly_off": 0}]
		d = datetime.date(2026, 10, 18)
		while d <= datetime.date(2026, 11, 22):
			if d.weekday() == 6:
				holidays.append({"holiday_date": str(d), "description": "Sunday", "weekly_off": 1})
			d += datetime.timedelta(days=1)
		frappe.get_doc({"doctype": "Holiday List", "holiday_list_name": HOLIDAY_LIST,
			"from_date": "2026-01-01", "to_date": "2026-12-31",
			"holidays": holidays}).insert(ignore_permissions=True)

	def mark(self, days, status="Present", worker=None, leave_type=None):
		for day in days:
			frappe.get_doc({"doctype": "Attendance", "employee": worker or self.worker,
				"attendance_date": day, "status": status, "leave_type": leave_type,
				"company": self.company, "docstatus": 1}).db_insert()

	def bonus_row(self):
		from work_management.api.payroll import wm_payroll

		out = call(wm_payroll, action="preview", period_from=MONTH[0])
		self.assertFalse(out.get("error"), out)
		self.assertEqual((out["period_from"], out["period_to"]), MONTH)
		rows = [r for r in out["rows"] + out["skipped"] if r["employee"] == self.worker]
		self.assertEqual(len(rows), 1, out)
		return rows[0]

	def weeks(self, row):
		return {w["week_from"]: w for w in row["bonus_weeks"]}


class TheFourWeeksOfNovember(BonusCase):
	def test_the_month_carries_four_bonus_weeks(self):
		self.mark(required_days())
		self.assertEqual(sorted(self.weeks(self.bonus_row())), WEEKS)

	def test_full_attendance_earns_four_bonuses(self):
		"""Nobody marks attendance on 20 Oct, and the holiday costs nothing."""
		self.mark(required_days())
		row = self.bonus_row()
		self.assertEqual(row["bonus"], 1600, row["bonus_weeks"])
		for week, verdict in self.weeks(row).items():
			with self.subTest(week=week):
				self.assertEqual(verdict["amount"], 400, verdict["note"])
				self.assertIsNone(verdict["note"])

	def test_the_holiday_week_requires_five_days_not_six(self):
		self.mark(required_days())
		first = self.weeks(self.bonus_row())["2026-10-19"]
		self.assertEqual(first["working_days"], 5)
		self.assertEqual(first["attended"], 5)

	def test_the_total_basic_is_actuals_plus_1600(self):
		self.mark(required_days())
		row = self.bonus_row()
		self.assertAlmostEqual(row["total"], row["actuals"] + 1600, places=2)


class OneDayMissed(BonusCase):
	def test_absent_one_ordinary_weekday_loses_only_that_week(self):
		self.mark([d for d in required_days() if d != "2026-11-04"])
		row = self.bonus_row()
		weeks = self.weeks(row)
		self.assertEqual(weeks["2026-11-02"]["amount"], 0)
		self.assertIn("2026-11-04", weeks["2026-11-02"]["note"])
		for week in ("2026-10-19", "2026-10-26", "2026-11-09"):
			self.assertEqual(weeks[week]["amount"], 400, week)
		self.assertEqual(row["bonus"], 1200)

	def test_a_day_marked_absent_says_so(self):
		self.mark([d for d in required_days() if d != "2026-11-04"])
		self.mark(["2026-11-04"], status="Absent")
		note = self.weeks(self.bonus_row())["2026-11-02"]["note"]
		self.assertIn("2026-11-04 (Absent)", note)

	def test_19_october_is_required_though_it_precedes_the_month(self):
		self.mark([d for d in required_days() if d != "2026-10-19"])
		row = self.bonus_row()
		self.assertEqual(self.weeks(row)["2026-10-19"]["amount"], 0)
		self.assertEqual(row["bonus"], 1200)

	def test_approved_leave_still_loses_the_week(self):
		"""Kept as it was. CONFIRM WITH THE CLIENT before relying on it."""
		self.mark([d for d in required_days() if d != "2026-11-11"])
		self.mark(["2026-11-11"], status="On Leave")
		row = self.bonus_row()
		self.assertEqual(self.weeks(row)["2026-11-09"]["amount"], 0)
		self.assertIn("On Leave", self.weeks(row)["2026-11-09"]["note"])
		self.assertEqual(row["bonus"], 1200)

	def test_a_half_day_still_loses_the_week(self):
		self.mark([d for d in required_days() if d != "2026-10-28"])
		self.mark(["2026-10-28"], status="Half Day")
		row = self.bonus_row()
		self.assertEqual(self.weeks(row)["2026-10-26"]["amount"], 0)
		self.assertEqual(row["bonus"], 1200)


class TheHolidayAndTheSunday(BonusCase):
	def test_working_the_holiday_pays_double_and_keeps_the_bonus(self):
		self.mark(required_days() + [HOLIDAY])
		pay = {str(r.work_date): r for r in frappe.get_all("Work Actuals Employee",
			filters={"parent": self.p.act, "employee": self.worker},
			fields=["work_date", "amount", "actual_quantity", "holiday_multiplier"])}
		self.assertEqual(pay[HOLIDAY].actual_quantity, pay["2026-10-19"].actual_quantity)
		self.assertEqual(pay[HOLIDAY].holiday_multiplier, 2)
		# priced as round(qty x rate x 2): within a cent of twice the rounded day
		self.assertAlmostEqual(pay[HOLIDAY].amount, 2 * pay["2026-10-19"].amount, delta=0.011)
		self.assertGreater(pay["2026-10-19"].amount, 0)
		row = self.bonus_row()
		self.assertEqual(self.weeks(row)["2026-10-19"]["amount"], 400)
		self.assertEqual(row["bonus"], 1600)

	def test_missing_the_holiday_never_costs_the_bonus_even_marked_absent(self):
		self.mark(required_days())
		self.mark([HOLIDAY], status="Absent")
		self.assertEqual(self.bonus_row()["bonus"], 1600)

	def test_the_sunday_is_neither_required_nor_counted(self):
		self.mark(required_days() + ["2026-10-25"])
		row = self.bonus_row()
		self.assertEqual(row["bonus"], 1600)
		self.assertEqual(self.weeks(row)["2026-10-19"]["attended"], 5)

	def test_the_off_day_column_lists_the_four_sundays_and_the_holiday_apart(self):
		self.mark(required_days())
		row = self.bonus_row()
		self.assertEqual(row["off_day"], "2026-10-25, 2026-11-01, 2026-11-08, 2026-11-15")
		self.assertEqual(row["public_holidays"], HOLIDAY)
