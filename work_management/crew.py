"""Greenhouse crews: which task workers belong on which plan.

When a supervisor assigns crew to a plan, the picker shows the workers who
belong to that plan's greenhouse first, not all eighty on the farm. Two things
on the Employee record decide it, both shipped by this app (install.py):

  custom_crew_group        Link -> Work Crew Group. A group ticked "Works across
                           greenhouses" (General Maintenance, Fertigation,
                           Spraying and Scouting) is a cross-greenhouse crew.
  custom_crew_greenhouses  Table MultiSelect -> Work Crew Greenhouse. One for a
                           greenhouse worker, several for a cross-greenhouse
                           crew; EMPTY on a cross-greenhouse crew means "all".

THE GREENHOUSE OF A WAREHOUSE is its nearest ancestor (or itself) whose
warehouse_type is "Greenhouse", from the lft/rgt tree the master-plan resolver
already walks. A warehouse with no typed ancestor is its own greenhouse: on
Altura today GH-1 .. GH-10 are untyped leaves straight under All Warehouses, so
a plan on GH-2 is GH-2's, and Farm Grounds is its own as well.

A worker's tag MATCHES a plan when the tag's greenhouse is one of the plan's
blocks' greenhouses, or when the tag is itself an ancestor of one of the plan's
blocks (somebody tagged with a whole group of greenhouses covers the blocks under
it).

Nothing here hides anybody for good. The screen shows "This greenhouse" and
"Cross-greenhouse crews" by default and everyone behind "Show all workers"; the
busy, split-day and roster rules are untouched.
"""

import frappe

GROUP = "Work Crew Group"
CHILD = "Work Crew Greenhouse"
GROUP_FIELD = "custom_crew_group"
TABLE_FIELD = "custom_crew_greenhouses"
GREENHOUSE_TYPE = "Greenhouse"

#: What a site starts with, insert-if-missing (patch + after_install). New groups
#: are added in the desk; nothing here overwrites one a site has edited.
SEED_GROUPS = (
	("Greenhouse crew", 0, "Works in one greenhouse (or a few named ones)."),
	("General Maintenance", 1, "Maintenance across greenhouses, sometimes several in a day."),
	("Fertigation", 1, "Fertigation across greenhouses."),
	("Spraying and Scouting", 1, "Spraying and scouting across greenhouses."),
)

#: The buckets a worker falls in for one plan, in the order the picker shows them.
THIS = "this"              # task worker tagged with this plan's greenhouse
CROSS = "cross"            # cross-greenhouse crew covering this greenhouse (or all)
OTHER = "other"            # task worker who belongs elsewhere
UNASSIGNED = "unassigned"  # task worker with no greenhouse and no usable group
STAFF = "staff"            # not a task worker at all
ORDER = (THIS, CROSS, OTHER, UNASSIGNED, STAFF)
DEFAULT_SHOWN = (THIS, CROSS)


# ------------------------------------------------------------------ pure rules


def matches(tags, tag_greenhouse, plan_greenhouses, plan_ancestors):
	"""Does any of a worker's greenhouse tags cover this plan? Pure.

	`tag_greenhouse` maps each tag to its greenhouse; `plan_greenhouses` are the
	greenhouses of the plan's blocks; `plan_ancestors` every warehouse those
	blocks sit in, themselves included.
	"""
	for tag in tags or ():
		if tag in plan_ancestors:
			return True
		if tag_greenhouse.get(tag, tag) in plan_greenhouses:
			return True
	return False


def bucket(is_task_worker, group, cross, tags, matched):
	"""Which picker group a worker falls in for one plan. Pure.

	`group` is the crew group's name or empty, `cross` whether that group works
	across greenhouses, `tags` the worker's greenhouses, `matched` whether they
	cover this plan (matches()).
	"""
	if not is_task_worker:
		return STAFF
	if group and cross:
		return CROSS if (not tags or matched) else OTHER
	if tags:
		return THIS if matched else OTHER
	# no greenhouse: a greenhouse crew member who has not been told which one is
	# as unplaced as somebody with nothing set at all
	return UNASSIGNED


# ------------------------------------------------------------------ the tree


def greenhouse_of(warehouses):
	"""{warehouse: its greenhouse} -- nearest ancestor-or-self typed Greenhouse,
	else the warehouse itself."""
	out = {}
	for name in warehouses or ():
		if not name or name in out:
			continue
		lr = frappe.db.get_value("Warehouse", name, ["lft", "rgt"])
		found = None
		if lr and lr[0] is not None:
			for row in frappe.db.sql("""
				SELECT name, IFNULL(warehouse_type, '') wt FROM `tabWarehouse`
				WHERE lft <= %s AND rgt >= %s ORDER BY lft DESC""", (lr[0], lr[1]), as_dict=True):
				if row.wt == GREENHOUSE_TYPE:
					found = row.name
					break
		out[name] = found or name
	return out


def plan_scope(blocks):
	"""{"greenhouses": [...], "ancestors": [...]} for a plan's blocks."""
	from work_management.master_plan import block_ancestors

	blocks = [b for b in blocks or [] if b]
	ancestors = set()
	for found in block_ancestors(blocks).values():
		ancestors.update(found)
	return {"blocks": blocks, "greenhouses": sorted(set(greenhouse_of(blocks).values())),
		"ancestors": sorted(ancestors)}


def blocks_of_planner(planner):
	if not planner or not frappe.db.exists("Work Management Planner", planner):
		return []
	from work_management.master_plan import planner_blocks

	return planner_blocks(planner)


# ------------------------------------------------------------------ the picker


def installed():
	meta = frappe.get_meta("Employee")
	return bool(frappe.db.exists("DocType", GROUP) and meta.get_field(GROUP_FIELD)
		and meta.get_field(TABLE_FIELD))


def annotate(employees, blocks, task_workers):
	"""Tag each employee dict with its picker bucket for a plan on `blocks`.

	`task_workers` is the set of names that are task workers. Returns the summary
	the screen needs: whether filtering is on at all (a plan naming no block, or a
	site without the crew fields, filters nobody), the plan's greenhouses, and how
	many task workers are unplaced.
	"""
	summary = {"crew_filter": 0, "greenhouses": [], "unassigned_count": 0, "counts": {}}
	for e in employees:
		e["crew_bucket"] = THIS if e.get("name") in task_workers else STAFF
		e["crew_group"] = None
		e["crew_greenhouses"] = []
	if not employees or not installed():
		return summary
	names = [e["name"] for e in employees]
	groups = {g.name: frappe.utils.cint(g.works_across_greenhouses)
		for g in frappe.get_all(GROUP, fields=["name", "works_across_greenhouses"])}
	group_of = {r.name: r.get(GROUP_FIELD) for r in frappe.get_all("Employee",
		filters={"name": ["in", names]}, fields=["name", GROUP_FIELD])}
	tags_of = {}
	for r in frappe.get_all(CHILD, filters={"parenttype": "Employee", "parentfield": TABLE_FIELD,
			"parent": ["in", names]}, fields=["parent", "greenhouse"], order_by="idx"):
		if r.greenhouse:
			tags_of.setdefault(r.parent, []).append(r.greenhouse)
	scope = plan_scope(blocks)
	all_tags = sorted({t for tags in tags_of.values() for t in tags})
	tag_gh = greenhouse_of(all_tags)
	filtering = bool(scope["blocks"])
	summary["crew_filter"] = 1 if filtering else 0
	summary["greenhouses"] = scope["greenhouses"]
	gh_set = set(scope["greenhouses"])
	anc_set = set(scope["ancestors"])
	counts = {}
	for e in employees:
		group = group_of.get(e["name"]) or None
		tags = tags_of.get(e["name"], [])
		e["crew_group"] = group
		e["crew_greenhouses"] = tags
		e["crew_bucket"] = bucket(e["name"] in task_workers, group, groups.get(group, 0), tags,
			matches(tags, tag_gh, gh_set, anc_set) if filtering else True)
		counts[e["crew_bucket"]] = counts.get(e["crew_bucket"], 0) + 1
	summary["counts"] = counts
	summary["unassigned_count"] = counts.get(UNASSIGNED, 0)
	return summary


# ------------------------------------------------------------------ the Employee form


@frappe.whitelist()
def employee_crew_context():
	"""What the Employee form needs to show the crew fields to task workers only:
	the task-worker rule as {employee field: [values]}."""
	from work_management import payroll_rule

	settings = frappe.get_cached_doc("Work Management Settings")
	rule = payroll_rule.rule_from(settings)
	return {"rule": {field: sorted(values) for field, values in rule.items() if values}}


@frappe.whitelist()
@frappe.validate_and_sanitize_search_inputs
def greenhouse_search(doctype, txt, searchfield, start, page_len, filters):
	"""Warehouses a crew can be tagged with: the farm's greenhouses and blocks.

	A warehouse counts when it is typed Greenhouse or Block, or when work is
	already planned on it (a planner's block, an extra block, a master plan's
	greenhouse) or some crew is already tagged with it -- which on Altura, where
	the greenhouses carry no type, is how GH-1 .. GH-10 and Farm Grounds qualify.
	A warehouse tagged with a different farm than the employee's is left out.
	"""
	farm = (filters or {}).get("farm") if isinstance(filters, dict) else None
	return frappe.db.sql("""
		SELECT w.name, w.warehouse_name FROM `tabWarehouse` w
		WHERE IFNULL(w.disabled, 0) = 0
		  AND (w.name LIKE %(txt)s OR w.warehouse_name LIKE %(txt)s)
		  AND (IFNULL(%(farm)s, '') = '' OR IFNULL(w.custom_farm, '') IN ('', %(farm)s))
		  AND (IFNULL(w.warehouse_type, '') IN ('Greenhouse', 'Block')
		    OR w.name IN (SELECT block_section FROM `tabWork Management Planner` WHERE IFNULL(block_section, '') != '')
		    OR w.name IN (SELECT block FROM `tabWork Planner Block`)
		    OR w.name IN (SELECT greenhouse FROM `tabWork Management Master Plan` WHERE IFNULL(greenhouse, '') != '')
		    OR w.name IN (SELECT greenhouse FROM `tabWork Crew Greenhouse`))
		ORDER BY w.lft
		LIMIT %(start)s, %(page_len)s
	""", {"txt": "%" + (txt or "") + "%", "farm": farm or "", "start": frappe.utils.cint(start),
		"page_len": frappe.utils.cint(page_len) or 20}) if _has_farm_column() else frappe.db.sql("""
		SELECT w.name, w.warehouse_name FROM `tabWarehouse` w
		WHERE IFNULL(w.disabled, 0) = 0 AND (w.name LIKE %(txt)s OR w.warehouse_name LIKE %(txt)s)
		ORDER BY w.lft LIMIT %(start)s, %(page_len)s
	""", {"txt": "%" + (txt or "") + "%", "start": frappe.utils.cint(start),
		"page_len": frappe.utils.cint(page_len) or 20})


def _has_farm_column():
	return "custom_farm" in frappe.db.get_table_columns("Warehouse")


# ------------------------------------------------------------------ seeds and migration


def seed_groups():
	"""Insert the shipped crew groups where missing. Never edits one that exists."""
	if not frappe.db.exists("DocType", GROUP):
		return []
	made = []
	for name, cross, description in SEED_GROUPS:
		if frappe.db.exists(GROUP, name):
			continue
		frappe.get_doc({"doctype": GROUP, "crew_group_name": name,
			"works_across_greenhouses": cross, "description": description}).insert(ignore_permissions=True)
		made.append(name)
	if made:
		print("Work Management: crew groups added: " + ", ".join(made))
	return made


def old_greenhouse_values():
	"""{employee: [warehouses]} from the greenhouse fields made in the desk before
	this app shipped its own: `custom_greenhouse` (Link -> Warehouse) and
	`custom_greenhouses` (Table -> whatever child doctype it names, read through
	that child's Link -> Warehouse field). Whichever exist; neither is required.
	"""
	out = {}
	meta = frappe.get_meta("Employee")

	def add(emp, value):
		if emp and value and frappe.db.exists("Warehouse", value):
			lst = out.setdefault(emp, [])
			if value not in lst:
				lst.append(value)

	single = meta.get_field("custom_greenhouse")
	if single and single.fieldtype == "Link" and single.options == "Warehouse" \
			and "custom_greenhouse" in frappe.db.get_table_columns("Employee"):
		for r in frappe.db.sql("""SELECT name, custom_greenhouse g FROM `tabEmployee`
				WHERE IFNULL(custom_greenhouse, '') != '' ORDER BY name""", as_dict=True):
			add(r.name, r.g)

	table = meta.get_field("custom_greenhouses")
	if table and table.fieldtype in ("Table", "Table MultiSelect") and table.options \
			and table.options != CHILD and frappe.db.exists("DocType", table.options):
		link = [f.fieldname for f in frappe.get_meta(table.options).fields
			if f.fieldtype == "Link" and f.options == "Warehouse"]
		if link:
			for r in frappe.get_all(table.options, filters={"parenttype": "Employee",
					"parentfield": "custom_greenhouses"}, fields=["parent", link[0] + " as g"],
					order_by="parent, idx"):
				add(r.parent, r.g)
	return out


def rows_to_add(existing, old):
	"""{employee: [warehouses to add]}: old values not already tagged. Pure."""
	add = {}
	for emp in sorted(old):
		have = existing.get(emp, [])
		new = [w for w in old[emp] if w not in have]
		if new:
			add[emp] = new
	return add


def migrate_old_greenhouses(read_old=None, verbose=True):
	"""Copy the desk-made greenhouse values into custom_crew_greenhouses.

	Insert-only: a value already tagged is skipped, nothing is removed, the old
	fields are left exactly as they are (hiding them is a later, separate
	change). Every row added is logged. Safe to run any number of times.
	"""
	if not installed():
		return {}
	old = (read_old or old_greenhouse_values)()
	if not old:
		return {}
	existing = {}
	idx = {}
	for r in frappe.get_all(CHILD, filters={"parenttype": "Employee", "parentfield": TABLE_FIELD,
			"parent": ["in", list(old)]}, fields=["parent", "greenhouse", "idx"]):
		existing.setdefault(r.parent, []).append(r.greenhouse)
		idx[r.parent] = max(idx.get(r.parent, 0), r.idx or 0)
	plan = rows_to_add(existing, old)
	for emp, warehouses in plan.items():
		if not frappe.db.exists("Employee", emp):
			continue
		for w in warehouses:
			idx[emp] = idx.get(emp, 0) + 1
			frappe.get_doc({"doctype": CHILD, "parent": emp, "parenttype": "Employee",
				"parentfield": TABLE_FIELD, "idx": idx[emp], "greenhouse": w}).db_insert()
			if verbose:
				print("Work Management: " + emp + " greenhouse " + w + " copied from the old field")
	return plan
