"""Greenhouse crews: the Assigner shows a plan's greenhouse first.

When Olger assigns crew to a GH-2 plan she sees GH-2's task workers and the
cross-greenhouse crews (General Maintenance, Fertigation, Spraying and Scouting)
first; everybody else is one "Show all workers" away. Nothing is hard-blocked,
and the busy / split-day / roster rules are unchanged -- the server returns
every worker it always did, each tagged with the group it falls in.

    bench --site kentrout.local run-tests --app work_management \\
        --module work_management.tests.test_greenhouse_crews
"""

import os
import re
import unittest
from unittest import mock

import frappe

from work_management import crew, install
from work_management.tests import pipeline
from work_management.tests.pipeline import SiteTestCase, call

APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROOT = os.path.dirname(APP)
GH2 = "GH-2 - KFL"
GH3 = "GH-3 - KFL"


def read(path):
	with open(path) as f:
		return f.read()


# ------------------------------------------------------------------ pure rules


class TheRules(unittest.TestCase):
	GH_OF = {"GH-2": "GH-2", "GH-3": "GH-3", "B-2a": "GH-2"}

	def test_a_tag_matches_its_own_greenhouse(self):
		self.assertTrue(crew.matches(["GH-2"], self.GH_OF, {"GH-2"}, {"GH-2", "All"}))
		self.assertFalse(crew.matches(["GH-3"], self.GH_OF, {"GH-2"}, {"GH-2", "All"}))

	def test_a_block_tag_matches_the_greenhouse_it_sits_in(self):
		self.assertTrue(crew.matches(["B-2a"], self.GH_OF, {"GH-2"}, {"B-2b", "GH-2", "All"}))

	def test_a_tag_above_the_plan_in_the_tree_covers_it(self):
		self.assertTrue(crew.matches(["All"], {}, {"GH-2"}, {"GH-2", "All"}))

	def test_one_of_several_tags_is_enough(self):
		self.assertTrue(crew.matches(["GH-3", "GH-2"], self.GH_OF, {"GH-2"}, {"GH-2"}))

	def test_buckets(self):
		b = crew.bucket
		self.assertEqual(b(True, "Greenhouse crew", 0, ["GH-2"], True), crew.THIS)
		self.assertEqual(b(True, "Greenhouse crew", 0, ["GH-3"], False), crew.OTHER)
		self.assertEqual(b(True, "Fertigation", 1, ["GH-2", "GH-3"], True), crew.CROSS)
		self.assertEqual(b(True, "Fertigation", 1, ["GH-3"], False), crew.OTHER)
		self.assertEqual(b(True, "Spraying and Scouting", 1, [], False), crew.CROSS,
			"an empty list on a cross-greenhouse crew means every greenhouse")
		self.assertEqual(b(True, None, 0, [], False), crew.UNASSIGNED)
		self.assertEqual(b(True, "Greenhouse crew", 0, [], False), crew.UNASSIGNED)
		self.assertEqual(b(True, None, 0, ["GH-2"], True), crew.THIS, "a tag alone places a worker")
		self.assertEqual(b(False, "Fertigation", 1, [], True), crew.STAFF)

	def test_migration_adds_only_what_is_missing(self):
		self.assertEqual(crew.rows_to_add({"E1": ["GH-2"]}, {"E1": ["GH-2", "GH-3"], "E2": ["GH-5"]}),
			{"E1": ["GH-3"], "E2": ["GH-5"]})
		self.assertEqual(crew.rows_to_add({"E1": ["GH-2"]}, {"E1": ["GH-2"]}), {})


class WhatShips(unittest.TestCase):
	def test_the_fields_are_app_code(self):
		rows = {r[1]: r for r in install.CORE_CUSTOM_FIELDS if r[0] == "Employee"}
		self.assertEqual(rows["custom_crew_group"][3:5], ("Link", "Work Crew Group"))
		self.assertEqual(rows["custom_crew_greenhouses"][3:5], ("Table MultiSelect", "Work Crew Greenhouse"))

	def test_named_apart_from_the_desk_made_fields(self):
		"""Live has custom_greenhouse and custom_greenhouses (Table -> Employee
		Greenhouse), made in the desk. Shipping either name would rewrite them."""
		names = {r[1] for r in install.CORE_CUSTOM_FIELDS}
		self.assertFalse(names & {"custom_greenhouse", "custom_greenhouses"})

	def test_the_child_doctype_is_not_mgps_employee_greenhouse(self):
		self.assertEqual(crew.CHILD, "Work Crew Greenhouse")

	def test_the_four_seeded_groups(self):
		self.assertEqual({g[0]: g[1] for g in crew.SEED_GROUPS}, {"Greenhouse crew": 0,
			"General Maintenance": 1, "Fertigation": 1, "Spraying and Scouting": 1})

	def test_a_patch_ships_it_above_the_rescue_patch(self):
		lines = [x.strip() for x in read(os.path.join(APP, "patches.txt")).splitlines()
			if x.strip() and not x.startswith("#")]
		self.assertIn("work_management.patches.v1_0.add_greenhouse_crews", lines)
		self.assertEqual(lines[-1], "work_management.patches.v1_0.rescue_documents_in_renamed_states")

	def test_the_employee_form_script_is_hooked(self):
		from work_management import hooks

		self.assertEqual(hooks.doctype_js.get("Employee"), "public/js/employee_crew.js")
		js = read(os.path.join(APP, "public", "js", "employee_crew.js"))
		self.assertIn("work_management.crew.greenhouse_search", js)
		self.assertIn("work_management.crew.employee_crew_context", js)

	def test_the_picker_has_the_toggle_and_the_groups(self):
		js = read(os.path.join(APP, "public", "js", "work-assigner.js"))
		self.assertIn("Show all workers", js)
		self.assertIn('this:"This greenhouse", cross:"Cross-greenhouse crews"', js)
		self.assertIn("if(crewOn && !ST.showAllWorkers && !crewShownByDefault(e)) return false;", js)
		self.assertIn('planner:(pd.name||"")', js)
		self.assertIn("crewOptions(cands, crew, repOne)", js, "Manage crew uses the same filter")
		self.assertIn("unassigned_count", js)


# ------------------------------------------------------------------ on the site


class CrewCase(SiteTestCase, unittest.TestCase):
	"""Six people on the farm, and plans on GH-2 and GH-3:

	  gh2       Greenhouse crew, GH-2
	  gh3       Greenhouse crew, GH-3
	  fert      Fertigation, GH-2 and GH-3
	  spray     Spraying and Scouting, no greenhouse (= everywhere)
	  loose     task worker with nothing set
	  staff     not a task worker
	"""

	def setUp(self):
		super().setUp()
		if not crew.installed():
			self.skipTest("crew fields not installed: migrate first")
		crew.seed_groups()
		self.p = pipeline.Pipeline(from_date="2026-10-19", days=3)
		for gh in (GH2, GH3):
			if not frappe.db.exists("Warehouse", gh):
				self.skipTest(gh + " not on this site")
			frappe.db.set_value("Warehouse", gh, "custom_farm", self.p.farm, update_modified=False)
		tw = frappe.get_all("Employee", filters={"status": "Active", "designation": "Task Worker"},
			pluck="name", order_by="name", limit=5)
		staff = frappe.get_all("Employee", filters={"status": "Active", "designation": ["!=", "Task Worker"]},
			pluck="name", order_by="name", limit=1)
		if len(tw) < 5 or not staff:
			self.skipTest("needs five task workers and one other employee")
		self.who = dict(zip(("gh2", "gh3", "fert", "spray", "loose"), tw))
		self.who["staff"] = staff[0]
		for e in self.who.values():
			frappe.db.set_value("Employee", e, {"custom_farm": self.p.farm, "custom_crew_group": None},
				update_modified=False)
			frappe.db.delete(crew.CHILD, {"parent": e, "parenttype": "Employee"})
		self.tag("gh2", "Greenhouse crew", [GH2])
		self.tag("gh3", "Greenhouse crew", [GH3])
		self.tag("fert", "Fertigation", [GH2, GH3])
		self.tag("spray", "Spraying and Scouting", [])
		self.tag("staff", "Fertigation", [])

	def tag(self, key, group, greenhouses):
		e = self.who[key]
		frappe.db.set_value("Employee", e, "custom_crew_group", group, update_modified=False)
		for i, gh in enumerate(greenhouses):
			frappe.get_doc({"doctype": crew.CHILD, "parent": e, "parenttype": "Employee",
				"parentfield": crew.TABLE_FIELD, "idx": i + 1, "greenhouse": gh}).db_insert()

	def plan_on(self, block):
		self.p.block = block
		self.p.master_plan()
		return self.p.plan(quantity=6)

	def picker(self, planner, **extra):
		out = call(self.p.ep.asg, action="a_employees", farm=self.p.farm, planner=planner,
			from_date=self.p.from_date, to_date=self.p.to_date, **extra)
		return out, {e["name"]: e for e in out["employees"]}

	def buckets(self, planner):
		out, rows = self.picker(planner)
		return out, {k: rows[v]["crew_bucket"] for k, v in self.who.items() if v in rows}


class TheAssignPicker(CrewCase):
	def test_a_gh2_plan_shows_gh2_and_the_cross_greenhouse_crews(self):
		out, b = self.buckets(self.plan_on(GH2))
		self.assertEqual(out["crew"]["crew_filter"], 1)
		self.assertEqual(out["crew"]["greenhouses"], [GH2])
		self.assertEqual(b["gh2"], crew.THIS)
		self.assertEqual(b["fert"], crew.CROSS)
		self.assertEqual(b["spray"], crew.CROSS)
		self.assertEqual(b["gh3"], crew.OTHER, "a GH-3-only worker is not on a GH-2 plan by default")
		self.assertEqual(b["loose"], crew.UNASSIGNED)
		self.assertEqual(b["staff"], crew.STAFF, "salaried staff only under Show all")

	def test_a_fertigation_worker_tagged_gh2_and_gh3_is_on_both(self):
		_, b2 = self.buckets(self.plan_on(GH2))
		_, b3 = self.buckets(self.plan_on(GH3))
		self.assertEqual((b2["fert"], b3["fert"]), (crew.CROSS, crew.CROSS))
		self.assertEqual((b3["gh3"], b3["gh2"]), (crew.THIS, crew.OTHER))

	def test_an_empty_cross_greenhouse_crew_shows_everywhere(self):
		_, b2 = self.buckets(self.plan_on(GH2))
		_, b3 = self.buckets(self.plan_on(GH3))
		self.assertEqual((b2["spray"], b3["spray"]), (crew.CROSS, crew.CROSS))

	def test_show_all_has_everyone_and_the_busy_rules_still_apply(self):
		"""The server returns every worker it always did; Show all is the screen
		dropping its filter. A worker on an overlapping assignment is still
		flagged busy, whichever group they are in."""
		pl = self.plan_on(GH2)
		before = set(frappe.get_all("Employee", filters={"status": "Active", "custom_farm": self.p.farm}, pluck="name"))
		_, rows = self.picker(pl)
		self.assertEqual(set(rows), before)
		for e in rows.values():
			self.assertIn("allocated_elsewhere", e)
			self.assertIn("crew_bucket", e)
		self.p.workers = [self.who["gh3"], self.who["loose"]]
		self.p.assignment()
		_, rows = self.picker(self.plan_on(GH2))
		self.assertEqual(rows[self.who["gh3"]]["allocated_elsewhere"], 1)
		self.assertEqual(rows[self.who["gh3"]]["crew_bucket"], crew.OTHER)

	def test_the_banner_counts_unplaced_task_workers(self):
		out, _ = self.buckets(self.plan_on(GH2))
		self.assertGreaterEqual(out["crew"]["unassigned_count"], 1)
		self.assertEqual(out["crew"]["unassigned_count"], out["crew"]["counts"].get(crew.UNASSIGNED))

	def test_a_greenhouse_crew_member_with_no_greenhouse_is_unplaced(self):
		self.tag("loose", "Greenhouse crew", [])
		_, b = self.buckets(self.plan_on(GH2))
		self.assertEqual(b["loose"], crew.UNASSIGNED)

	def test_without_a_planner_nothing_is_filtered(self):
		out, rows = self.picker("")
		self.assertEqual(out["crew"]["crew_filter"], 0)
		self.assertEqual(rows[self.who["gh3"]]["crew_bucket"], crew.THIS)


class ManageCrew(CrewCase):
	def test_swap_and_add_carry_the_same_tags(self):
		self.p.workers = [self.who["gh2"], self.who["loose"]]
		self.plan_on(GH2)
		asg = self.p.assignment()
		out = call(self.p.ep.asg, action="a_sub_candidates", assignment=asg)
		self.assertEqual(out["crew"]["crew_filter"], 1)
		for pool in ("candidates", "add_candidates"):
			got = {c["name"]: c["crew_bucket"] for c in out[pool]}
			with self.subTest(pool=pool):
				self.assertEqual(got.get(self.who["fert"]), crew.CROSS)
				self.assertEqual(got.get(self.who["gh3"]), crew.OTHER)
				self.assertNotIn(self.who["gh2"], got, "already on the roster")
				self.assertNotIn(self.who["staff"], got, "swap and add were task workers only before")


class TypedGreenhouses(SiteTestCase, unittest.TestCase):
	"""Where greenhouses are typed groups with blocks under them, a worker
	tagged with one block is on plans for its sibling blocks too."""

	def test_a_block_resolves_to_its_typed_greenhouse(self):
		company = frappe.db.get_value("Warehouse", GH2, "company") if frappe.db.exists("Warehouse", GH2) else None
		root = frappe.db.get_value("Warehouse", GH2, "parent_warehouse") if company else None
		if not root:
			self.skipTest("needs GH-2 - KFL")
		farm = (frappe.get_all("Farm", pluck="name", limit=1) or [None])[0]
		house = frappe.get_doc({"doctype": "Warehouse", "warehouse_name": "WM Test House", "is_group": 1,
			"company": company, "parent_warehouse": root, "warehouse_type": "Greenhouse",
			"custom_farm": farm}).insert()
		blocks = [frappe.get_doc({"doctype": "Warehouse", "warehouse_name": "WM Test Block " + x,
			"company": company, "parent_warehouse": house.name, "warehouse_type": "Block",
			"custom_farm": farm}).insert().name for x in ("A", "B")]
		self.assertEqual(crew.greenhouse_of(blocks), {b: house.name for b in blocks})
		scope = crew.plan_scope([blocks[1]])
		self.assertEqual(scope["greenhouses"], [house.name])
		self.assertTrue(crew.matches([blocks[0]], crew.greenhouse_of([blocks[0]]),
			set(scope["greenhouses"]), set(scope["ancestors"])))
		self.assertEqual(crew.greenhouse_of([GH2]), {GH2: GH2}, "an untyped leaf is its own greenhouse")


class SeedsAndMigration(SiteTestCase, unittest.TestCase):
	def setUp(self):
		super().setUp()
		if not crew.installed():
			self.skipTest("crew fields not installed: migrate first")

	def test_seeding_twice_adds_nothing_and_keeps_edits(self):
		crew.seed_groups()
		frappe.db.set_value(crew.GROUP, "Fertigation", "works_across_greenhouses", 0)
		self.assertEqual(crew.seed_groups(), [])
		self.assertEqual(frappe.db.get_value(crew.GROUP, "Fertigation", "works_across_greenhouses"), 0)

	def test_migration_is_insert_only_and_idempotent(self):
		emp = frappe.get_all("Employee", filters={"status": "Active"}, pluck="name", limit=1)[0]
		frappe.db.delete(crew.CHILD, {"parent": emp})
		self.tag(emp, [GH2])
		old = lambda: {emp: [GH2, GH3]}  # noqa: E731
		first = crew.migrate_old_greenhouses(read_old=old, verbose=False)
		self.assertEqual(first, {emp: [GH3]})
		self.assertEqual(self.tags(emp), [GH2, GH3])
		self.assertEqual(crew.migrate_old_greenhouses(read_old=old, verbose=False), {})
		self.assertEqual(self.tags(emp), [GH2, GH3])

	def test_the_reader_finds_nothing_when_the_old_fields_are_absent(self):
		"""kentrout.local has neither desk-made field: nothing to copy, no error."""
		meta = frappe.get_meta("Employee")
		if meta.get_field("custom_greenhouse") or meta.get_field("custom_greenhouses"):
			self.skipTest("this site has an old greenhouse field")
		self.assertEqual(crew.old_greenhouse_values(), {})

	def tag(self, emp, ghs):
		for i, gh in enumerate(ghs):
			frappe.get_doc({"doctype": crew.CHILD, "parent": emp, "parenttype": "Employee",
				"parentfield": crew.TABLE_FIELD, "idx": i + 1, "greenhouse": gh}).db_insert()

	def tags(self, emp):
		return frappe.get_all(crew.CHILD, filters={"parent": emp, "parentfield": crew.TABLE_FIELD},
			pluck="greenhouse", order_by="idx")


# ------------------------------------------------------------------ bulk setup


VALIDATOR = os.path.join(ROOT, "scripts", "console", "crew_1_bulk_setup_validator.py")


class TheBulkValidatorKeepsTheConsoleRules(unittest.TestCase):
	def code(self):
		return "\n".join(line.split("#")[0] for line in read(VALIDATOR).splitlines())

	def test_house_rules(self):
		code = self.code()
		self.assertIsNone(re.search(r"^\s*(import|from)\s", code, re.M))
		self.assertIsNone(re.search(r"\bfor\s+\w+\s*,", code))
		for banned in ("set(", ".format(", "set_value", "has_permission", "db_set", ".insert(", ".save("):
			self.assertNotIn(banned, code.replace("setdefault(", ""), banned)
		self.assertIn("DRY_RUN = True", read(VALIDATOR))


class TheDataImportTemplateWorks(CrewCase):
	"""The validator's CSV, imported as Employee / Update Existing Records,
	really sets Crew group and the Greenhouses child rows -- and replaces them
	on a second import."""

	def run_validator(self, paste):
		from frappe.utils.safe_exec import safe_exec

		src = read(VALIDATOR)
		start = src.index('PASTE = """')
		end = src.index('"""', start + len('PASTE = """')) + 3
		src = src[:start] + 'PASTE = """\n' + paste + '\n"""' + src[end:]
		frappe.local.debug_log = []
		with mock.patch("frappe.utils.safe_exec.is_safe_exec_enabled", return_value=True):
			safe_exec(src, script_filename="System Console")
		out = "\n".join(str(x) for x in frappe.local.debug_log)
		return out, out[out.index("----- CSV START"):out.index("----- CSV END")].split("\n", 1)[1]

	def import_csv(self, csv_text):
		"""What the desk does: attach the file to a Data Import (Employee, Update
		Existing Records) and run its importer."""
		from frappe.core.doctype.data_import.importer import Importer

		f = frappe.get_doc({"doctype": "File", "file_name": "wm-crews-test.csv", "is_private": 1,
			"content": csv_text.encode()}).insert(ignore_permissions=True)
		di = frappe.get_doc({"doctype": "Data Import", "reference_doctype": "Employee",
			"import_type": "Update Existing Records", "import_file": f.file_url}).insert(ignore_permissions=True)
		importer = Importer("Employee", data_import=di, console=True)
		importer.import_data()
		self.assertFalse(importer.blocked_by_warnings)
		failed = frappe.get_all("Data Import Log", filters={"data_import": di.name, "success": 0},
			fields=["messages", "exception"])
		self.assertEqual(failed, [], failed)

	def tags(self, key):
		return frappe.get_all(crew.CHILD, filters={"parent": self.who[key], "parentfield": crew.TABLE_FIELD},
			pluck="greenhouse", order_by="idx")

	def test_validator_flags_bad_lines_and_leaves_them_out(self):
		out, csv_text = self.run_validator("\n".join([
			self.who["loose"] + "\tGreenhouse crew\tGH-2",
			"NO-SUCH-EMP\tFertigation\tGH-2",
			self.who["gh3"] + "\tNo Such Group\tGH-3",
			self.who["fert"] + "\tFertigation\tGH-404",
		]))
		self.assertIn("ERROR no employee NO-SUCH-EMP", out)
		self.assertIn('ERROR no crew group "No Such Group"', out)
		self.assertIn('no warehouse "GH-404"', out)
		self.assertIn(self.who["loose"], csv_text)
		for bad in ("NO-SUCH-EMP", self.who["gh3"], self.who["fert"]):
			self.assertNotIn(bad, csv_text)
		self.assertIn('"' + self.who["loose"] + '","Greenhouse crew","' + GH2 + '"', csv_text, "GH-2 resolved")

	def test_the_import_sets_crew_group_and_greenhouses_then_replaces_them(self):
		_, csv_text = self.run_validator("\n".join([
			self.who["loose"] + "\tGreenhouse crew\tGH-2",
			self.who["gh2"] + "\tFertigation\tGH-2; GH-3",
		]))
		self.import_csv(csv_text)
		self.assertEqual(frappe.db.get_value("Employee", self.who["loose"], crew.GROUP_FIELD), "Greenhouse crew")
		self.assertEqual(self.tags("loose"), [GH2])
		self.assertEqual(frappe.db.get_value("Employee", self.who["gh2"], crew.GROUP_FIELD), "Fertigation")
		self.assertEqual(self.tags("gh2"), [GH2, GH3])
		# a second import replaces the rows rather than adding to them
		_, csv_text = self.run_validator(self.who["gh2"] + "\tFertigation\tGH-3")
		self.import_csv(csv_text)
		self.assertEqual(self.tags("gh2"), [GH3])

	def test_a_line_with_no_greenhouse_keeps_the_current_list_and_says_so(self):
		"""Measured: Data Import does not clear a child table from a blank cell.
		The crew group still changes; the validator warns that the list stays."""
		self.assertEqual(self.tags("gh2"), [GH2])
		out, csv_text = self.run_validator(self.who["gh2"] + "\tSpraying and Scouting")
		self.assertIn("WARN no greenhouse given: keeps the current " + GH2, out)
		self.import_csv(csv_text)
		self.assertEqual(frappe.db.get_value("Employee", self.who["gh2"], crew.GROUP_FIELD), "Spraying and Scouting")
		self.assertEqual(self.tags("gh2"), [GH2])
