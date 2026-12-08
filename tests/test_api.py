"""Flask API 测试（使用临时 SQLite，不依赖外部服务）。

运行：PYTHONPATH=/tmp/pylibs:/workspace python3 -m unittest tests.test_api -v
"""

import os
import tempfile
import unittest
from pathlib import Path

_TMP_DB = Path(tempfile.mkdtemp(prefix="tape-api-test-")) / "test.db"
os.environ["TAPE_DB_PATH"] = str(_TMP_DB)

from app.server import app  # noqa: E402
from app import storage  # noqa: E402


def minimal_payload(**overrides):
    payload = {
        "columns": 20,
        "tracks": 1,
        "max_gap": 5,
        "existing_holes": [{"col": 6, "track": 1}],
        "phrases": [
            {"name": "A", "holes": [{"col": 1, "track": 1}]},
            {"name": "B", "holes": [{"col": 1, "track": 1}]},
        ],
    }
    payload.update(overrides)
    return payload


class ApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = app.test_client()

    def setUp(self):
        storage.clear_punches()

    def test_index_and_health(self):
        resp = self.client.get("/")
        self.assertEqual(resp.status_code, 200)
        self.assertIn("打孔纸带编曲工坊".encode(), resp.data)
        health = self.client.get("/api/health").get_json()
        self.assertTrue(health["ok"])
        self.assertEqual(health["punches"], 0)

    def test_arrange_seeds_existing_into_sqlite_and_returns_pending(self):
        resp = self.client.post("/api/arrange", json=minimal_payload())
        self.assertEqual(resp.status_code, 200, resp.data)
        data = resp.get_json()
        self.assertTrue(data["solvable"], data.get("reason"))
        self.assertEqual(data["span_columns"], 2)
        # 表单已有孔被幂等写入 SQLite
        state = self.client.get("/api/state").get_json()
        self.assertEqual(state["punches"], [[6, 1]])
        # 计划孔为列 6、7；列 6 已实打，待打只剩列 7
        self.assertEqual(data["planned_holes"], [[6, 1], [7, 1]])
        self.assertEqual(data["pending_holes"], [[7, 1]])
        self.assertEqual(data["pending_count"], 1)

    def test_click_punch_persists_then_rearrange_marks_it_done(self):
        self.client.post("/api/arrange", json=minimal_payload())
        # 点格补记待打格 (7,1)
        resp = self.client.post("/api/punches", json={"col": 7, "track": 1})
        self.assertEqual(resp.status_code, 200)
        self.assertIn([7, 1], resp.get_json()["punches"])
        # SQLite 落盘核对（新连接可见）
        self.assertIn((7, 1), {(r["col"], r["track"]) for r in storage.list_punches()})
        # 用全部实打孔重排
        resp = self.client.post("/api/arrange", json=minimal_payload())
        data = resp.get_json()
        self.assertTrue(data["solvable"], data.get("reason"))
        self.assertEqual(data["pending_holes"], [])
        self.assertEqual(data["actual_count"], 2)
        # 已被锚定的排法保持稳定
        self.assertEqual(
            [p["holes"][0]["col"] for p in data["placements"]], [6, 7]
        )

    def test_extra_punch_forces_reposition(self):
        self.client.post("/api/arrange", json=minimal_payload())
        # 补记一个初始排法之外的实打孔：1 基列 8
        self.client.post("/api/punches", json={"col": 8, "track": 1})
        data = self.client.post("/api/arrange", json=minimal_payload()).get_json()
        self.assertTrue(data["solvable"], data.get("reason"))
        self.assertEqual(data["span_columns"], 3)
        self.assertEqual(
            [p["holes"][0]["col"] for p in data["placements"]], [6, 8]
        )

    def test_unsat_keeps_punches_and_clears_pending(self):
        # 音轨 2 上的旧孔没有任何乐句使用
        payload = minimal_payload(
            tracks=2,
            existing_holes=[{"col": 5, "track": 2}],
            phrases=[
                {"name": "A", "holes": [{"col": 1, "track": 1}]},
            ],
        )
        resp = self.client.post("/api/arrange", json=payload)
        self.assertEqual(resp.status_code, 200)
        data = resp.get_json()
        self.assertFalse(data["solvable"])
        self.assertIn("音轨 2", data["reason"])
        self.assertEqual(data["pending_holes"], [])
        self.assertEqual(data["placements"], [])
        # 实打孔（含无解场景下写入的旧孔）保留
        state = self.client.get("/api/state").get_json()
        self.assertIn([5, 2], state["punches"])

    def test_validation_errors(self):
        bad = minimal_payload(columns=0)
        resp = self.client.post("/api/arrange", json=bad)
        self.assertEqual(resp.status_code, 400)
        self.assertFalse(resp.get_json()["ok"])

        too_many = minimal_payload(phrases=[{"name": "x", "holes": []} for _ in range(13)])
        resp = self.client.post("/api/arrange", json=too_many)
        self.assertEqual(resp.status_code, 400)

        bad_coord = minimal_payload(
            existing_holes=[{"col": 999, "track": 1}]
        )
        resp = self.client.post("/api/arrange", json=bad_coord)
        self.assertEqual(resp.status_code, 400)

    def test_delete_and_reset(self):
        self.client.post("/api/punches", json={"cells": [[1, 1], [2, 1]]})
        resp = self.client.delete("/api/punches", json={"col": 1, "track": 1})
        self.assertEqual(resp.get_json()["punches"], [[2, 1]])
        resp = self.client.post("/api/reset")
        self.assertEqual(resp.get_json()["punches"], [])
        self.assertEqual(storage.count_punches(), 0)

    def test_punch_range_validation(self):
        resp = self.client.post("/api/punches", json={"col": 501, "track": 1})
        self.assertEqual(resp.status_code, 400)
        resp = self.client.post("/api/punches", json={"col": 1, "track": 21})
        self.assertEqual(resp.status_code, 400)


if __name__ == "__main__":
    unittest.main(verbosity=2)
