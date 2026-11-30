# READ-ONLY. Item 2: November 2026 salary slips vs what Work Management would pay.
# Paste into System Console on live. Writes nothing (SELECTs and get_all only).
# Saved in work_management/scripts/console/payroll_2_reconcile.py.
#
#   bonus CURRENT = the rule on live: every non-rest day of the week must be
#                   attended, PUBLIC HOLIDAYS INCLUDED.
#   bonus FIXED   = proposed rule: same, but a public holiday is excused.
# Weeks = pay weeks that END inside the month (the month their rest day falls in).

P_FROM = "2026-10-21"
P_TO = "2026-11-20"
CHECK_DAY = "2026-10-30"
SHOW_LIMIT = 400          # max workers printed in the per-worker table
PRESENT = ["Present", "Work From Home"]

gd = frappe.utils.getdate
ad = frappe.utils.add_days
flt = frappe.utils.flt

def money(v):
    return str(flt(v, 2))

# ---------------------------------------------------------------- settings
S = "Work Management Settings"
bonus_on = frappe.utils.cint(frappe.db.get_single_value(S, "pay_weekly_off_on_full_attendance"))
bonus_amt = flt(frappe.db.get_single_value(S, "weekly_off_bonus_amount"))
WD = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
ws = frappe.db.get_single_value(S, "pay_week_starts_on") or "Monday"
we = frappe.db.get_single_value(S, "pay_week_ends_on") or "Sunday"
start_wd = WD.index(ws) if ws in WD else 0
end_wd = WD.index(we) if we in WD else 6
week_len = ((end_wd - start_wd) % 7) + 1
print("Settings: bonus_on=" + str(bonus_on) + " amount=" + money(bonus_amt) + " week " + ws + "->" + we
      + " pay_frequency=" + str(frappe.db.get_single_value(S, "pay_frequency"))
      + " month_start=" + str(frappe.db.get_single_value(S, "pay_month_start_day")))

weeks = []
d = gd(P_FROM)
while d <= gd(P_TO):
    if d.weekday() == end_wd:
        weeks.append([gd(ad(d, -(week_len - 1))), d])
    d = gd(ad(d, 1))
print("Bonus weeks closing in " + P_FROM + " -> " + P_TO + ": "
      + ", ".join([str(w[0]) + "->" + str(w[1]) for w in weeks]))
first_day = weeks[0][0] if weeks else gd(P_FROM)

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

meta = frappe.get_meta("Employee")
tw = {}
for src in [["employment_type", "Work Management Payable Employment Type", "employment_type", "tw_employment_types"],
            ["designation", "Work Management Payable Designation", "designation", "tw_designations"],
            ["custom_category", "Work Management Payable Category", "category", "tw_categories"]]:
    if meta.get_field(src[0]):
        vals = tw_values(src[1], src[2], src[3])
        if vals:
            for e in frappe.get_all("Employee", filters={src[0]: ["in", vals]}, fields=["name"], limit_page_length=0):
                tw[e.name] = 1
print("Task workers on the master: " + str(len(tw)))

# ---------------------------------------------------------------- salary slips
slips = frappe.get_all("Salary Slip",
    filters={"start_date": ["<=", P_TO], "end_date": [">=", P_FROM], "docstatus": ["<", 2]},
    fields=["name", "employee", "employee_name", "start_date", "end_date", "posting_date",
            "docstatus", "gross_pay", "net_pay", "payment_days", "total_working_days"],
    limit_page_length=0)
slips = [s for s in slips if s.employee in tw]
slip_of = {}
for s in slips:
    slip_of.setdefault(s.employee, []).append(s)
odd_periods = [s for s in slips if str(s.start_date) != P_FROM or str(s.end_date) != P_TO]
print("Task-worker slips: " + str(len(slips)) + " for " + str(len(slip_of)) + " workers; "
      + str(len([s for s in slips if s.docstatus == 0])) + " draft, "
      + str(len([s for s in slips if s.docstatus == 1])) + " submitted; "
      + str(len(odd_periods)) + " with a period other than " + P_FROM + "->" + P_TO)
for s in odd_periods[:10]:
    print("   odd period: " + s.name + " " + s.employee + " " + str(s.start_date) + "->" + str(s.end_date))

comp = {}          # employee -> {component: amount}
comp_tot = {}      # "earnings|X" -> total
comp_order = []
slip_names = [s.name for s in slips] or [""]
emp_of_slip = {}
for s in slips:
    emp_of_slip[s.name] = s.employee
for r in frappe.db.sql("""
        SELECT parent, parentfield, salary_component, amount, IFNULL(statistical_component,0) stat,
               IFNULL(do_not_include_in_total,0) nit
        FROM `tabSalary Detail`
        WHERE parenttype='Salary Slip' AND parent IN %(p)s
        ORDER BY parentfield, idx""", {"p": slip_names}, as_dict=True):
    key = r.parentfield + "|" + r.salary_component + ("" if not (r.stat or r.nit) else " (not in gross)")
    if key not in comp_tot:
        comp_tot[key] = 0
        comp_order.append(key)
    comp_tot[key] = comp_tot[key] + flt(r.amount)
    e = emp_of_slip[r.parent]
    comp.setdefault(e, {})
    comp[e][key] = comp[e].get(key, 0) + flt(r.amount)
print("")
print("Components found on the slips (total):")
for k in comp_order:
    print("   " + k + ": " + money(comp_tot[k]))
earn_keys = [k for k in comp_order if k.startswith("earnings|")]

# ---------------------------------------------------------------- WM actuals
WM_COND = ("ac.workflow_state='CONFIRMED' AND IFNULL(we.count_in_payroll,0)=1 AND we.amount>0 "
           "AND we.work_date BETWEEN %(a)s AND %(b)s")
wm = {}
for r in frappe.db.sql("""
        SELECT we.employee e, MAX(we.employee_name) n,
               SUM(CASE WHEN IFNULL(we.paid,0)=0 AND IFNULL(we.payment_ref,'')='' THEN we.amount ELSE 0 END) owed,
               SUM(CASE WHEN IFNULL(we.paid,0)=1 OR IFNULL(we.payment_ref,'')!='' THEN we.amount ELSE 0 END) taken,
               COUNT(DISTINCT we.work_date) days
        FROM `tabWork Actuals Employee` we
        INNER JOIN `tabWork Management Actuals` ac ON we.parent = ac.name
        WHERE """ + WM_COND + " GROUP BY we.employee",
        {"a": P_FROM, "b": P_TO}, as_dict=True):
    if r.e in tw:
        wm[r.e] = r
print("")
print("Workers with WM actuals in the window: " + str(len(wm)))
taken_total = sum([flt(wm[k].taken) for k in wm])
if taken_total:
    print("   NOTE: " + money(taken_total) + " of confirmed WM work in the window is already on a payment run / paid "
          "-- excluded from 'WM actuals' below, shown per worker as 'taken'.")

workers = {}
for k in slip_of:
    workers[k] = 1
for k in wm:
    workers[k] = 1
wlist = list(workers.keys())

# ---------------------------------------------------------------- attendance + holiday lists
att = {}
for r in frappe.db.sql("""
        SELECT employee e, attendance_date d, status s, IFNULL(leave_type,'') lt
        FROM `tabAttendance`
        WHERE docstatus=1 AND attendance_date BETWEEN %(a)s AND %(b)s AND employee IN %(w)s""",
        {"a": str(first_day), "b": P_TO, "w": wlist or [""]}, as_dict=True):
    att.setdefault(r.e, {})
    att[r.e][str(r.d)] = r.s + ((" " + r.lt) if r.lt else "")
# Draft attendance counts on live too (the app reads docstatus < 2): add it, flagged
draft_att = 0
for r in frappe.db.sql("""
        SELECT employee e, attendance_date d, status s FROM `tabAttendance`
        WHERE docstatus=0 AND attendance_date BETWEEN %(a)s AND %(b)s AND employee IN %(w)s""",
        {"a": str(first_day), "b": P_TO, "w": wlist or [""]}, as_dict=True):
    att.setdefault(r.e, {})
    if str(r.d) not in att[r.e]:
        att[r.e][str(r.d)] = r.s
        draft_att = draft_att + 1
if draft_att:
    print("   NOTE: " + str(draft_att) + " DRAFT attendance rows counted (the app counts docstatus<2).")

hl_rows = {}
def holidays_of(hl):
    if hl not in hl_rows:
        hl_rows[hl] = {}
        for r in frappe.db.sql("""SELECT holiday_date d, IFNULL(weekly_off,0) wo FROM `tabHoliday`
                                  WHERE parent=%(p)s AND holiday_date BETWEEN %(a)s AND %(b)s""",
                               {"p": hl, "a": str(first_day), "b": P_TO}, as_dict=True):
            hl_rows[hl][str(r.d)] = "rest" if frappe.utils.cint(r.wo) else "public"
    return hl_rows[hl]

emp_hl = {}
for r in frappe.get_all("Employee", filters={"name": ["in", wlist or [""]]}, fields=["name", "holiday_list"],
                        limit_page_length=0):
    emp_hl[r.name] = r.holiday_list
def holiday_list_for(e, on):
    r = frappe.db.sql("""SELECT holiday_list FROM `tabHoliday List Assignment`
                         WHERE assigned_to=%(e)s AND docstatus=1 AND from_date<=%(d)s
                         ORDER BY from_date DESC, creation DESC LIMIT 1""", {"e": e, "d": str(on)})
    if r and r[0][0]:
        return r[0][0]
    return emp_hl.get(e)

def bonus_for(e):
    cur = 0
    fix = 0
    notes = []
    for w in weeks:
        hl = holiday_list_for(e, w[1])
        hol = holidays_of(hl) if hl else {}
        days = [str(gd(ad(w[0], i))) for i in range(week_len)]
        rest = [x for x in days if hol.get(x) == "rest"]
        assumed = ""
        if not rest:
            rest = [x for x in days if gd(x).weekday() == 6]
            assumed = " [Sunday assumed: no rest day on list " + str(hl) + "]"
        public = [x for x in days if hol.get(x) == "public" and x not in rest]
        mine = att.get(e, {})
        work_cur = [x for x in days if x not in rest]
        work_fix = [x for x in work_cur if x not in public]
        miss_cur = [x for x in work_cur if (mine.get(x) or "").split(" ")[0] not in PRESENT]
        miss_fix = [x for x in work_fix if (mine.get(x) or "").split(" ")[0] not in PRESENT]
        if bonus_on and work_cur and not miss_cur:
            cur = cur + bonus_amt
        if bonus_on and work_fix and not miss_fix:
            fix = fix + bonus_amt
        if miss_fix:
            notes.append(str(w[0])[5:] + "->" + str(w[1])[5:] + " missed "
                         + ", ".join([x[5:] + "=" + (mine.get(x) or "none") for x in miss_fix]) + assumed)
        elif assumed:
            notes.append(str(w[0])[5:] + "->" + str(w[1])[5:] + assumed)
    return [cur, fix, notes]

# ---------------------------------------------------------------- per worker
results = []
for e in wlist:
    ss = slip_of.get(e, [])
    gross = sum([flt(s.gross_pay) for s in ss])
    b = bonus_for(e) if e in wm or ss else [0, 0, []]
    act = flt(wm[e].owed) if e in wm else 0
    name = (ss[0].employee_name if ss else None) or (wm[e].n if e in wm else e)
    results.append({"e": e, "name": name, "gross": gross, "slips": ss, "act": act,
                    "taken": flt(wm[e].taken) if e in wm else 0,
                    "days": frappe.utils.cint(wm[e].days) if e in wm else 0,
                    "bcur": b[0], "bfix": b[1], "notes": b[2],
                    "wm_cur": act + b[0], "wm_fix": act + b[1], "diff": flt(gross - act - b[1], 2)})
results = sorted(results, key=lambda r: -abs(r["diff"]))

print("")
print("=" * 120)
print("PER WORKER (largest difference first). diff = slip gross - WM(fixed). Components: " + " | ".join(
      [k.split("|")[1] for k in earn_keys]))
print("=" * 120)
shown = 0
for r in results:
    if shown >= SHOW_LIMIT:
        break
    shown = shown + 1
    c = comp.get(r["e"], {})
    print(r["e"] + " " + str(r["name"]))
    print("   slip  " + (", ".join([s.name + ("(draft)" if s.docstatus == 0 else "") for s in r["slips"]]) or "NO SLIP")
          + " | " + " | ".join([k.split("|")[1] + "=" + money(c.get(k, 0)) for k in earn_keys if c.get(k)])
          + " | gross=" + money(r["gross"]))
    print("   WM    actuals=" + money(r["act"]) + " (" + str(r["days"]) + " days)"
          + (" taken=" + money(r["taken"]) if r["taken"] else "")
          + " bonus_current=" + money(r["bcur"]) + " bonus_fixed=" + money(r["bfix"])
          + " total_current=" + money(r["wm_cur"]) + " total_fixed=" + money(r["wm_fix"]))
    print("   DIFF  " + money(r["diff"]) + ("" if abs(r["diff"]) >= 1 else "  (match)"))
    if r["notes"]:
        print("   bonus weeks lost (fixed rule): " + "; ".join(r["notes"]))

# ---------------------------------------------------------------- 30 Oct rows for workers that are off
off = [r for r in results if abs(r["diff"]) >= 1]
print("")
print("=" * 120)
print(CHECK_DAY + " DAY-ROWS for the " + str(len(off)) + " workers with a difference (every state, zeroed included)")
print("=" * 120)
off_emps = [r["e"] for r in off] or [""]
rows30 = frappe.db.sql("""
        SELECT we.name row, we.parent doc, ac.workflow_state st, ac.task, ac.farm, we.employee e,
               we.actual_quantity qty, we.amount amt, IFNULL(we.count_in_payroll,0) cip,
               IFNULL(we.paid,0) paid, IFNULL(we.payment_ref,'') pref, we.modified, we.modified_by
        FROM `tabWork Actuals Employee` we
        INNER JOIN `tabWork Management Actuals` ac ON we.parent = ac.name
        WHERE we.work_date = %(d)s AND we.employee IN %(w)s
        ORDER BY we.employee, we.parent""", {"d": CHECK_DAY, "w": off_emps}, as_dict=True)
by_e = {}
for x in rows30:
    by_e.setdefault(x.e, []).append(x)

ver_cache = {}
def history(doc, rowname):
    if doc not in ver_cache:
        ver_cache[doc] = frappe.get_all("Version",
            filters={"ref_doctype": "Work Management Actuals", "docname": doc},
            fields=["data", "owner", "creation"], order_by="creation asc", limit_page_length=0)
    out = []
    for v in ver_cache[doc]:
        data = json.loads(v.data or "{}") or {}
        for ch in (data.get("row_changed") or []):
            if len(ch) > 3 and ch[2] == rowname:
                for f in ch[3]:
                    if f[0] in ["actual_quantity", "amount", "count_in_payroll", "hours"]:
                        out.append(str(v.creation)[:16] + " " + str(v.owner) + ": " + f[0] + " "
                                   + str(f[1]) + " -> " + str(f[2]))
        for ad_ in (data.get("added") or []):
            if len(ad_) > 1 and isinstance(ad_[1], dict) and ad_[1].get("name") == rowname:
                out.append(str(v.creation)[:16] + " " + str(v.owner) + ": row added qty="
                           + str(ad_[1].get("actual_quantity")) + " amount=" + str(ad_[1].get("amount")))
    return out

for r in off:
    lst = by_e.get(r["e"], [])
    print(r["e"] + " " + str(r["name"]) + "  diff=" + money(r["diff"]) + "  (" + str(len(lst)) + " rows on " + CHECK_DAY + ")")
    for x in lst:
        print("   " + x.doc + " [" + str(x.st) + "] " + str(x.task) + " @" + str(x.farm)
              + " qty=" + str(x.qty) + " amount=" + money(x.amt) + " count_in_payroll=" + str(x.cip)
              + (" paid" if x.paid else "") + (" ref=" + x.pref if x.pref else "")
              + " modified " + str(x.modified)[:16] + " by " + str(x.modified_by))
        h = history(x.doc, x.row)
        if h:
            for line in h:
                print("        " + line)
        else:
            print("        (no Version history for this row)")

# ---------------------------------------------------------------- summary
print("")
print("=" * 120)
print("SUMMARY " + P_FROM + " -> " + P_TO)
print("=" * 120)
t_gross = sum([r["gross"] for r in results])
t_act = sum([r["act"] for r in results])
t_bcur = sum([r["bcur"] for r in results])
t_bfix = sum([r["bfix"] for r in results])
print("Slip gross            " + money(t_gross))
for k in earn_keys:
    print("   " + k.split("|")[1] + "  " + money(comp_tot[k]))
print("WM actuals            " + money(t_act))
print("WM bonus  current     " + money(t_bcur) + "   (" + str(int(t_bcur / bonus_amt) if bonus_amt else 0) + " bonuses)")
print("WM bonus  fixed       " + money(t_bfix) + "   (" + str(int(t_bfix / bonus_amt) if bonus_amt else 0) + " bonuses)")
print("WM total  current     " + money(t_act + t_bcur))
print("WM total  fixed       " + money(t_act + t_bfix))
print("Difference (fixed)    " + money(t_gross - t_act - t_bfix))
print("")
match = [r for r in results if abs(r["diff"]) < 1]
print("Workers compared: " + str(len(results)) + "   match to the shilling: " + str(len(match))
      + "   off: " + str(len(results) - len(match)))
print("   slip but no WM actuals: " + str(len([r for r in results if r["slips"] and not r["act"]])))
print("   WM actuals but no slip: " + str(len([r for r in results if r["act"] and not r["slips"]])))
buckets = [[1, 100], [100, 500], [500, 1000], [1000, 5000], [5000, 10000000]]
for b in buckets:
    pos = [r for r in results if b[0] <= r["diff"] < b[1]]
    neg = [r for r in results if b[0] <= -r["diff"] < b[1]]
    print("   |diff| " + str(b[0]) + "-" + (str(b[1]) if b[1] < 10000000 else "up") + ":  slip higher "
          + str(len(pos)) + " (" + money(sum([r["diff"] for r in pos])) + ")   WM higher "
          + str(len(neg)) + " (" + money(sum([r["diff"] for r in neg])) + ")")
# a difference that is an exact multiple of the bonus is a bonus-week disagreement
mult = [r for r in results if abs(r["diff"]) >= 1 and bonus_amt and abs(r["diff"] / bonus_amt - round(r["diff"] / bonus_amt)) < 0.001]
print("   off by an exact multiple of the bonus (" + money(bonus_amt) + "): " + str(len(mult)))
print("Done -- read-only.")
