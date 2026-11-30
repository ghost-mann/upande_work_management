"""Feeding payroll is a capability, and the Payroll tab shows what the feed writes.

Until this, nothing checked WHO pressed "Feed month to payroll": the panel asked
the pay mode, the configuration and whether the period had closed, and the
server action asked the same -- so anybody who could log in could write
Employee.custom_basic_pay for every task worker, by the button or by a POST.

What has to hold:

- Settings > Capabilities > "Feed payroll" decides it, System Manager by default;
- without it the preview still loads, can_feed is 0 and the reason names the
  capability and who holds it -- the button is disabled with that reason;
- without it the write refuses, through the action AND through feed_write()
  called directly with a plan that claims can_feed;
- granting it to a role is a Settings row, no code;
- "Total basic" (actuals + bonus) is the figure the feed writes, row by row,
  and the header's period total is the sum of the rows it would write;
- the Payroll tab's columns: Days worked, no Attended, Total basic, an export.

    bench --site kentrout.local run-tests --app work_management \\
        --module work_management.tests.test_feeding_payroll_is_a_capability
"""

import os
import unittest
from unittest import mock

import frappe

from work_management import capabilities
from work_management.api import payroll
from work_management.tests.test_the_monthly_payroll_feed import FeedCase

JS = os.path.join(os.path.dirname(os.path.dirname(__file__)), "public", "js", "work-payment.js")
CLERK = "wm-feed-clerk@example.com"
CLERK_ROLE = "HR User"


class TheCatalogue(unittest.TestCase):
	def test_feed_payroll_is_a_capability_defaulting_to_system_manager(self):
		cap = capabilities.by_key("feed_payroll")
		self.assertIsNotNone(cap)
		self.assertEqual(cap.label, "Feed payroll")
		self.assertEqual(cap.roles, ["System Manager"])

	def test_the_settings_grid_can_name_it(self):
		import json

		path = os.path.join(os.path.dirname(os.path.dirname(__file__)), "work_management", "doctype",
			"work_management_capability", "work_management_capability.json")
		with open(path) as f:
			field = [x for x in json.load(f)["fields"] if x["fieldname"] == "capability"][0]
		self.assertEqual(field["options"].split("\n"), capabilities.labels())


class GateCase(FeedCase):
	def setUp(self):
		super().setUp()
		if not frappe.db.exists("User", CLERK):
			# raw inserts, no hooks: a User insert makes a Contact and queues a
			# global-search sync, neither of which this is about. Rolled back.
			frappe.get_doc({"doctype": "User", "name": CLERK, "email": CLERK, "first_name": "Feed",
				"enabled": 1, "user_type": "System User"}).db_insert()
			frappe.get_doc({"doctype": "Has Role", "parent": CLERK, "parenttype": "User",
				"parentfield": "roles", "role": CLERK_ROLE}).db_insert()
			frappe.clear_cache(user=CLERK)
		self.assertNotIn("System Manager", frappe.get_roles(CLERK))
		self.clear_grant()

	def clear_grant(self):
		frappe.db.sql("""DELETE FROM `tabWork Management Capability`
			WHERE parent='Work Management Settings' AND capability='Feed payroll'""")
		frappe.clear_cache(doctype="Work Management Settings")

	def grant(self, role):
		frappe.get_doc({"doctype": "Work Management Capability", "parent": "Work Management Settings",
			"parenttype": "Work Management Settings", "parentfield": "capabilities",
			"capability": "Feed payroll", "role": role, "idx": 99}).db_insert()
		frappe.clear_cache(doctype="Work Management Settings")

	def as_clerk(self, action, date="2026-09-05"):
		from work_management.tests.pipeline import call

		return call(payroll.wm_payroll, user=CLERK, action=action, period_from=date)


class WithoutTheCapability(GateCase):
	def test_the_preview_loads_and_says_why_it_cannot_feed(self):
		out = self.as_clerk("preview")
		self.assertFalse(out.get("error"), out)
		self.assertEqual(len(out["rows"]), 2, "the preview is not withheld, only the write")
		self.assertEqual(out["may_feed"], 0)
		self.assertEqual(out["can_feed"], 0)
		self.assertIn("Feed payroll", out["cannot_feed"])
		self.assertIn("System Manager", out["cannot_feed"], "it says who holds it")

	def test_the_action_refuses_and_writes_nothing(self):
		out = self.as_clerk("feed_week_to_payroll")
		self.assertIn("Feed payroll", out.get("error") or "")
		self.assertFalse(out.get("written"))
		for w in self.p.workers:
			self.assertFalse(frappe.db.get_value("Employee", w, "custom_basic_pay_week") == "2026-08-21 → 2026-09-20")
		self.assertEqual(frappe.db.count("Work Management Payment",
			{"employee": ["in", self.p.workers], "period_from": self.MONTH[0]}), 0)

	def test_feed_write_refuses_a_plan_that_claims_it_can(self):
		plan = self.preview("2026-09-05")          # Administrator's: can_feed 1
		self.assertEqual(plan["can_feed"], 1)
		frappe.set_user(CLERK)
		try:
			with self.assertRaises(frappe.PermissionError):
				payroll.feed_write(plan)
		finally:
			frappe.set_user("Administrator")
		self.assertEqual(frappe.db.count("Work Management Payment",
			{"employee": ["in", self.p.workers], "period_from": self.MONTH[0]}), 0)

	def test_a_system_manager_still_feeds_with_no_row_at_all(self):
		out = self.feed("2026-09-05")
		self.assertFalse(out.get("error"), out)
		self.assertEqual(out["written"], 2, out.get("failed"))

	def test_the_capability_is_checked_after_the_payment_mode(self):
		"""In accounts mode the reason is the mode, for everybody: who may feed is
		moot where nothing is fed."""
		self.settings(payment_mode="Accounts release")
		out = self.as_clerk("preview")
		self.assertIn("payment mode", out["cannot_feed"])


class WithTheCapability(GateCase):
	def test_granting_a_role_is_a_settings_row(self):
		self.grant(CLERK_ROLE)
		out = self.as_clerk("preview")
		self.assertEqual(out["may_feed"], 1)
		self.assertEqual(out["can_feed"], 1, out.get("cannot_feed"))
		out = self.as_clerk("feed_week_to_payroll")
		self.assertFalse(out.get("error"), out)
		self.assertEqual(out["written"], 2)

	def test_an_open_month_stays_closed_to_a_holder_too(self):
		self.grant(CLERK_ROLE)
		out = self.as_clerk("preview", frappe.utils.today())
		self.assertEqual(out["can_feed"], 0)
		self.assertIn("has not closed yet", out["cannot_feed"])
		self.assertIn("has not closed yet", self.as_clerk("feed_week_to_payroll", frappe.utils.today()).get("error") or "")


class TotalBasicIsWhatTheFeedWrites(FeedCase):
	"""With a bonus in play, so 'actuals + bonus' is not trivially 'actuals'."""

	def setUp(self):
		super().setUp()
		self.settings(pay_weekly_off_on_full_attendance=1, weekly_off_bonus_amount=400)
		weeks = [{"week_from": "2026-08-31", "week_to": "2026-09-06", "working_days": 6, "attended": 6,
				  "amount": 400, "note": None, "rest": ["2026-09-06"], "assumed": 0, "public": []},
				 {"week_from": "2026-09-07", "week_to": "2026-09-13", "working_days": 6, "attended": 5,
				  "amount": 0, "note": "no attendance on 2026-09-09", "rest": ["2026-09-13"],
				  "assumed": 0, "public": []}]
		bonus = mock.patch("work_management.api.payroll.month_bonus", return_value=weeks)
		bonus.start()
		self.addCleanup(bonus.stop)

	def test_each_row_is_actuals_plus_bonus(self):
		out = self.preview("2026-09-05")
		for w in self.p.workers:
			row = self.row(out, w)
			self.assertEqual(row["bonus"], 400)
			self.assertAlmostEqual(row["total"], row["actuals"] + 400, places=2)
			self.assertEqual(row["total"], payroll.total_basic(row["actuals"], row["bonus"]))

	def test_the_period_total_is_the_sum_of_the_rows_it_writes(self):
		out = self.preview("2026-09-05")
		self.assertAlmostEqual(out["total_basic"], sum(r["total"] for r in out["rows"]), places=2)
		self.assertEqual(out["total_basic"], out["total"])

	def test_the_feed_writes_exactly_the_row_total(self):
		shown = {r["employee"]: r["total"] for r in self.preview("2026-09-05")["rows"]}
		out = self.feed("2026-09-05")
		self.assertFalse(out.get("error"), out)
		for w in self.p.workers:
			with self.subTest(worker=w):
				self.assertAlmostEqual(self.basic_pay(w)[0], shown[w], places=2)


class ThePayrollTabColumns(unittest.TestCase):
	def setUp(self):
		with open(JS) as f:
			src = f.read()
		start = src.index("function renderFeed(")
		self.panel = src[start:src.index("function wireFeed(", start)]
		self.src = src

	def test_days_is_days_worked(self):
		self.assertIn(">Days worked</th>", self.panel)
		self.assertNotIn('<th class="n">Days</th>', self.panel)

	def test_attended_is_gone(self):
		self.assertNotIn("Attended", self.panel)
		self.assertNotIn("r.attended", self.panel)

	def test_total_basic_is_the_main_figure_with_a_period_total(self):
		self.assertIn(">Total basic</th>", self.panel)
		self.assertIn("d.total_basic", self.panel)
		self.assertNotIn("' total</th>", self.panel, "the old 'Monthly total' header")

	def test_the_bonus_reason_stays_in_the_bonus_cell(self):
		start = self.src.index("function feedReason(")
		cell = self.src[start:self.src.index("function renderFeed(")]
		self.assertIn("r.bonus_reason", cell)
		self.assertIn("title=", cell)

	def test_the_excel_export_has_the_same_columns(self):
		start = self.src.index("function feedSheetRows(")
		sheet = self.src[start:self.src.index("function feedWeekRows(")]
		for col in ("Actuals KES", "Days worked", "Off day", "Bonus KES", "Total basic KES"):
			self.assertIn('"' + col + '"', sheet)
		self.assertNotIn("Attended", sheet)
		self.assertIn('el("fw-xlsx").onclick=exportFeedExcel', self.src)
