"""合批写入（/api/batch-punches + storage.apply_cell_batch）测试。

覆盖题目要求的后端语义：
* 同一格在一批里只存最后状态（add/remove 任意顺序）；
* 整批一个事务：用 SQLite 触发器注入“某格写入失败”，断言整批回滚、
  同批其他格一格都不落库；
* API 层非法坐标/非法动作返回 400 且不写库；
* API 层事务内失败返回 500 + rolled_back=true，随后可重试成功；
* 用连接代理计数证明“一次连点合批 = 1 次事务、N 条写语句”。

运行（在仓库根目录）：
  /tmp/tape-venv/bin/python -m unittest tests.test_batching -v
"""

from __future__ import annotations

import os
import re
import sqlite3
import tempfile
import unittest
from pathlib import Path

# 仅用于在独立进程里直接导入 app；测试内还会逐用例把 storage.db_path
# 指向各自的临时库，避免与 tests.test_api 的环境变量相互干扰。
os.environ.setdefault(
    "TAPE_DB_PATH", str(Path(tempfile.mkdtemp(prefix="tape-batch-")) / "batch.db")
)

from app.server import app  # noqa: E402
from app import storage  # noqa: E402


class CountingConn:
    """包裹 sqlite3.Connection，统计写语句数与 commit/rollback 次数。"""

    def __init__(self, conn: sqlite3.Connection, stats: dict):
        object.__setattr__(self, "_conn", conn)
        object.__setattr__(self, "_stats", stats)

    def _note(self, sql: str) -> None:
        self._stats["sql"].append(sql)
        if re.match(r"\s*(INSERT|UPDATE|DELETE|REPLACE)\b", sql, re.IGNORECASE):
            self._stats["writes"] += 1

    def execute(self, sql, *args, **kwargs):
        self._note(sql if isinstance(sql, str) else "")
        return self._conn.execute(sql, *args, **kwargs)

    def executemany(self, sql, *args, **kwargs):
        self._note(sql if isinstance(sql, str) else "")
        return self._conn.executemany(sql, *args, **kwargs)

    def commit(self):
        self._stats["commits"] += 1
        return self._conn.commit()

    def rollback(self):
        self._stats["rollbacks"] += 1
        return self._conn.rollback()

    def close(self):
        return self._conn.close()

    def __setattr__(self, name, value):
        setattr(self._conn, name, value)

    def __getattr__(self, name):
        return getattr(self._conn, name)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc_type is None:
            self.commit()
        else:
            self.rollback()
        return False


class BatchStorageTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="tape-batch-test-"))
        self.db = self.tmp / "batch.db"
        self._orig_db_path = storage.db_path
        storage.db_path = lambda: self.db  # type: ignore[assignment]
        storage.init_db()

    def tearDown(self):
        storage.db_path = self._orig_db_path  # type: ignore[assignment]

    def _raw_conn(self) -> sqlite3.Connection:
        return sqlite3.connect(str(self.db))

    def _install_fail_trigger(self, col: int = 37, name: str = "trg_inject_fail") -> None:
        conn = self._raw_conn()
        try:
            conn.execute("DROP TRIGGER IF EXISTS " + name)
            conn.execute(
                f"CREATE TRIGGER {name} BEFORE INSERT ON punches "
                f"WHEN NEW.col = {int(col)} "
                "BEGIN SELECT RAISE(ABORT, 'injected batch failure'); END"
            )
            conn.commit()
        finally:
            conn.close()
        self.addCleanup(self._drop_trigger, name)

    def _drop_trigger(self, name: str) -> None:
        conn = self._raw_conn()
        try:
            conn.execute("DROP TRIGGER IF EXISTS " + name)
            conn.commit()
        finally:
            conn.close()

    def test_coalesces_same_cell_to_last_state(self):
        # 同格先补记、后删除 → 最终不存在；另一格先删（不存在）后补记 → 存在
        stats = storage.apply_cell_batch(
            [
                (5, 1, "add"),
                (5, 1, "remove"),
                (6, 2, "remove"),
                (6, 2, "add"),
                (7, 1, "add"),
                (7, 1, "add"),  # 重复 add 也算同格
            ]
        )
        self.assertEqual(stats, {"cells": 3, "adds": 2, "removes": 1})
        cells = {tuple(r) for r in storage.punch_cells()}
        self.assertEqual(cells, {(6, 2), (7, 1)})

    def test_mixed_batch_applies_final_states(self):
        storage.add_punches([(1, 1), (2, 1), (3, 1)], source="click")
        stats = storage.apply_cell_batch(
            [
                (1, 1, "remove"),  # 删已有的
                (2, 1, "add"),     # 已存在 → UPSERT，仍在
                (4, 1, "add"),     # 新补记
                (4, 1, "remove"),  # 同批又删 → 最终无
            ]
        )
        self.assertEqual(stats, {"cells": 3, "adds": 1, "removes": 2})
        cells = {tuple(r) for r in storage.punch_cells()}
        self.assertEqual(cells, {(2, 1), (3, 1)})

    def test_failure_mid_batch_rolls_back_entire_batch(self):
        self._install_fail_trigger(col=37)
        # 顺序：11 先插入成功（事务内）→ 37 触发 ABORT → 12 尚未执行
        with self.assertRaises(sqlite3.Error):
            storage.apply_cell_batch(
                [(11, 1, "add"), (37, 1, "add"), (12, 1, "add")]
            )
        cells = {tuple(r) for r in storage.punch_cells()}
        self.assertNotIn((11, 1), cells, "失败批中先成功的语句必须随整批回滚")
        self.assertNotIn((37, 1), cells)
        self.assertNotIn((12, 1), cells)

        # 去掉故障后同批重试成功（对应前端“留待重试”）
        self._drop_trigger("trg_inject_fail")
        stats = storage.apply_cell_batch(
            [(11, 1, "add"), (37, 1, "add"), (12, 1, "add")]
        )
        self.assertEqual(stats["adds"], 3)
        cells = {tuple(r) for r in storage.punch_cells()}
        self.assertEqual(cells, {(11, 1), (37, 1), (12, 1)})

    def test_burst_is_single_transaction_with_one_statement_per_cell(self):
        # 先建好 schema，再包装 connect 计数；12 个不同格的合批应走 1 个事务
        storage.init_db()
        counters: list[dict] = []
        orig_connect = storage.connect

        def counting_connect():
            conn = orig_connect()
            stats = {"sql": [], "writes": 0, "commits": 0, "rollbacks": 0}
            counters.append(stats)
            return CountingConn(conn, stats)

        storage.connect = counting_connect  # type: ignore[assignment]
        try:
            ops = [(c, 1, "add") for c in range(101, 113)]  # 12 连点 → 12 格
            stats = storage.apply_cell_batch(ops)
        finally:
            storage.connect = orig_connect  # type: ignore[assignment]

        self.assertEqual(stats["cells"], 12)
        data_conns = [s for s in counters if any("punches" in q and re.match(r"\s*INSERT", q, re.I) for q in s["sql"])]
        self.assertEqual(len(data_conns), 1, "合批数据应只经过一个连接/事务")
        self.assertEqual(data_conns[0]["writes"], 12)
        self.assertEqual(data_conns[0]["commits"], 1)
        self.assertEqual(data_conns[0]["rollbacks"], 0)
        cells = {tuple(r) for r in storage.punch_cells()}
        self.assertEqual(len(cells), 12)

    def test_failed_batch_connection_rolls_back_once(self):
        storage.init_db()
        self._install_fail_trigger(col=37, name="trg_count_fail")
        counters: list[dict] = []
        orig_connect = storage.connect

        def counting_connect():
            conn = orig_connect()
            stats = {"sql": [], "writes": 0, "commits": 0, "rollbacks": 0}
            counters.append(stats)
            return CountingConn(conn, stats)

        storage.connect = counting_connect  # type: ignore[assignment]
        try:
            with self.assertRaises(sqlite3.Error):
                storage.apply_cell_batch([(21, 1, "add"), (37, 1, "add"), (22, 1, "add")])
        finally:
            storage.connect = orig_connect  # type: ignore[assignment]

        data_conns = [s for s in counters if any(re.match(r"\s*INSERT", q, re.I) for q in s["sql"])]
        self.assertEqual(len(data_conns), 1)
        self.assertEqual(data_conns[0]["rollbacks"], 1)
        self.assertEqual(data_conns[0]["commits"], 0)
        cells = {tuple(r) for r in storage.punch_cells()}
        self.assertEqual(cells, set())


class BatchApiTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.client = app.test_client()

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="tape-batch-api-"))
        self.db = self.tmp / "api.db"
        self._orig_db_path = storage.db_path
        storage.db_path = lambda: self.db  # type: ignore[assignment]
        storage.init_db()

    def tearDown(self):
        storage.db_path = self._orig_db_path  # type: ignore[assignment]

    def _raw_conn(self) -> sqlite3.Connection:
        return sqlite3.connect(str(self.db))

    def _install_fail_trigger(self, col: int = 37) -> None:
        conn = self._raw_conn()
        try:
            conn.execute(
                "CREATE TRIGGER trg_api_fail BEFORE INSERT ON punches "
                f"WHEN NEW.col = {int(col)} "
                "BEGIN SELECT RAISE(ABORT, 'injected api batch failure'); END"
            )
            conn.commit()
        finally:
            conn.close()
        self.addCleanup(self._drop)

    def _drop(self):
        conn = self._raw_conn()
        try:
            conn.execute("DROP TRIGGER IF EXISTS trg_api_fail")
            conn.commit()
        finally:
            conn.close()

    def test_api_batch_success_and_returns_full_punches(self):
        resp = self.client.post(
            "/api/batch-punches",
            json={"ops": [
                {"col": 1, "track": 1, "action": "add"},
                [2, 1, "add"],
                {"col": 2, "track": 1, "action": "remove"},
                {"col": 3, "track": 2, "action": "remove"},
            ]},
        )
        self.assertEqual(resp.status_code, 200, resp.data)
        data = resp.get_json()
        self.assertTrue(data["ok"])
        self.assertEqual(data["batch"], {"cells": 3, "adds": 1, "removes": 2})
        self.assertEqual(data["punches"], [[1, 1]])

    def test_api_batch_validation_rejects_all_before_write(self):
        resp = self.client.post(
            "/api/batch-punches",
            json={"ops": [
                {"col": 5, "track": 1, "action": "add"},
                {"col": 999, "track": 1, "action": "add"},  # 越界
            ]},
        )
        self.assertEqual(resp.status_code, 400)
        self.assertFalse(resp.get_json()["ok"])
        self.assertEqual(storage.punch_cells(), [])

        resp = self.client.post(
            "/api/batch-punches", json={"ops": [{"col": 5, "track": 1, "action": "explode"}]}
        )
        self.assertEqual(resp.status_code, 400)

        resp = self.client.post("/api/batch-punches", json={"ops": []})
        self.assertEqual(resp.status_code, 400)

        resp = self.client.post("/api/batch-punches", json={})
        self.assertEqual(resp.status_code, 400)

    def test_api_batch_failure_rolls_back_and_can_retry(self):
        self._install_fail_trigger(col=37)
        resp = self.client.post(
            "/api/batch-punches",
            json={"ops": [
                {"col": 11, "track": 1, "action": "add"},
                {"col": 37, "track": 1, "action": "add"},
                {"col": 12, "track": 1, "action": "add"},
            ]},
        )
        self.assertEqual(resp.status_code, 500, resp.data)
        data = resp.get_json()
        self.assertFalse(data["ok"])
        self.assertTrue(data["rolled_back"])
        self.assertEqual(len(data["failed_ops"]), 3)
        # 整批回滚：同批其他格也不在库
        state = self.client.get("/api/state").get_json()
        self.assertEqual(state["punches"], [])

        # 故障解除后重试同一批 → 成功
        self._drop()
        resp = self.client.post(
            "/api/batch-punches",
            json={"ops": [
                {"col": 11, "track": 1, "action": "add"},
                {"col": 37, "track": 1, "action": "add"},
                {"col": 12, "track": 1, "action": "add"},
            ]},
        )
        self.assertEqual(resp.status_code, 200, resp.data)
        self.assertEqual(
            self.client.get("/api/state").get_json()["punches"],
            [[11, 1], [12, 1], [37, 1]],
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
