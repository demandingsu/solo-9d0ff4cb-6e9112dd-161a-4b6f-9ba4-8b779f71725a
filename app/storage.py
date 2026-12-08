"""SQLite 实打孔记录存储。

表 ``punches`` 保存纸带上所有“真实已打”的孔（1 基列号/音轨号）：
* ``source='form'``：排曲表单里填写的“已有孔坐标”，排曲时幂等写入；
* ``source='click'``：在孔位图上点格补记的实打孔；
* ``source='batch'``：关闭自动重排时，前端把连续补记/删孔合批后一次写入；
* ``source='api'``：通过接口批量写入。

合批语义（``apply_cell_batch``）：
* 一个批次是若干 ``(col, track, action)`` 操作，``action`` 为 ``add``/``remove``；
* 同一格在批次内只保留**最后一个动作**（前端已按停手窗口合批，服务端再兜底
  去重，保证重复/乱序提交也不会产生中间状态）；
* 整批在**一个 SQLite 事务**内提交：任一格写入失败，``with conn`` 上下文
  回滚全部语句，本批一格都不落库，由前端保留为“待重试”，本轮不排曲。

数据库路径由环境变量 ``TAPE_DB_PATH`` 控制，默认 ``<仓库>/data/tape.db``，
Docker Compose 中挂载为命名卷 ``/app/data``。
"""

from __future__ import annotations

import os
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable

PACKAGE_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB_PATH = PACKAGE_ROOT / "data" / "tape.db"


def db_path() -> Path:
    raw = os.environ.get("TAPE_DB_PATH")
    return Path(raw) if raw else DEFAULT_DB_PATH


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def connect() -> sqlite3.Connection:
    path = db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA busy_timeout=15000")
    return conn


def init_db() -> None:
    with connect() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS punches (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                col        INTEGER NOT NULL,
                track      INTEGER NOT NULL,
                source     TEXT NOT NULL DEFAULT 'click',
                note       TEXT,
                created_at TEXT NOT NULL,
                UNIQUE (col, track)
            )
            """
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_punches_col_track "
            "ON punches (col, track)"
        )


def list_punches() -> list[dict]:
    """返回全部实打孔，按列、音轨排序。"""
    with connect() as conn:
        rows = conn.execute(
            "SELECT col, track, source, note, created_at "
            "FROM punches ORDER BY col ASC, track ASC"
        ).fetchall()
    return [dict(r) for r in rows]


def punch_cells() -> list[list[int]]:
    return [[r["col"], r["track"]] for r in list_punches()]


def add_punch(col: int, track: int, source: str = "click", note: str | None = None) -> bool:
    """插入一个实打孔；已存在则忽略。返回是否新插入。"""
    init_db()
    with connect() as conn:
        cur = conn.execute(
            "INSERT OR IGNORE INTO punches (col, track, source, note, created_at) "
            "VALUES (?, ?, ?, ?, ?)",
            (int(col), int(track), source, note, _now()),
        )
        return cur.rowcount > 0


def add_punches(cells: Iterable[tuple[int, int] | list[int]], source: str = "form") -> int:
    """幂等批量写入，返回新插入数量。"""
    init_db()
    inserted = 0
    with connect() as conn:
        for cell in cells:
            col, track = int(cell[0]), int(cell[1])
            cur = conn.execute(
                "INSERT OR IGNORE INTO punches (col, track, source, note, created_at) "
                "VALUES (?, ?, ?, ?, ?)",
                (col, track, source, None, _now()),
            )
            inserted += cur.rowcount
    return inserted


def apply_cell_batch(
    ops: Iterable[tuple[int, int, str] | list],
    source: str = "batch",
) -> dict:
    """把一个合批的补记/删孔操作在**单个事务**内落库。

    参数 ``ops`` 每项为 ``(col, track, action)``，``action`` 取
    ``"add"``（补记/置为实打）或 ``"remove"``（删孔）。

    同一 ``(col, track)`` 以批次内最后一个动作的最终状态为准；随后按
    首次出现顺序在同一事务里执行：

    * ``add``  → UPSERT，确保该格存在且 source 记为本批；
    * ``remove`` → DELETE，不存在也视为成功（幂等）。

    任一语句抛出 ``sqlite3.Error`` 时，连接上下文回滚整批，异常向上抛出
    （调用方负责转成 500 并让前端保留批次重试）。

    返回 ``{"cells": 去重后格数, "adds": 补记格数, "removes": 删格数}``。
    """
    coalesced: dict[tuple[int, int], str] = {}
    order: list[tuple[int, int]] = []
    for raw in ops:
        col, track = int(raw[0]), int(raw[1])
        action = str(raw[2]).strip().lower()
        if action in ("add", "put", "upsert", "1"):
            action = "add"
        elif action in ("remove", "delete", "del", "0"):
            action = "remove"
        else:
            raise ValueError(f"未知批次动作：{raw[2]!r}（应为 add/remove）")
        key = (col, track)
        if key not in coalesced:
            order.append(key)
        coalesced[key] = action  # 同格只留最后状态

    if not order:
        return {"cells": 0, "adds": 0, "removes": 0}

    init_db()
    adds = removes = 0
    with connect() as conn:
        for key in order:
            col, track = key
            action = coalesced[key]
            if action == "add":
                conn.execute(
                    "INSERT INTO punches (col, track, source, note, created_at) "
                    "VALUES (?, ?, ?, 'batch', ?) "
                    "ON CONFLICT(col, track) DO UPDATE SET "
                    "source = excluded.source, note = excluded.note, "
                    "created_at = excluded.created_at",
                    (col, track, source, _now()),
                )
                adds += 1
            else:
                conn.execute(
                    "DELETE FROM punches WHERE col = ? AND track = ?",
                    (col, track),
                )
                removes += 1
    return {"cells": len(order), "adds": adds, "removes": removes}


def remove_punch(col: int, track: int) -> bool:
    with connect() as conn:
        cur = conn.execute(
            "DELETE FROM punches WHERE col=? AND track=?", (int(col), int(track))
        )
        return cur.rowcount > 0


def clear_punches() -> int:
    with connect() as conn:
        cur = conn.execute("DELETE FROM punches")
        return cur.rowcount


def count_punches() -> int:
    with connect() as conn:
        row = conn.execute("SELECT COUNT(*) AS n FROM punches").fetchone()
    return int(row["n"])
