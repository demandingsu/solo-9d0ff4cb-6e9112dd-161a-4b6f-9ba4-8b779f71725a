"""Flask 网页与 JSON API。

路由
----
GET  /                  孔位图编曲网页
GET  /api/health        健康检查
GET  /api/state         读取 SQLite 中全部实打孔
POST /api/arrange       校验表单 → 把表单已有孔幂等写入 SQLite →
                        用 SQLite 中全部实打孔作为旧孔约束求解最少占列排法
POST /api/punches       点格补记实打孔（单个或批量），写入 SQLite
POST /api/batch-punches 关闭自动重排时的合批写入：
                        `{"ops":[{"col":c,"track":t,"action":"add|remove"},...]}`；
                        同格只存最后状态，整批一个事务，任一失败整批回滚
DELETE /api/punches     删除一个/一批实打孔（删除模式或右键）
POST /api/reset         清空全部实打孔（测试/重开场景用）

坐标一律使用 1 基 ``col`` / ``track``（与网页展示一致），求解器内部转 0 基。
"""

from __future__ import annotations

import os
import sqlite3
from pathlib import Path
from typing import Any

from flask import Flask, jsonify, render_template, request

from . import storage
from .solver import solve_arrangement

REPO_ROOT = Path(__file__).resolve().parent.parent
TEMPLATE_DIR = REPO_ROOT / "templates"
STATIC_DIR = REPO_ROOT / "static"

MAX_COLUMNS = 500
MAX_TRACKS = 20
MAX_PHRASES = 12
MAX_GAP = 500
MAX_REL_COL = 10_000
MAX_HOLES_PER_PHRASE = 5_000
MAX_EXISTING = MAX_COLUMNS * MAX_TRACKS  # 10000


class ApiError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.message = message
        self.status = status


def _int(value: Any, field: str, lo: int, hi: int) -> int:
    if isinstance(value, bool):
        raise ApiError(f"“{field}”必须是整数")
    if isinstance(value, int):
        n = value
    elif isinstance(value, str):
        text = value.strip()
        if not text or not _is_integer_text(text):
            raise ApiError(f"“{field}”必须是整数，收到：{value!r}")
        n = int(text)
    elif isinstance(value, float) and value.is_integer():
        n = int(value)
    else:
        raise ApiError(f"“{field}”必须是整数，收到：{value!r}")
    if not (lo <= n <= hi):
        raise ApiError(f"“{field}”必须在 {lo}..{hi} 之间，当前为 {n}")
    return n


def _is_integer_text(text: str) -> bool:
    if text[0] in "+-":
        return text[1:].isdigit()
    return text.isdigit()


def _cell(value: Any, index: int, *, field: str) -> tuple[int, int]:
    """解析一个 {col,track} 或 [col,track] 坐标，返回 1 基整数对。"""
    if isinstance(value, dict):
        if "col" not in value or "track" not in value:
            raise ApiError(f"{field} 第 {index + 1} 个坐标缺少 col/track")
        col_v, track_v = value["col"], value["track"]
    elif isinstance(value, (list, tuple)) and len(value) == 2:
        col_v, track_v = value[0], value[1]
    else:
        raise ApiError(
            f"{field} 第 {index + 1} 个坐标格式应为 {{col, track}} 或 [列, 音轨]"
        )
    col = _int(col_v, f"{field} 第 {index + 1} 个坐标的列号", 1, MAX_COLUMNS)
    track = _int(track_v, f"{field} 第 {index + 1} 个坐标的音轨号", 1, MAX_TRACKS)
    return col, track


def _parse_cells(payload: dict, key: str, *, field: str, required: bool = False):
    if key not in payload or payload[key] is None:
        if required:
            raise ApiError(f"缺少字段 {key}")
        return []
    raw = payload[key]
    if not isinstance(raw, list):
        raise ApiError(f"字段 {key} 必须是坐标数组")
    cells = [_cell(v, i, field=field) for i, v in enumerate(raw)]
    return cells


def create_app() -> Flask:
    app = Flask(
        __name__,
        template_folder=str(TEMPLATE_DIR),
        static_folder=str(STATIC_DIR),
    )
    app.config["MAX_CONTENT_LENGTH"] = 16 * 1024 * 1024
    storage.init_db()

    @app.errorhandler(ApiError)
    def handle_api_error(exc: ApiError):
        return jsonify({"ok": False, "error": exc.message}), exc.status

    @app.errorhandler(413)
    def handle_too_large(_exc):
        return jsonify({"ok": False, "error": "请求数据过大（上限 16MB）"}), 413

    @app.errorhandler(Exception)
    def handle_unexpected(exc: Exception):  # pragma: no cover - 兜底
        app.logger.exception("未处理异常")
        return jsonify({"ok": False, "error": f"服务器内部错误：{exc}"}), 500

    @app.get("/")
    def index():
        return render_template("index.html")

    @app.get("/api/health")
    def health():
        return jsonify(
            {
                "ok": True,
                "service": "paper-tape-arranger",
                "db_path": str(storage.db_path()),
                "punches": storage.count_punches(),
            }
        )

    @app.get("/api/state")
    def state():
        detail = storage.list_punches()
        return jsonify(
            {
                "ok": True,
                "punches": [[r["col"], r["track"]] for r in detail],
                "detail": detail,
                "count": len(detail),
            }
        )

    @app.post("/api/punches")
    def add_punches():
        payload = request.get_json(silent=True) or {}
        if "cells" in payload:
            cells = _parse_cells(payload, "cells", field="实打孔")
        else:
            col = _int(payload.get("col"), "列号", 1, MAX_COLUMNS)
            track = _int(payload.get("track"), "音轨号", 1, MAX_TRACKS)
            cells = [(col, track)]
        if not cells:
            raise ApiError("没有要记录的坐标")
        storage.add_punches(cells, source="click")
        return jsonify({"ok": True, "punches": storage.punch_cells()})

    @app.post("/api/batch-punches")
    def batch_punches():
        """合批写入连续点格产生的补记/删孔。

        请求体 ``{"ops": [{"col": c, "track": t, "action": "add"|"remove"}, ...]}``
        （也接受 ``[c, t, "add"]`` 三元组）。坐标先全部校验，任一非法即 400
        且不触碰数据库；合法批次交给 ``storage.apply_cell_batch`` 在单个事务
        内落库，同格最后动作生效。事务内任一写入失败 → 整批回滚并返回 500，
        前端把整批保留为“待重试”，本轮不排曲。
        """
        payload = request.get_json(silent=True) or {}
        raw_ops = payload.get("ops")
        if not isinstance(raw_ops, list) or not raw_ops:
            raise ApiError("缺少非空 ops 数组：每项为 {col, track, action}")

        ops: list[tuple[int, int, str]] = []
        for i, op in enumerate(raw_ops):
            if isinstance(op, dict):
                col = _int(op.get("col"), f"批次第 {i + 1} 格的列号", 1, MAX_COLUMNS)
                track = _int(
                    op.get("track"), f"批次第 {i + 1} 格的音轨号", 1, MAX_TRACKS
                )
                action_raw = op.get("action", "add")
            elif isinstance(op, (list, tuple)) and len(op) >= 3:
                col = _int(op[0], f"批次第 {i + 1} 格的列号", 1, MAX_COLUMNS)
                track = _int(op[1], f"批次第 {i + 1} 格的音轨号", 1, MAX_TRACKS)
                action_raw = op[2]
            else:
                raise ApiError(
                    f"批次第 {i + 1} 项格式错误：应为 {{col,track,action}} 或 [列,音轨,动作]"
                )
            action = str(action_raw or "add").strip().lower()
            if action in ("add", "put", "upsert", "1"):
                action = "add"
            elif action in ("remove", "delete", "del", "0"):
                action = "remove"
            else:
                raise ApiError(
                    f"批次第 {i + 1} 格动作 {action_raw!r} 无效（应为 add 或 remove）"
                )
            ops.append((col, track, action))

        try:
            stats = storage.apply_cell_batch(ops, source="batch")
        except sqlite3.Error as exc:
            # 存储层已随事务上下文回滚；这里明确告知前端整批未入账、可重试。
            app.logger.warning("合批写入失败，整批已回滚（%d 格）：%s", len(ops), exc)
            return jsonify(
                {
                    "ok": False,
                    "error": (
                        f"整批 {len(ops)} 格写入失败，事务已全部回滚，改动保留待重试：{exc}"
                    ),
                    "rolled_back": True,
                    "failed_ops": [
                        {"col": c, "track": t, "action": a} for c, t, a in ops
                    ],
                }
            ), 500

        return jsonify(
            {
                "ok": True,
                "punches": storage.punch_cells(),
                "batch": stats,
            }
        )

    @app.delete("/api/punches")
    def delete_punches():
        payload = request.get_json(silent=True) or {}
        if "cells" in payload:
            cells = _parse_cells(payload, "cells", field="待删除实打孔")
        elif payload.get("col") is not None:
            col = _int(payload.get("col"), "列号", 1, MAX_COLUMNS)
            track = _int(payload.get("track"), "音轨号", 1, MAX_TRACKS)
            cells = [(col, track)]
        elif request.args.get("col") is not None:
            col = _int(request.args.get("col"), "列号", 1, MAX_COLUMNS)
            track = _int(request.args.get("track"), "音轨号", 1, MAX_TRACKS)
            cells = [(col, track)]
        else:
            raise ApiError("请提供要删除的 col/track 或 cells")
        for col, track in cells:
            storage.remove_punch(col, track)
        return jsonify({"ok": True, "punches": storage.punch_cells()})

    @app.post("/api/reset")
    def reset():
        n = storage.clear_punches()
        return jsonify({"ok": True, "cleared": n, "punches": []})

    @app.post("/api/arrange")
    def arrange():
        payload = request.get_json(silent=True)
        if payload is None:
            raise ApiError("请求体必须是 JSON")

        columns = _int(payload.get("columns"), "纸带列数", 1, MAX_COLUMNS)
        tracks = _int(payload.get("tracks"), "音轨数", 1, MAX_TRACKS)
        max_gap = _int(payload.get("max_gap", 0), "相邻乐句最大空列", 0, MAX_GAP)

        existing_1b = _parse_cells(
            payload, "existing_holes", field="已有孔坐标"
        )
        if len(existing_1b) > MAX_EXISTING:
            raise ApiError(f"已有孔最多 {MAX_EXISTING} 个")
        # 已有孔必须落在当前纸带范围内
        for col, track in existing_1b:
            if col > columns or track > tracks:
                raise ApiError(
                    f"已有孔 (列 {col}, 音轨 {track}) 超出当前纸带范围 "
                    f"(列 1..{columns}，音轨 1..{tracks})"
                )

        phrases_raw = payload.get("phrases")
        if not isinstance(phrases_raw, list) or not (1 <= len(phrases_raw) <= MAX_PHRASES):
            raise ApiError(f"乐句数量必须是 1..{MAX_PHRASES} 句（按演奏顺序）")

        phrase_specs: list[dict] = []
        for pi, phrase in enumerate(phrases_raw):
            if not isinstance(phrase, dict):
                raise ApiError(f"第 {pi + 1} 个乐句格式错误")
            name = str(phrase.get("name") or f"乐句 {pi + 1}")[:40]
            holes_raw = phrase.get("holes")
            if not isinstance(holes_raw, list) or not holes_raw:
                raise ApiError(f"第 {pi + 1} 个乐句（{name}）至少要有一个孔")
            if len(holes_raw) > MAX_HOLES_PER_PHRASE:
                raise ApiError(f"第 {pi + 1} 个乐句孔数超过上限 {MAX_HOLES_PER_PHRASE}")
            holes0: list[tuple[int, int]] = []
            seen = set()
            for hi, hole in enumerate(holes_raw):
                col1, track1 = _cell(hole, hi, field=f"第 {pi + 1} 个乐句的孔")
                if col1 > MAX_REL_COL:
                    raise ApiError(
                        f"第 {pi + 1} 个乐句第 {hi + 1} 个相对列号过大（上限 {MAX_REL_COL}）"
                    )
                if track1 > tracks:
                    raise ApiError(
                        f"第 {pi + 1} 个乐句（{name}）含音轨 {track1}，"
                        f"超过当前音轨数 {tracks}"
                    )
                key = (col1 - 1, track1 - 1)  # 1 基相对列/绝对音轨 → 0 基
                if key not in seen:
                    seen.add(key)
                    holes0.append(key)
            phrase_specs.append({"name": name, "holes": holes0})

        # 表单填写的已有孔是纸带上真实存在的孔：幂等并入 SQLite，
        # 此后“全部实打孔”（含点格补记）统一作为旧孔约束。
        if existing_1b:
            storage.add_punches(existing_1b, source="form")

        actual_detail = storage.list_punches()
        actual_1b = sorted((r["col"], r["track"]) for r in actual_detail)
        actual_set = set(actual_1b)

        existing0 = {(c - 1, t - 1) for c, t in actual_1b}
        result = solve_arrangement(
            columns=columns,
            tracks=tracks,
            max_gap=max_gap,
            existing=existing0,
            phrase_specs=phrase_specs,
        )

        response: dict[str, Any] = {
            "ok": True,
            "columns": columns,
            "tracks": tracks,
            "max_gap": max_gap,
            "actual_holes": [list(cell) for cell in actual_1b],
            "actual_count": len(actual_1b),
            "db_path": str(storage.db_path()),
        }
        response.update(result)

        if result.get("solvable"):
            planned = {tuple(cell) for cell in result["planned_holes"]}
            pending = sorted(planned - actual_set, key=lambda x: (x[0], x[1]))
            response["pending_holes"] = [list(cell) for cell in pending]
            response["pending_count"] = len(pending)
            response["punched_planned_count"] = len(planned & actual_set)
        else:
            # 无解：保留实打孔，清除待打标记（前端据此清空待打层）
            response["pending_holes"] = []
            response["pending_count"] = 0
            response["planned_holes"] = []
            response["placements"] = []
            response["gaps"] = []
        return jsonify(response)

    return app


app = create_app()


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8000"))
    app.run(host="0.0.0.0", port=port, debug=False)
