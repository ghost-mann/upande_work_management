"""Grant "Feed payroll" to Altura's HR roles, once, alongside System Manager.

Altura's HR team feeds the pay month, not only the system manager. The
capability is a Settings row per role, so granting it is data, and this writes
that data on a site that already exists.

Insert-if-missing, and only once (a patch, not after_migrate): a role is added
only when it exists on the site and has no Feed payroll row already. If HR later
removes one of these rows on purpose, no migrate puts it back. A role the site
does not have is skipped and named, never created; this app ships no roles.

The rows are inserted as child rows directly rather than by saving Settings.
Saving the Single runs the approval sync and every Settings validation, and a
one-line grant has no business failing because of an unrelated row.
"""

import frappe

SETTINGS = "Work Management Settings"
CHILD = "Work Management Capability"
CAPABILITY = "Feed payroll"
ROLES = ("HR Officer", "Group HR Manager", "HR Manager")


def rows_to_add(existing, roles_on_site, wanted=ROLES, capability=CAPABILITY):
	"""The roles to grant, in `wanted` order. Pure.

	`existing` is the grid as [{capability, role}], `roles_on_site` the Role
	names that exist. Returns (add, skipped_missing_role).
	"""
	held = {(r.get("role") or "").strip() for r in existing or []
		if (r.get("capability") or "").strip() in (capability, "feed_payroll")}
	add = []
	missing = []
	for role in wanted:
		if role in held:
			continue
		if role not in roles_on_site:
			missing.append(role)
			continue
		add.append(role)
	return add, missing


def execute():
	if not frappe.db.exists("DocType", CHILD) or not frappe.db.exists("DocType", SETTINGS):
		return
	existing = frappe.get_all(CHILD, filters={"parenttype": SETTINGS, "parent": SETTINGS},
		fields=["capability", "role", "idx"])
	roles_on_site = set(frappe.get_all("Role", filters={"name": ["in", list(ROLES)]}, pluck="name"))
	add, missing = rows_to_add(existing, roles_on_site)
	idx = max([r.idx or 0 for r in existing] or [0])
	for role in add:
		idx += 1
		frappe.get_doc({
			"doctype": CHILD, "parent": SETTINGS, "parenttype": SETTINGS,
			"parentfield": "capabilities", "idx": idx,
			"capability": CAPABILITY, "role": role,
		}).db_insert()
	if add:
		frappe.clear_cache(doctype=SETTINGS)
		print("Work Management: Feed payroll granted to " + ", ".join(add))
	if missing:
		print("Work Management: Feed payroll NOT granted to missing role(s): " + ", ".join(missing))
