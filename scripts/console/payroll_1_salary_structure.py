# READ-ONLY. Item 1: the salary structure(s) task workers were paid on for
# November 2026 (21 Oct -> 20 Nov), every component and its formula.
# Paste into System Console on live. Writes nothing.
# Saved in work_management/scripts/console/payroll_1_salary_structure.py.

P_FROM = "2026-10-21"
P_TO = "2026-11-20"

# ---- task workers, as Work Management Settings defines them ----
def tw_values(child, cfield, box):
    vals = []
    if frappe.db.exists("DocType", child):
        for r in frappe.get_all(child, filters={"parenttype": "Work Management Settings"}, fields=[cfield]):
            v = str(r.get(cfield) or "").strip()
            if v:
                vals.append(v)
    if not vals:
        raw = str(frappe.db.get_single_value("Work Management Settings", box) or "")
        for v in raw.replace("\r", "\n").replace("\n", ",").split(","):
            if v.strip():
                vals.append(v.strip())
    return vals

meta = frappe.get_meta("Employee")
tw_filters = []
for src in [["employment_type", "Work Management Payable Employment Type", "employment_type", "tw_employment_types"],
            ["designation", "Work Management Payable Designation", "designation", "tw_designations"],
            ["custom_category", "Work Management Payable Category", "category", "tw_categories"]]:
    if meta.get_field(src[0]):
        vals = tw_values(src[1], src[2], src[3])
        if vals:
            tw_filters.append([src[0], vals])
print("Task-worker definition: " + str(tw_filters))

task_workers = {}
for f in tw_filters:
    for e in frappe.get_all("Employee", filters={f[0]: ["in", f[1]]}, fields=["name"], limit_page_length=0):
        task_workers[e.name] = 1
print("Task workers on the master: " + str(len(task_workers)))

slips = frappe.get_all("Salary Slip",
    filters={"start_date": ["<=", P_TO], "end_date": [">=", P_FROM], "docstatus": ["<", 2]},
    fields=["name", "employee", "salary_structure", "start_date", "end_date", "posting_date",
            "docstatus", "payment_days", "total_working_days", "gross_pay"],
    limit_page_length=0)
slips = [s for s in slips if s.employee in task_workers]
print("Task-worker slips covering the window: " + str(len(slips)))

by_structure = {}
for s in slips:
    k = str(s.salary_structure)
    by_structure[k] = by_structure.get(k, 0) + 1
    if by_structure[k] == 1:
        print("  sample " + k + ": " + s.name + " " + str(s.start_date) + " -> " + str(s.end_date)
              + " posting " + str(s.posting_date) + " docstatus " + str(s.docstatus)
              + " payment_days " + str(s.payment_days) + "/" + str(s.total_working_days))

for ss in by_structure:
    print("")
    print("=" * 90)
    print("SALARY STRUCTURE " + ss + "  (" + str(by_structure[ss]) + " task-worker slips)")
    st = frappe.db.get_value("Salary Structure", ss,
        ["payroll_frequency", "docstatus", "is_active", "salary_slip_based_on_timesheet"], as_dict=True)
    print("  " + str(st))
    for d in frappe.get_all("Salary Detail",
            filters={"parenttype": "Salary Structure", "parent": ss},
            fields=["parentfield", "idx", "salary_component", "abbr", "amount", "amount_based_on_formula",
                    "formula", "condition", "depends_on_payment_days", "statistical_component",
                    "do_not_include_in_total"],
            order_by="parentfield, idx"):
        print("  [" + d.parentfield + " " + str(d.idx) + "] " + str(d.salary_component) + " (" + str(d.abbr) + ")"
              + " amount=" + str(d.amount) + " by_formula=" + str(d.amount_based_on_formula)
              + " payment_days=" + str(d.depends_on_payment_days)
              + " statistical=" + str(d.statistical_component)
              + " not_in_total=" + str(d.do_not_include_in_total))
        if d.condition:
            print("      condition: " + str(d.condition))
        if d.formula:
            print("      formula:   " + str(d.formula))

# the components' own masters (a component can carry its own formula)
print("")
print("=" * 90)
print("COMPONENT MASTERS used on these slips")
comps = {}
for d in frappe.get_all("Salary Detail",
        filters={"parenttype": "Salary Slip", "parent": ["in", [s.name for s in slips] or [""]]},
        fields=["salary_component"], limit_page_length=0):
    comps[d.salary_component] = 1
for c in comps:
    m = frappe.db.get_value("Salary Component", c,
        ["salary_component_abbr", "type", "depends_on_payment_days", "amount_based_on_formula",
         "formula", "condition", "description"], as_dict=True) or {}
    print("  " + c + ": " + str(m))

# Payroll Settings that change how Sundays/holidays enter payment days
print("")
print("PAYROLL SETTINGS")
for f in ["payroll_based_on", "include_holidays_in_total_working_days",
          "consider_marked_attendance_on_holidays", "consider_unmarked_attendance_as",
          "max_working_hours_against_timesheet", "daily_wages_fraction_for_half_day"]:
    print("  " + f + " = " + str(frappe.db.get_single_value("Payroll Settings", f)))

# Custom fields the formulas might read (custom_basic_pay & co.)
print("")
print("EMPLOYEE / SLIP CUSTOM FIELDS that look pay-related")
for cf in frappe.get_all("Custom Field", filters={"dt": ["in", ["Employee", "Salary Slip", "Salary Structure Assignment"]]},
        fields=["dt", "fieldname", "fieldtype", "label"]):
    n = (cf.fieldname or "").lower()
    hit = 0
    for word in ["pay", "sunday", "off", "holiday", "bonus", "basic", "rate", "wage", "allow", "daily"]:
        if word in n:
            hit = 1
    if hit:
        print("  " + cf.dt + "." + cf.fieldname + " (" + str(cf.fieldtype) + ") " + str(cf.label))

# The daily wage the structure multiplies by payment_days, per task worker on a slip
print("")
print("DAILY WAGE / ACTING ALLOWANCE / BASIC PAY on the slipped task workers (first 15)")
fields = ["name", "employee_name"]
for f in ["custom_daily_wage", "custom_acting_alllowance", "custom_basic_pay", "custom_basic_pay_week"]:
    if meta.get_field(f):
        fields.append(f)
for e in frappe.get_all("Employee", filters={"name": ["in", [s.employee for s in slips] or [""]]},
                        fields=fields, limit_page_length=15):
    print("  " + str(e))
