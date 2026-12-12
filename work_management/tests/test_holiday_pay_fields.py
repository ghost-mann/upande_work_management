"""Holiday pay: the worker-day fields and the Settings that switch it on.

    PYTHONPATH=. ~/frappe-v16-bench/env/bin/python -m unittest \
        work_management.tests.test_holiday_pay_fields -v
"""

import json
import os
import unittest

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DT = os.path.join(HERE, "work_management", "doctype")


def doctype(slug):
	with open(os.path.join(DT, slug, slug + ".json")) as handle:
		return json.load(handle)


def field(meta, name):
	for f in meta["fields"]:
		if f["fieldname"] == name:
			return f
	return None


STATUSES = ["", "Doubled", "No scan — not doubled", "HR approved double",
	"HR refused double", "Before start date"]


class TestWorkerDayFields(unittest.TestCase):
	def setUp(self):
		self.meta = doctype("work_actuals_employee")

	def test_types(self):
		for name, ftype in [("holiday_base", "Currency"), ("holiday_extra", "Currency"),
				("holiday_status", "Select"), ("holiday_name", "Data"),
				("holiday_decided_by", "Link"), ("holiday_decision_note", "Small Text"),
				("holiday_changed_at", "Datetime")]:
			f = field(self.meta, name)
			self.assertIsNotNone(f, name)
			self.assertEqual(f["fieldtype"], ftype, name)
			self.assertEqual(f.get("no_copy"), 1, name)
			self.assertIn(name, self.meta["field_order"])

	def test_read_only_ones(self):
		for name in ("holiday_base", "holiday_extra", "holiday_status", "holiday_name"):
			self.assertEqual(field(self.meta, name).get("read_only"), 1, name)

	def test_status_options(self):
		self.assertEqual(field(self.meta, "holiday_status")["options"], "\n".join(STATUSES))

	def test_decided_by_links_user(self):
		self.assertEqual(field(self.meta, "holiday_decided_by")["options"], "User")


class TestSettings(unittest.TestCase):
	def setUp(self):
		self.meta = doctype("work_management_settings")

	def test_fields(self):
		for name, ftype in [("holiday_double_pay", "Check"), ("holiday_pay_multiplier", "Float"),
				("holiday_pay_from", "Date"), ("national_holiday_list", "Link")]:
			f = field(self.meta, name)
			self.assertIsNotNone(f, name)
			self.assertEqual(f["fieldtype"], ftype, name)
			self.assertIn(name, self.meta["field_order"])
		self.assertEqual(field(self.meta, "national_holiday_list")["options"], "Holiday List")

	def test_defaults(self):
		self.assertEqual(field(self.meta, "holiday_pay_multiplier")["default"], "2")
		self.assertEqual(field(self.meta, "holiday_double_pay")["default"], "0")

	def test_section(self):
		order = self.meta["field_order"]
		sec = field(self.meta, "sb_holiday_pay")
		self.assertEqual(sec["fieldtype"], "Section Break")
		self.assertEqual(sec["label"], "Holiday pay")
		self.assertLess(order.index("sb_holiday_pay"), order.index("holiday_double_pay"))


if __name__ == "__main__":
	unittest.main()
