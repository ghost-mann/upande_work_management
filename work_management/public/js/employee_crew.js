// Employee form: greenhouse crews (work_management/crew.py).
//
// The two crew fields belong to task workers, and "task worker" is whatever Work
// Management Settings says (employment type, designation or category -- any one
// match). The rule is fetched once and evaluated here, so changing a designation
// shows or hides the fields straight away. A field that already holds a value is
// never hidden, whoever the employee is now.
(function () {
	var RULE = null;

	function isTaskWorker(frm) {
		if (!RULE) return true;
		var fields = Object.keys(RULE);
		if (!fields.length) return true; // nothing configured: hide nothing
		return fields.some(function (f) {
			return (RULE[f] || []).indexOf(frm.doc[f] || "") >= 0;
		});
	}

	function apply(frm) {
		var hasValues = !!frm.doc.custom_crew_group || (frm.doc.custom_crew_greenhouses || []).length > 0;
		var show = hasValues || isTaskWorker(frm);
		["custom_crew_group", "custom_crew_greenhouses"].forEach(function (f) {
			if (frm.fields_dict[f]) frm.toggle_display(f, show);
		});
	}

	function load(frm) {
		if (RULE) return apply(frm);
		frappe.call({ method: "work_management.crew.employee_crew_context", type: "GET" })
			.then(function (r) { RULE = (r.message && r.message.rule) || {}; apply(frm); })
			.catch(function () { RULE = {}; apply(frm); });
	}

	frappe.ui.form.on("Employee", {
		setup: function (frm) {
			if (!frm.fields_dict.custom_crew_greenhouses) return;
			frm.set_query("custom_crew_greenhouses", function () {
				return {
					query: "work_management.crew.greenhouse_search",
					filters: { farm: frm.doc.custom_farm || "" },
				};
			});
		},
		refresh: load,
		designation: apply,
		employment_type: apply,
		custom_category: apply,
		custom_crew_group: apply,
	});
})();
