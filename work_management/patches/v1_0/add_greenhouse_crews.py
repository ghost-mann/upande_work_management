"""Greenhouse crews on a site that already exists (Dec 2026).

1. Employee.custom_crew_group and Employee.custom_crew_greenhouses, by way of
   create_core_custom_fields(), which runs in after_install and nowhere else and
   skips every field that already exists.
2. The four shipped crew groups, insert-if-missing: Greenhouse crew, and the
   cross-greenhouse General Maintenance, Fertigation, Spraying and Scouting. A
   patch, so a group HR deletes later is not put back on the next migrate.
3. The desk-made greenhouse values copied across: Employee.custom_greenhouse
   (Link -> Warehouse) and Employee.custom_greenhouses (Table) where they exist.
   Insert-only and logged; the old fields are not touched or hidden.

Every step is idempotent: re-running adds nothing.
"""

from work_management import crew
from work_management.install import create_core_custom_fields


def execute():
	create_core_custom_fields()
	crew.seed_groups()
	crew.migrate_old_greenhouses()
