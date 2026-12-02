"""Payroll and Pay workers read by name, and HR may feed payroll.

Item 1 of the Dec 2026 round:

- the Payroll tab's bonus reason wraps inside its cell (no sideways scroll);
- Pay workers is A->Z by name inside its Unpaid / Sent / Paid groups, and
  "Find worker" filters as you type, Apply and Reset still working;
- the Payroll tab lists workers A->Z (to feed, then skipped) with a search box
  that filters as you type;
- a one-shot patch grants "Feed payroll" to HR Officer, Group HR Manager and
  HR Manager where the role exists and has no row yet.

    bench --site kentrout.local run-tests --app work_management \\
        --module work_management.tests.test_payroll_screens_read_by_name
"""

import os
import unittest

import frappe

from work_management import capabilities
from work_management.patches.v1_0 import grant_feed_payroll_to_hr_roles as patch
from work_management.tests.pipeline import SiteTestCase

APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
JS = os.path.join(APP, "public", "js", "work-payment.js")
HTML = os.path.join(APP, "www", "work-payment.html")
PATCHES = os.path.join(APP, "patches.txt")


def read(path):
	with open(path) as f:
		return f.read()


def between(src, start, end):
	a = src.index(start)
	return src[a:src.index(end, a)]


class TheBonusReasonWraps(unittest.TestCase):
	def setUp(self):
		self.js = read(JS)
		self.css = read(HTML)

	def test_the_bonus_cell_is_its_own_class(self):
		panel = between(self.js, "function renderFeed(", "function wireFeed(")
		self.assertIn('<td class="fw-bonus">\'+feedReason(r)', panel)

	def test_that_cell_wraps_with_a_max_width(self):
		rule = [line for line in self.css.splitlines() if line.startswith("#wpay td.fw-bonus{")]
		self.assertTrue(rule, "no rule for the bonus cell")
		self.assertIn("white-space:normal", rule[0])
		self.assertIn("max-width", rule[0])

	def test_narrow_screens_scroll_inside_the_table_not_the_page(self):
		self.assertIn("#wpay .fw-scroll{overflow-x:auto", self.css)
		self.assertIn('id="fw-table" class="fw-scroll"', self.js)
		self.assertRegex(self.css, r"@media\(max-width:760px\)\{ #wpay td\.fw-bonus\{")


class PayWorkersReadsByName(unittest.TestCase):
	def setUp(self):
		self.js = read(JS)
		self.render = between(self.js, "function renderPayable(", "rows.forEach(")

	def test_status_groups_first_then_name(self):
		self.assertIn('var order={"Unpaid":0,"Sent to accounts":1,"Paid":2};', self.render)
		self.assertIn("if(oa!==ob) return oa-ob;", self.render)
		self.assertIn("localeCompare(String(b.emp_name||b.emp", self.render)

	def test_no_longer_by_amount(self):
		self.assertNotIn("(b.unpaid_amt||b.owed||0)-(a.unpaid_amt||a.owed||0)", self.render)

	def test_find_worker_filters_as_you_type_by_name_or_id(self):
		self.assertIn('el("pf-search").addEventListener("input"', self.js)
		search = between(self.js, "function passesSearch(", "function renderPayable(")
		self.assertIn("w.emp_name", search)
		self.assertIn("w.emp", search)

	def test_apply_and_reset_still_work(self):
		self.assertIn('el("pf-apply").onclick=loadPayable;', self.js)
		self.assertIn('el("pf-search").value="";', between(self.js, 'el("pf-reset").onclick', "};"))


class ThePayrollTabReadsByName(unittest.TestCase):
	def setUp(self):
		self.panel = between(read(JS), "function renderFeed(", "function wireFeed(")

	def test_a_search_box_that_filters_as_you_type(self):
		self.assertIn('id="fw-q"', self.panel)
		self.assertIn('el("fw-q").oninput', self.panel)
		self.assertIn("r.employee_name", between(self.panel, "function paintFeedTable(", "function feedTableHtml("))

	def test_to_feed_then_skipped_each_a_to_z(self):
		self.assertIn("rows.slice().sort(byName).concat(skipped.slice().sort(byName))", self.panel)

	def test_typing_repaints_only_the_table(self):
		"""Rebuilding the whole panel on each key would drop the box's focus."""
		paint = between(self.panel, "function paintFeedTable(", "function feedTableHtml(")
		self.assertIn('el("fw-table").innerHTML', paint)
		self.assertNotIn("box.innerHTML", paint)

	def test_the_footer_still_totals_the_whole_feed(self):
		self.assertIn("rows.reduce(", self.panel)
		self.assertIn("d.total_basic", self.panel)


class TheFeedRolePatch(unittest.TestCase):
	ON_SITE = {"HR Officer", "Group HR Manager", "HR Manager", "System Manager"}

	def test_adds_each_wanted_role_that_exists(self):
		add, missing = patch.rows_to_add([{"capability": "Feed payroll", "role": "System Manager"}], self.ON_SITE)
		self.assertEqual(add, ["HR Officer", "Group HR Manager", "HR Manager"])
		self.assertEqual(missing, [])

	def test_a_role_already_granted_is_left_alone(self):
		add, _ = patch.rows_to_add([{"capability": "Feed payroll", "role": "HR Manager"}], self.ON_SITE)
		self.assertNotIn("HR Manager", add)

	def test_a_row_for_another_capability_does_not_count(self):
		add, _ = patch.rows_to_add([{"capability": "Set task rates", "role": "HR Manager"}], self.ON_SITE)
		self.assertIn("HR Manager", add)

	def test_a_role_the_site_lacks_is_skipped_and_named(self):
		add, missing = patch.rows_to_add([], {"HR Manager"})
		self.assertEqual(add, ["HR Manager"])
		self.assertEqual(missing, ["HR Officer", "Group HR Manager"])

	def test_it_is_a_patch_above_the_rescue_patch(self):
		lines = [x.strip() for x in read(PATCHES).splitlines() if x.strip() and not x.startswith("#")]
		me = "work_management.patches.v1_0.grant_feed_payroll_to_hr_roles"
		self.assertIn(me, lines)
		self.assertEqual(lines[-1], "work_management.patches.v1_0.rescue_documents_in_renamed_states")


class TheFeedRolePatchOnTheSite(SiteTestCase, unittest.TestCase):
	def rows(self):
		return [r.role for r in frappe.get_all("Work Management Capability",
			filters={"parent": "Work Management Settings", "capability": "Feed payroll"},
			fields=["role"], order_by="idx")]

	def test_grants_the_roles_once_and_keeps_system_manager(self):
		present = [r for r in patch.ROLES if frappe.db.exists("Role", r)]
		patch.execute()
		after = self.rows()
		for role in present:
			self.assertEqual(after.count(role), 1, after)
		self.assertIn("System Manager", after)
		patch.execute()
		self.assertEqual(self.rows(), after, "a second run must add nothing")

	def test_the_capability_then_answers_for_those_roles(self):
		patch.execute()
		frappe.clear_cache(doctype="Work Management Settings")
		config = capabilities.configured(frappe.get_doc("Work Management Settings"))
		for role in patch.ROLES:
			if frappe.db.exists("Role", role):
				self.assertTrue(capabilities.may("feed_payroll", [role], config), role)
		self.assertFalse(capabilities.may("feed_payroll", ["HR User"], config))

	def test_the_migrate_reseed_keeps_the_granted_rows(self):
		patch.execute()
		after = self.rows()
		settings = frappe.get_doc("Work Management Settings")
		capabilities.seed(settings, save=False)
		self.assertEqual([r.role for r in settings.capabilities if r.capability == "Feed payroll"], after)
