# READ-ONLY. Item 4: what Yvonne holds, and what the feed button requires.
# Paste into System Console on live. Writes nothing.
# Saved in work_management/scripts/console/payroll_3_feed_access.py.

USER = "yvonne@alturablooms.ke"
COMPARE = "ivy@upande.com"
S = "Work Management Settings"

caps = {}
for r in frappe.get_all("Work Management Capability", filters={"parenttype": S},
                        fields=["capability", "role", "idx"], order_by="idx"):
    caps.setdefault(r.capability, []).append(r.role)

def show(user):
    u = frappe.db.get_value("User", user, ["name", "enabled", "user_type", "last_login", "last_active"], as_dict=True)
    print("=" * 80)
    print(user + ": " + str(u))
    if not u:
        return
    roles = frappe.get_all("Has Role", filters={"parent": user, "parenttype": "User"}, pluck="role")
    print("  roles: " + ", ".join(sorted(roles)))
    print("  System Manager: " + str("System Manager" in roles))
    for cap in caps:
        held = [r for r in caps[cap] if r in roles]
        print("  capability '" + cap + "': " + ("YES via " + ", ".join(held) if held else
              ("YES (System Manager)" if "System Manager" in roles else "no")) + "   [granted to " + ", ".join(caps[cap]) + "]")
    emp = frappe.db.get_value("Employee", {"user_id": user}, ["name", "employee_name", "designation", "status"], as_dict=True)
    print("  employee: " + str(emp))
    perms = frappe.get_all("User Permission", filters={"user": user}, fields=["allow", "for_value", "apply_to_all_doctypes"])
    print("  user permissions: " + str(len(perms)) + " " + str(perms[:10]))

show(USER)
show(COMPARE)

print("=" * 80)
print("WHAT THE FEED BUTTON NEEDS (as coded on altura)")
print("  payment_mode = " + str(frappe.db.get_single_value(S, "payment_mode")) + "   (must be 'Payroll feed')")
print("  pay_frequency = " + str(frappe.db.get_single_value(S, "pay_frequency"))
      + "   -> button label 'Feed month to payroll' when Monthly, 'Feed week to payroll' when Weekly")
print("  pay_month_start_day = " + str(frappe.db.get_single_value(S, "pay_month_start_day")))
print("  Employee.custom_basic_pay exists: " + str(bool(frappe.get_meta("Employee").get_field("custom_basic_pay"))))
print("  off-day bonus on / amount: " + str(frappe.db.get_single_value(S, "pay_weekly_off_on_full_attendance"))
      + " / " + str(frappe.db.get_single_value(S, "weekly_off_bonus_amount")))
print("  period must be closed: November 2026 (21 Oct -> 20 Nov) closed on 2026-11-20; today " + frappe.utils.today())
print("  capability 'Feed payroll' (Settings > Capabilities) -- checked by the preview (button")
print("  disabled with the reason) and by the write. Without a row it falls back to System Manager.")
print("  Granted on this site to: " + str(caps.get("Feed payroll") or "NO ROW YET (System Manager only; older app version had no check at all)"))

# who has fed so far, so the 'ungranted' assumption can be checked
fed = frappe.get_all("Work Management Payment", filters={"payment_kind": "Payroll Feed"},
                     fields=["name", "owner", "period_from", "period_to", "workflow_state", "creation"],
                     order_by="creation desc", limit_page_length=10)
print("Most recent payroll-feed runs: " + str(len(fed)))
for f in fed:
    print("  " + f.name + " " + str(f.period_from) + "->" + str(f.period_to) + " " + str(f.workflow_state)
          + " by " + str(f.owner) + " " + str(f.creation)[:16])
