"""Missing work > Waiting for approval: the farm buttons carry each farm's
waiting count, 0 in green when nothing waits -- as To clear does (2026-12-02).

    PYTHONPATH=. ~/frappe-v16-bench/env/bin/python -m unittest \\
        work_management.tests.test_missing_work_waiting_counts -v
"""

import inspect
import unittest
from pathlib import Path
from unittest import mock

from work_management import missing_work

JS = (Path(__file__).resolve().parents[1] / "public" / "js" / "work-actuals.js").read_text()


class WaitingCounts(unittest.TestCase):
	def test_every_farm_listed_zero_when_nothing_waits(self):
		with mock.patch.object(missing_work, "frappe") as fr:
			db = fr.db
			db.sql.return_value = [("Endebess", 3)]
			self.assertEqual(missing_work.waiting_counts(["Endebess", "Vale"]), {"Endebess": 3, "Vale": 0})

	def test_no_farms_no_query(self):
		with mock.patch.object(missing_work, "frappe") as fr:
			db = fr.db
			self.assertEqual(missing_work.waiting_counts([]), {})
			db.sql.assert_not_called()

	def test_counts_work_rows_and_pending_reasons(self):
		src = inspect.getsource(missing_work.waiting_counts)
		self.assertIn("missing_work_fix = 1", src)
		self.assertIn("Work Missing Day Excuse", src)
		self.assertIn("LIKE 'Pending%%'", src)

	def test_mw_waiting_returns_them(self):
		src = inspect.getsource(missing_work.wm_missing_work)
		self.assertIn('out["farm_counts"] = waiting_counts(farms)', src)

	def test_buttons_show_counts_in_the_waiting_view(self):
		self.assertIn("mwFarmButtons(w.farms||(MW.data&&MW.data.farms)||[], w.farm_counts||{});", JS)
		self.assertNotIn("(MW.view===\"wait\"?'':' <b class=", JS)


if __name__ == "__main__":
	unittest.main()
