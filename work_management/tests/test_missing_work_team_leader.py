"""2026-11-30, the user: a missing day says who supervised that activity -- the
plan's team leader, with a phone number -- so the clerk knows who to ask."""
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MW = (ROOT / "missing_work.py").read_text()
JS = (ROOT / "public" / "js" / "work-actuals.js").read_text()


class TestTeamLeaderOnMissingDay(unittest.TestCase):
	def test_crews_carry_the_leader_name_and_phone(self):
		self.assertIn("def leader_contacts(keys):", MW)
		body = MW[MW.index("def load("):MW.index("def find(")]
		self.assertIn("leader_contacts(", body)
		self.assertIn('r["tl_name"]', body)
		self.assertIn('r["tl_phone"]', body)

	def test_leader_found_by_login_or_employee_id(self):
		body = MW[MW.index("def leader_contacts"):]
		body = body[:body.index("\ndef ", 5)]
		self.assertIn("user_id IN %(k)s", body)
		self.assertIn("name IN %(k)s", body)
		self.assertIn("cell_number", body)

	def test_card_and_email_show_it(self):
		self.assertIn("Supervised by", JS)
		self.assertIn("c.tl_name", JS)
		self.assertIn("supervised by", MW)
