import importlib.util
import sqlite3
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("dashboard", ROOT / "inventory-dashboard" / "dashboard.py")
dashboard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dashboard)
viewer = dashboard.ADMIN_VIEWER


class InventoryViewerTest(unittest.TestCase):
    def test_both_panels_route_slot_ledger_writes_to_main_panel(self):
        with tempfile.TemporaryDirectory() as directory:
            db_path = Path(directory) / "store.sqlite"
            with sqlite3.connect(db_path) as db:
                db.executescript("CREATE TABLE slot_ledger(slot); CREATE TABLE balances(amount); INSERT INTO balances VALUES(8);")
            handler = SimpleNamespace(db_path=db_path, server=SimpleNamespace(db_path=db_path),
                                      require_user=lambda **kw: True)
            actions = [
                ("/api/manage/adjust", viewer.ViewerHandler.api_manage_adjust, {"owner": "A", "item": "stone", "action": "add", "amount": 2}),
                ("/api/manage/transfer", viewer.ViewerHandler.api_manage_transfer, {"fromOwner": "A", "toOwner": "B", "item": "stone"}),
                ("/api/mismatches/transfer", viewer.ViewerHandler.api_mismatch_transfer, {"id": 1, "toOwner": "B"}),
            ]
            for route, action, payload in actions:
                handler.read_json_body = lambda: payload
                with self.assertRaisesRegex(ValueError, "主面板"):
                    action(handler, payload)
                with self.assertRaisesRegex(ValueError, "主面板"):
                    dashboard.DashboardHandler.admin_api_post(handler, "/admin" + route)
            self.assertIn("前往云仓主面板", dashboard.DashboardHandler.admin_html(handler))
            with sqlite3.connect(db_path) as db:
                self.assertEqual(db.execute("SELECT amount FROM balances").fetchone(), (8,))

if __name__ == "__main__":
    unittest.main()
