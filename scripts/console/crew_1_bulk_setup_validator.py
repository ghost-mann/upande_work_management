# READ-ONLY. Greenhouse crews, bulk setup: check a pasted list and print the
# Data Import CSV that sets it. Paste into System Console on live. Writes nothing.
# Saved in work_management/scripts/console/crew_1_bulk_setup_validator.py.
#
# 1. Paste one worker per line into PASTE below, straight from a spreadsheet
#    (tab-separated) or as comma-separated text:
#        employee ID, crew group, greenhouse(s)
#    Several greenhouses: separate them with ; or | (or put each in its own
#    column). "GH-2" is accepted for "GH-2 - KFL" when it is unambiguous.
#    A cross-greenhouse crew with no greenhouse means "all greenhouses".
# 2. Run. Fix every ERROR line; read the WARN lines.
# 3. Copy everything between the CSV markers into a file, e.g. crews.csv.
# 4. Desk > Data Import > New: Document Type = Employee, Import Type = "Update
#    Existing Records", attach crews.csv, Start Import.
#
# The import sets Crew group and REPLACES each listed worker's Greenhouses with
# exactly the greenhouses on their lines; workers not in the file are untouched.
# Tested on kentrout.local: a line with NO greenhouse does not clear the list --
# the worker keeps whatever Greenhouses they already have (this script warns when
# that is the case). To empty a list, clear it on the Employee form.

DRY_RUN = True            # read-only either way: this script never writes

PASTE = """
HR-TSK-KFL-0001	Greenhouse crew	GH-2
HR-TSK-KFL-0002	Fertigation	GH-2; GH-3
HR-TSK-KFL-0003	Spraying and Scouting
"""

S = "Work Management Settings"

# ---------------------------------------------------------------- task workers
def tw_values(child, cfield, box):
    vals = []
    if frappe.db.exists("DocType", child):
        for r in frappe.get_all(child, filters={"parenttype": S}, fields=[cfield]):
            v = str(r.get(cfield) or "").strip()
            if v:
                vals.append(v)
    if not vals:
        raw = str(frappe.db.get_single_value(S, box) or "")
        for v in raw.replace("\r", "\n").replace("\n", ",").split(","):
            if v.strip():
                vals.append(v.strip())
    return vals

emp_meta = frappe.get_meta("Employee")
tw_rule = []
for src in [["employment_type", "Work Management Payable Employment Type", "employment_type", "tw_employment_types"],
            ["designation", "Work Management Payable Designation", "designation", "tw_designations"],
            ["custom_category", "Work Management Payable Category", "category", "tw_categories"]]:
    if emp_meta.get_field(src[0]):
        vals = tw_values(src[1], src[2], src[3])
        if vals:
            tw_rule.append([src[0], vals])

def is_task_worker(e):
    for r in tw_rule:
        if (e.get(r[0]) or "") in r[1]:
            return True
    return False

if not emp_meta.get_field("custom_crew_group") or not emp_meta.get_field("custom_crew_greenhouses"):
    print("ERROR: Employee has no Crew group / Greenhouses fields yet. Deploy and migrate the app first.")

groups = {}
for g in frappe.get_all("Work Crew Group", fields=["name", "works_across_greenhouses"]):
    groups[g.name] = frappe.utils.cint(g.works_across_greenhouses)
groups_lower = {}
for k in groups:
    groups_lower[k.lower()] = k

def resolve_greenhouse(text):
    """[warehouse or None, message]"""
    t = text.strip()
    if frappe.db.exists("Warehouse", t):
        return [t, ""]
    hits = frappe.get_all("Warehouse", filters=[["name", "like", t + " - %"]], pluck="name")
    if len(hits) == 1:
        return [hits[0], ""]
    hits2 = frappe.get_all("Warehouse", filters={"warehouse_name": t}, pluck="name")
    if len(hits2) == 1:
        return [hits2[0], ""]
    if len(hits) > 1 or len(hits2) > 1:
        return [None, "\"" + t + "\" is ambiguous: " + ", ".join((hits or hits2)[:5])]
    return [None, "no warehouse \"" + t + "\""]

def split_cols(line):
    if "\t" in line:
        return [c.strip() for c in line.split("\t")]
    return [c.strip() for c in line.split(",")]

def split_greenhouses(cols):
    out = []
    for c in cols:
        for p in c.replace("|", ";").replace(",", ";").split(";"):
            if p.strip():
                out.append(p.strip())
    return out

# ---------------------------------------------------------------- check each line
ok = []
errors = 0
warns = 0
seen = {}
lineno = 0
for raw in PASTE.split("\n"):
    lineno = lineno + 1
    line = raw.strip()
    if not line:
        continue
    cols = split_cols(line)
    if cols[0].lower() in ["id", "employee", "employee id"]:
        continue
    emp_id = cols[0]
    group_in = cols[1] if len(cols) > 1 else ""
    gh_in = split_greenhouses(cols[2:])
    msgs = []
    bad = 0
    e = frappe.db.get_value("Employee", emp_id,
        ["name", "employee_name", "status", "employment_type", "designation"]
        + (["custom_category"] if emp_meta.get_field("custom_category") else []), as_dict=True)
    if not e:
        msgs.append("ERROR no employee " + emp_id)
        bad = 1
    else:
        if e.status != "Active":
            msgs.append("WARN status is " + str(e.status))
        if tw_rule and not is_task_worker(e):
            msgs.append("WARN not a task worker by Settings (" + str(e.designation or "") + ")")
    if emp_id in seen:
        msgs.append("ERROR listed twice (line " + str(seen[emp_id]) + ")")
        bad = 1
    seen[emp_id] = lineno
    group = ""
    if group_in:
        group = groups_lower.get(group_in.lower(), "")
        if not group:
            msgs.append("ERROR no crew group \"" + group_in + "\" (have: " + ", ".join(sorted(groups)) + ")")
            bad = 1
    else:
        msgs.append("WARN no crew group")
    ghs = []
    for g in gh_in:
        res = resolve_greenhouse(g)
        if res[0]:
            if res[0] not in ghs:
                ghs.append(res[0])
        else:
            msgs.append("ERROR " + res[1])
            bad = 1
    kept = []
    if e and not ghs:
        kept = frappe.get_all("Work Crew Greenhouse", filters={"parenttype": "Employee",
            "parentfield": "custom_crew_greenhouses", "parent": emp_id}, pluck="greenhouse", order_by="idx")
    if kept:
        msgs.append("WARN no greenhouse given: keeps the current " + ", ".join(kept)
                    + " (the import cannot clear a list; clear it on the Employee form)")
    elif not ghs:
        if group and groups.get(group):
            msgs.append("note: no greenhouse = every greenhouse for this cross-greenhouse crew")
        else:
            msgs.append("WARN no greenhouse: will show only under \"Show all workers\"")
    for m in msgs:
        if m.startswith("ERROR"):
            errors = errors + 1
        elif m.startswith("WARN"):
            warns = warns + 1
    name = e.employee_name if e else ""
    print(("ERR " if bad else "ok  ") + emp_id + " " + str(name) + " | " + (group or "-") + " | "
          + (", ".join(ghs) or "-") + ("   " + "; ".join(msgs) if msgs else ""))
    if not bad:
        ok.append([emp_id, group, ghs])

# ---------------------------------------------------------------- the import file
def q(v):
    return "\"" + str(v or "").replace("\"", "\"\"") + "\""

print("")
print(str(len(ok)) + " worker(s) ready, " + str(errors) + " error(s), " + str(warns) + " warning(s)."
      + (" Lines with an ERROR are left out of the file below." if errors else ""))
print("")
print("----- CSV START (Data Import: Employee, Update Existing Records) -----")
print(",".join([q("ID"), q("Crew group"), q("Greenhouse (Greenhouses)")]))
for r in ok:
    if not r[2]:
        print(",".join([q(r[0]), q(r[1]), q("")]))
        continue
    first = 1
    for g in r[2]:
        if first:
            print(",".join([q(r[0]), q(r[1]), q(g)]))
            first = 0
        else:
            print(",".join([q(""), q(""), q(g)]))
print("----- CSV END -----")
print("Done -- read-only.")
