# READ-ONLY. Pay month salary slips vs what Work Management would pay.
# Paste into System Console on live. Writes nothing (SELECTs and get_all only).
# Saved in work_management/scripts/console/payroll_2_reconcile.py.
#
# Compares each task worker's slip BASIC SALARY with the WM total for the month:
#   WM total = confirmed payroll-counted actuals in the month + the off-day bonus.
# The bonus is the rule the app applies (api/payroll.py week_bonus, Dec 2026):
#   flat amount from Settings per pay week whose last day is in the month, paid
#   when every REQUIRED day was Present / Work From Home. Required = not the
#   weekly off, not a public holiday, and between date_of_joining and
#   relieving_date (both inclusive). A week with no required day pays nothing.
#   KEEP THIS IN STEP WITH work_management/pay_week.py required_days().
#
# Overtime, Acting Allowance and Wage Refund are listed apart: WM does not model
# them, so they are never part of the gap.
#
# The slip side (structure "AB Casual"): Basic = daily wage x payment days, with
# Payroll Settings paying every holiday-list day (rest days AND public holidays)
# and counting unmarked days as present. Only Absent, Half Day (half) and
# leave-without-pay reduce it, and only days inside the employment are paid.
#
# Each worker's gap (slip Basic - WM total) is split into:
#   (a) joining / relieving date: weeks or days the employment dates touch
#   (b) rest-day rate: the slip pays a daily wage for the rest day, WM pays the
#       flat bonus. INFORMATIONAL: the client chose the flat amount.
#   (c) absence week: the bonus was forfeited by rule, the slip paid the rest day
#   (d) the slip paid a day with no WM actuals (dates + attendance listed)
#   (e) rate on worked days: daily wage vs WM actuals where both paid, and WM
#       actuals on days the slip did not pay
#   unexplained = gap - (a..e): where the slip's payment days differ from the
#       model above (check payment_days on the slip)

DRY_RUN = True            # read-only either way: this script never writes
P_FROM = "2026-10-21"
P_TO = "2026-11-20"
SHOW_LIMIT = 400          # max workers printed in the per-worker section
D_LIST_LIMIT = 31         # max (d) dates printed per worker (a month: all of them)
PRESENT = ["Present", "Work From Home"]

gd = frappe.utils.getdate
ad = frappe.utils.add_days
flt = frappe.utils.flt

def money(v):
    return str(flt(v, 2))

def short(d):
    return str(d)[5:10]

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
week_of_day = {}
for w in weeks:
    for i in range(week_len):
        week_of_day[str(gd(ad(w[0], i)))] = str(w[0])
month_days = []
d = gd(P_FROM)
while d <= gd(P_TO):
    month_days.append(str(d))
    d = gd(ad(d, 1))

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
    fields=["name", "employee", "employee_name", "start_date", "end_date", "docstatus",
            "payment_days", "total_working_days", "salary_structure"],
    limit_page_length=0)
slips = [s for s in slips if s.employee in tw]
slip_of = {}
for s in slips:
    slip_of.setdefault(s.employee, []).append(s)
odd = [s for s in slips if str(s.start_date) != P_FROM or str(s.end_date) != P_TO]
print("Task-worker slips: " + str(len(slips)) + " for " + str(len(slip_of)) + " workers; "
      + str(len([s for s in slips if s.docstatus == 0])) + " draft, "
      + str(len([s for s in slips if s.docstatus == 1])) + " submitted; "
      + str(len(odd)) + " with a period other than " + P_FROM + "->" + P_TO)
for s in odd[:10]:
    print("   odd period: " + s.name + " " + s.employee + " " + str(s.start_date) + "->" + str(s.end_date))

def kind_of(abbr, comp):
    a = str(abbr or "").strip().lower()
    c = str(comp or "").strip().lower()
    if a == "bs" or c == "basic salary" or c == "basic":
        return "basic"
    if a in ["ot15", "ot20", "ot"] or "overtime" in c:
        return "Overtime"
    if a in ["actalw"] or "acting" in c:
        return "Acting Allowance"
    if a in ["wre"] or "wage refund" in c or "refund" in c:
        return "Wage Refund"
    return None

emp_of_slip = {}
for s in slips:
    emp_of_slip[s.name] = s.employee
basic = {}
extra = {}        # employee -> {kind: amount}
extra_tot = {}
other_comp = {}
for r in frappe.db.sql("""
        SELECT parent, salary_component, IFNULL(abbr,'') abbr, amount
        FROM `tabSalary Detail`
        WHERE parenttype='Salary Slip' AND parentfield='earnings' AND parent IN %(p)s""",
        {"p": [s.name for s in slips] or [""]}, as_dict=True):
    e = emp_of_slip[r.parent]
    k = kind_of(r.abbr, r.salary_component)
    if k == "basic":
        basic[e] = basic.get(e, 0) + flt(r.amount)
    elif k:
        extra.setdefault(e, {})
        extra[e][k] = extra[e].get(k, 0) + flt(r.amount)
        extra_tot[k] = extra_tot.get(k, 0) + flt(r.amount)
    else:
        other_comp[r.salary_component] = other_comp.get(r.salary_component, 0) + flt(r.amount)
if other_comp:
    print("Other earnings on the slips (not compared, not in the gap): "
          + ", ".join([k + "=" + money(other_comp[k]) for k in sorted(other_comp)]))

# ---------------------------------------------------------------- WM actuals per day
wm_day = {}       # employee -> {date: amount}
wm_taken = {}
for r in frappe.db.sql("""
        SELECT we.employee e, we.work_date d, SUM(we.amount) amt,
               SUM(CASE WHEN IFNULL(we.paid,0)=1 OR IFNULL(we.payment_ref,'')!='' THEN we.amount ELSE 0 END) taken
        FROM `tabWork Actuals Employee` we
        INNER JOIN `tabWork Management Actuals` ac ON we.parent = ac.name
        WHERE ac.workflow_state='CONFIRMED' AND IFNULL(we.count_in_payroll,0)=1 AND we.amount>0
          AND we.work_date BETWEEN %(a)s AND %(b)s
        GROUP BY we.employee, we.work_date""", {"a": P_FROM, "b": P_TO}, as_dict=True):
    if r.e in tw:
        wm_day.setdefault(r.e, {})
        wm_day[r.e][str(r.d)] = flt(r.amt)
        wm_taken[r.e] = wm_taken.get(r.e, 0) + flt(r.taken)
taken_total = sum([wm_taken[k] for k in wm_taken])
if taken_total:
    print("NOTE: " + money(taken_total) + " of the month's WM actuals is already on a payment run / paid; "
          "it is still counted as WM pay here (it is the month's work either way).")

workers = {}
for k in slip_of:
    workers[k] = 1
for k in wm_day:
    workers[k] = 1
wlist = sorted(list(workers.keys()))

emp = {}
emp_fields = ["name", "employee_name", "holiday_list", "date_of_joining", "relieving_date"]
has_wage = 1 if meta.get_field("custom_daily_wage") else 0
if has_wage:
    emp_fields.append("custom_daily_wage")
for r in frappe.get_all("Employee", filters={"name": ["in", wlist or [""]]}, fields=emp_fields, limit_page_length=0):
    emp[r.name] = r

# ---------------------------------------------------------------- attendance, leave, holiday lists
lwp = {}
for r in frappe.get_all("Leave Type", filters={"is_lwp": 1}, fields=["name"]):
    lwp[r.name] = 1
att = {}
for r in frappe.db.sql("""
        SELECT employee e, attendance_date d, status s, IFNULL(leave_type,'') lt, docstatus ds
        FROM `tabAttendance`
        WHERE docstatus < 2 AND attendance_date BETWEEN %(a)s AND %(b)s AND employee IN %(w)s
        ORDER BY docstatus DESC""",
        {"a": str(first_day), "b": P_TO, "w": wlist or [""]}, as_dict=True):
    att.setdefault(r.e, {})
    if str(r.d) not in att[r.e]:
        att[r.e][str(r.d)] = {"s": r.s, "lt": r.lt}

hl_rows = {}
def holidays_of(hl):
    if hl not in hl_rows:
        hl_rows[hl] = {}
        for r in frappe.db.sql("""SELECT holiday_date d, IFNULL(weekly_off,0) wo FROM `tabHoliday`
                                  WHERE parent=%(p)s AND holiday_date BETWEEN %(a)s AND %(b)s""",
                               {"p": hl, "a": str(first_day), "b": str(gd(ad(P_TO, 7)))}, as_dict=True):
            hl_rows[hl][str(r.d)] = "rest" if frappe.utils.cint(r.wo) else "public"
    return hl_rows[hl]

def holiday_list_for(e, on):
    r = frappe.db.sql("""SELECT holiday_list FROM `tabHoliday List Assignment`
                         WHERE assigned_to=%(e)s AND docstatus=1 AND from_date<=%(d)s
                         ORDER BY from_date DESC, creation DESC LIMIT 1""", {"e": e, "d": str(on)})
    if r and r[0][0]:
        return r[0][0]
    return emp[e].holiday_list if e in emp else None

def employed(e, day):
    j = emp[e].date_of_joining if e in emp else None
    rl = emp[e].relieving_date if e in emp else None
    if j and gd(day) < gd(j):
        return 0
    if rl and gd(day) > gd(rl):
        return 0
    return 1

def status_word(e, day):
    a = att.get(e, {}).get(day)
    if not a:
        return "unmarked"
    return a["s"] + ((" " + a["lt"]) if a["lt"] else "")

def kind_of_day(e, day):
    """rest / public / work, on the list that applies to the day's week."""
    wk = week_of_day.get(day)
    on = gd(ad(wk, week_len - 1)) if wk else gd(day)
    hl = holiday_list_for(e, on)
    hol = holidays_of(hl) if hl else {}
    k = hol.get(day)
    if k:
        return k
    has_rest = 0
    for i in range(7):
        x = str(gd(ad(day, i - gd(day).weekday())))
        if hol.get(x) == "rest":
            has_rest = 1
    if not has_rest and gd(day).weekday() == 6:
        return "rest"          # Sunday assumed: no rest day on the list (the app flags this)
    return "work"

def week_verdict(e, w):
    """[bonus new rule, bonus old rule, required days, employment touched?, absent days]."""
    days = [str(gd(ad(w[0], i))) for i in range(week_len)]
    kinds = {}
    for x in days:
        kinds[x] = kind_of_day(e, x)
    work_all = [x for x in days if kinds[x] == "work"]
    work_new = [x for x in work_all if employed(e, x)]
    touched = 1 if len(work_new) != len(work_all) or [x for x in days if not employed(e, x)] else 0
    mine = att.get(e, {})
    miss_new = [x for x in work_new if (mine.get(x) or {}).get("s") not in PRESENT]
    miss_old = [x for x in work_all if (mine.get(x) or {}).get("s") not in PRESENT]
    b_new = bonus_amt if (bonus_on and work_new and not miss_new) else 0
    b_old = bonus_amt if (bonus_on and work_all and not miss_old) else 0
    return [b_new, b_old, work_new, touched, miss_new, kinds]

# ---------------------------------------------------------------- per worker
CLASSES = ["a", "b", "c", "d", "e"]
LABEL = {"a": "(a) joining / relieving date",
         "b": "(b) rest-day rate (info: flat bonus is the client's choice)",
         "c": "(c) absence week (bonus forfeited, slip paid the rest day)",
         "d": "(d) slip paid a day with no WM actuals",
         "e": "(e) rate on worked days (daily wage vs WM actuals)"}
results = []
for e in wlist:
    ss = slip_of.get(e, [])
    bs = flt(basic.get(e, 0))
    pdays = sum([flt(s.payment_days) for s in ss])
    wage = flt(emp[e].custom_daily_wage) if (has_wage and e in emp) else 0
    wage_src = "custom_daily_wage"
    if not wage and pdays:
        wage = flt(bs / pdays, 2)
        wage_src = "basic / payment_days"
    days_wm = wm_day.get(e, {})
    actuals = sum([days_wm[k] for k in days_wm])
    cls = {"a": 0, "b": 0, "c": 0, "d": 0, "e": 0}
    d_list = []
    notes = []
    bonus_new = 0
    bonus_old = 0
    model_days = 0
    kinds_all = {}
    for w in weeks:
        if not ss:
            # no slip: nothing to reconcile against. The bonus is still worked
            # out so the WM total is right; the gap is simply -WM total.
            bonus_new = bonus_new + week_verdict(e, w)[0]
            continue
        v = week_verdict(e, w)
        bonus_new = bonus_new + v[0]
        bonus_old = bonus_old + v[1]
        for x in v[5]:
            kinds_all[x] = v[5][x]
        rest_paid = [x for x in v[5] if v[5][x] == "rest" and x in month_days and employed(e, x)]
        delta = wage * len(rest_paid) - v[0]
        if v[3]:
            cls["a"] = cls["a"] + delta
            if v[0] != v[1]:
                notes.append(short(w[0]) + "->" + short(w[1]) + " bonus recovered by the joining/relieving fix")
        elif v[0] > 0:
            cls["b"] = cls["b"] + delta
        elif v[2]:
            cls["c"] = cls["c"] + delta
            notes.append(short(w[0]) + "->" + short(w[1]) + " forfeited: "
                         + ", ".join([short(x) + "=" + status_word(e, x) for x in v[4][:4]]))
        else:
            cls["b"] = cls["b"] + delta
    for x in (month_days if ss else []):
        k = kinds_all.get(x) or kind_of_day(e, x)
        if k == "rest":
            if employed(e, x):
                model_days = model_days + 1
            if days_wm.get(x):
                cls["e"] = cls["e"] - days_wm[x]          # worked the rest day: WM actuals on top
            continue
        if not employed(e, x):
            if days_wm.get(x):
                cls["a"] = cls["a"] - days_wm[x]
            continue
        frac = 1
        if k != "public":
            a = att.get(e, {}).get(x)
            if a and a["s"] == "Absent":
                frac = 0
            elif a and a["s"] == "Half Day":
                frac = 0.5
            elif a and a["s"] == "On Leave" and lwp.get(a["lt"]):
                frac = 0
        model_days = model_days + frac
        got = days_wm.get(x, 0)
        if frac and not got:
            cls["d"] = cls["d"] + wage * frac
            d_list.append(short(x) + " " + ("public holiday" if k == "public" else status_word(e, x))
                          + (" (half)" if frac == 0.5 else ""))
        else:
            cls["e"] = cls["e"] + wage * frac - got
    wm_total = actuals + bonus_new
    gap = flt(bs - wm_total, 2)
    explained = sum([cls[k] for k in CLASSES]) if ss else gap
    name = (ss[0].employee_name if ss else None) or (emp[e].employee_name if e in emp else e)
    results.append({"e": e, "name": name, "slips": ss, "bs": bs, "pdays": pdays, "model_days": model_days,
                    "wage": wage, "wage_src": wage_src, "act": actuals, "bnew": bonus_new, "bold": bonus_old,
                    "wm": wm_total, "gap": gap, "cls": cls, "rest": flt(gap - explained, 2),
                    "d_list": d_list, "notes": notes, "extra": extra.get(e, {}),
                    "joined": emp[e].date_of_joining if e in emp else None,
                    "relieved": emp[e].relieving_date if e in emp else None})
results = sorted(results, key=lambda r: -abs(r["gap"]))

print("")
print("=" * 120)
print("PER WORKER (largest gap first). gap = slip Basic Salary - WM total (actuals + bonus, new rule)")
print("=" * 120)
shown = 0
for r in results:
    if shown >= SHOW_LIMIT:
        break
    shown = shown + 1
    print(r["e"] + " " + str(r["name"])
          + (" joined " + str(r["joined"]) if r["joined"] and str(r["joined"]) >= str(first_day) else "")
          + (" relieved " + str(r["relieved"]) if r["relieved"] else ""))
    print("   slip  " + (", ".join([s.name + ("(draft)" if s.docstatus == 0 else "") for s in r["slips"]]) or "NO SLIP")
          + " | Basic=" + money(r["bs"]) + " payment_days=" + str(r["pdays"])
          + " (model " + str(r["model_days"]) + ") wage=" + money(r["wage"]) + " [" + r["wage_src"] + "]")
    if r["extra"]:
        print("   not modelled by WM: " + ", ".join([k + "=" + money(r["extra"][k]) for k in sorted(r["extra"])]))
    print("   WM    actuals=" + money(r["act"]) + " bonus=" + money(r["bnew"])
          + (" (old rule " + money(r["bold"]) + ")" if r["bold"] != r["bnew"] else "")
          + " total=" + money(r["wm"]))
    print("   GAP   " + money(r["gap"]) + ("  (match)" if abs(r["gap"]) < 1 else "")
          + "  = " + "  ".join([k + ":" + money(r["cls"][k]) for k in CLASSES if abs(r["cls"][k]) >= 0.01])
          + ("  unexplained:" + money(r["rest"]) if abs(r["rest"]) >= 1 else ""))
    if r["d_list"]:
        print("   (d) slip-paid days with no WM actuals: " + ", ".join(r["d_list"][:D_LIST_LIMIT])
              + (" ... +" + str(len(r["d_list"]) - D_LIST_LIMIT) + " more" if len(r["d_list"]) > D_LIST_LIMIT else ""))
    if r["notes"]:
        print("   weeks: " + "; ".join(r["notes"]))

# ---------------------------------------------------------------- summary
print("")
print("=" * 120)
print("SUMMARY " + P_FROM + " -> " + P_TO + "   (" + str(len(results)) + " workers)")
print("=" * 120)
t_bs = sum([r["bs"] for r in results])
t_act = sum([r["act"] for r in results])
t_bnew = sum([r["bnew"] for r in results])
t_bold = sum([r["bold"] for r in results])
print("Slip Basic Salary      " + money(t_bs))
print("WM actuals             " + money(t_act))
print("WM bonus (new rule)    " + money(t_bnew) + "   (" + str(int(t_bnew / bonus_amt) if bonus_amt else 0) + " bonuses)")
print("   old rule would pay  " + money(t_bold) + "   -> joining/relieving fix adds " + money(t_bnew - t_bold))
print("WM total               " + money(t_act + t_bnew))
print("Gap (Basic - WM)       " + money(t_bs - t_act - t_bnew))
print("")
print("Gap by class:")
for k in CLASSES:
    hit = [r for r in results if abs(r["cls"][k]) >= 0.01]
    print("   " + LABEL[k].ljust(64) + money(sum([r["cls"][k] for r in results])).rjust(14)
          + "   " + str(len(hit)) + " workers")
unx = [r for r in results if abs(r["rest"]) >= 1]
print("   " + "unexplained (slip payment_days differ from the model)".ljust(64)
      + money(sum([r["rest"] for r in results])).rjust(14) + "   " + str(len(unx)) + " workers")
print("")
print("Not modelled by WM (listed, never in the gap):")
for k in ["Overtime", "Acting Allowance", "Wage Refund"]:
    hit = [r for r in results if r["extra"].get(k)]
    print("   " + k.ljust(20) + money(extra_tot.get(k, 0)).rjust(14) + "   " + str(len(hit)) + " workers")
print("")
match = [r for r in results if abs(r["gap"]) < 1]
print("Match to the shilling: " + str(len(match)) + " of " + str(len(results)))
print("   slip but no WM actuals: " + str(len([r for r in results if r["slips"] and not r["act"]])))
print("   WM actuals but no slip: " + str(len([r for r in results if r["act"] and not r["slips"]])))
print("   wage from basic/payment_days (no custom_daily_wage): " + str(len([r for r in results if r["wage_src"] != "custom_daily_wage"])))
print("Done -- read-only.")
