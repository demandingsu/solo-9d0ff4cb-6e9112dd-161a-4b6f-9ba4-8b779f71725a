#!/usr/bin/env python3
"""合批改造的交付实测脚本：对正在运行的服务走真实 HTTP + 真实 SQLite。

三项题目要求的实测：
  1. 连点的写库次数：12 次连点在前端合批后 = 1 个 /api/batch-punches 请求
     （服务端 1 个事务、12 条写语句，事务级计数由 tests/test_batching.py
     的 CountingConn 断言）；对照旧的单格 /api/punches 路径，12 次点击 =
     12 个 HTTP 请求 / 12 个事务。
  2. 重排前后改同一格：重排点击前的同格改动先整批落盘再求解；求解后（模拟
     求解期间后点）对同一格的删孔在结果到达后入账，留到下一轮排曲生效；
     并打印“求解快照 actual_holes”与“最新库”的差异，对应前端漂移对账。
  3. 整批保存失败：用 SQLite 触发器让批次中一格写入失败，断言 HTTP 500、
     rolled_back=true、同批其他格全部回滚（/api/state 为空）；删除触发器后
     同批重试成功。

用法：
  /tmp/tape-venv/bin/python tests/verify_batching.py [BASE_URL]
默认 BASE_URL=http://127.0.0.1:8000
"""

from __future__ import annotations

import json
import sqlite3
import sys
import time
import urllib.error
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8000"
PASS = 0
FAIL = 0


def call(method, path, body=None, timeout=30):
    url = BASE + path
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            status = resp.status
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8")
        status = exc.code
    try:
        parsed = json.loads(raw) if raw else None
    except json.JSONDecodeError:
        parsed = None
    return status, parsed, raw


def check(name, condition, detail=""):
    global PASS, FAIL
    if condition:
        PASS += 1
        print(f"  [PASS] {name}")
    else:
        FAIL += 1
        print(f"  [FAIL] {name} :: {detail}")


def reset():
    status, data, raw = call("POST", "/api/reset")
    assert status == 200 and data and data.get("ok"), f"reset 失败：{status} {raw[:200]}"


def arrange(payload):
    t0 = time.time()
    status, data, raw = call("POST", "/api/arrange", payload)
    elapsed = time.time() - t0
    if status != 200 or not data:
        raise AssertionError(f"arrange HTTP {status}: {raw[:400]}")
    return data, elapsed


def shift_payload():
    return {
        "columns": 20,
        "tracks": 1,
        "max_gap": 5,
        "existing_holes": [{"col": 6, "track": 1}],
        "phrases": [
            {"name": "A", "holes": [{"col": 1, "track": 1}]},
            {"name": "B", "holes": [{"col": 1, "track": 1}]},
        ],
    }


def starts(data):
    return [p["holes"][0]["col"] for p in data["placements"]]


def scenario_write_counts():
    print("\n[1] 连点合批的写库次数（HTTP 层实测）")
    reset()

    # 12 次连点（列 1..12，音轨 1）被前端合批为 1 个批次请求
    burst_ops = [{"col": c, "track": 1, "action": "add"} for c in range(1, 13)]
    t0 = time.time()
    status, data, _ = call("POST", "/api/batch-punches", {"ops": burst_ops})
    batch_elapsed = (time.time() - t0) * 1000
    check("合批请求返回 200 ok", status == 200 and data.get("ok") is True, (status, data))
    check("服务端报告去重后 12 格、12 add",
          data.get("batch") == {"cells": 12, "adds": 12, "removes": 0}, data.get("batch"))
    state = call("GET", "/api/state")[1]
    check("合批后 SQLite 实有 12 孔", state["count"] == 12, state.get("punches"))
    print(f"    12 次连点 → 1 个批次 HTTP 请求（{len(burst_ops)} ops，"
          f"服务端单事务），耗时 {batch_elapsed:.1f}ms；库内 {state['count']} 孔")

    # 同一格在一批里 add→remove→add，只存最后状态 add
    status, data, _ = call("POST", "/api/batch-punches", {"ops": [
        {"col": 13, "track": 1, "action": "add"},
        {"col": 13, "track": 1, "action": "remove"},
        {"col": 13, "track": 1, "action": "add"},
    ]})
    check("同格多次操作合批后 stats 为 cells=1/adds=1",
          status == 200 and data["batch"] == {"cells": 1, "adds": 1, "removes": 0},
          data.get("batch") if data else status)
    state = call("GET", "/api/state")[1]
    check("同格最终状态=补记：(13,1) 在库，总数 13",
          [13, 1] in state["punches"] and state["count"] == 13, state.get("punches"))

    # 对照：旧路径逐格 POST /api/punches，12 次点击 = 12 个请求（各自独立事务）
    reset()
    for c in range(21, 33):
        st, pr, raw = call("POST", "/api/punches", {"col": c, "track": 1})
        if st != 200 or not pr.get("ok"):
            raise AssertionError(f"legacy punch {c} failed: {st} {raw[:200]}")
    state = call("GET", "/api/state")[1]
    check("旧单格接口逐次写入 12 孔（对照：12 个 HTTP 请求/事务）",
          state["count"] == 12, state.get("punches"))
    print("    对照旧路径：12 次连点 → 12 个 POST /api/punches（每个一个事务）")
    reset()


def scenario_same_cell_before_after_rearrange():
    print("\n[2] 重排前后改同一格 + 求解快照对账 + 后点改动留到下一轮")
    reset()
    payload = shift_payload()

    d1, _ = arrange(payload)
    check("首次排曲有解：A=列6、B=列7（span=2）",
          d1["solvable"] and starts(d1) == [6, 7] and d1["span_columns"] == 2,
          (d1.get("solvable"), starts(d1), d1.get("span_columns"), d1.get("reason")))
    check("首次待打格含 X=(7,1)", [7, 1] in d1["pending_holes"], d1.get("pending_holes"))

    # —— 点重排“前”对同一格 X 的补记：前端先 flush 这一批再发 arrange ——
    st, bd, _ = call("POST", "/api/batch-punches",
                     {"ops": [{"col": 7, "track": 1, "action": "add"}]})
    check("重排前 X=(7,1) 合批保存成功", st == 200 and bd.get("ok"), (st, bd))

    d2, _ = arrange(payload)  # 服务端以保存后的整带 {6,1;7,1} 求解
    check("点击前改动入账后重排有解且排法稳定 [6,7]",
          d2["solvable"] and starts(d2) == [6, 7], (d2.get("reason"), starts(d2)))
    check("第二轮求解快照 actual_holes 含 X=(7,1)",
          [7, 1] in d2["actual_holes"] and [6, 1] in d2["actual_holes"], d2["actual_holes"])
    check("X 已实打后不再出现在待打列表", [7, 1] not in d2["pending_holes"], d2["pending_holes"])
    solved_snapshot = set(map(tuple, d2["actual_holes"]))

    # —— 结果回来后（等价于“求解期间后点”）对同一格 X 删孔并合批入账 ——
    st, bd, _ = call("POST", "/api/batch-punches",
                     {"ops": [{"col": 7, "track": 1, "action": "remove"}]})
    check("重排后对同一格 X 的删孔合批保存成功", st == 200 and bd.get("ok"), (st, bd))
    latest = set(map(tuple, call("GET", "/api/state")[1]["punches"]))
    check("最新库孔位 = {(6,1)}（X 已删）", latest == {(6, 1)}, sorted(latest))

    # 前端漂移对账的判据（jsdom 场景 B 已验证 UI 行为）：快照 != 最新
    drift = solved_snapshot != latest
    check("对账判据成立：第二轮求解快照与最新孔位不同 → 前端应收起待打并提示重排",
          drift, f"snapshot={sorted(solved_snapshot)} latest={sorted(latest)}")
    print(f"    求解快照 {sorted(solved_snapshot)} vs 最新 {sorted(latest)} → 触发漂移提示")

    # 后点的删除留到下一轮排曲使用
    d3, _ = arrange(payload)
    check("第三轮（下一轮）以最新整带 {(6,1)} 求解：A=列6、B=列7",
          d3["solvable"] and starts(d3) == [6, 7], (d3.get("reason"), starts(d3)))
    check("第三轮快照不再含 X", [7, 1] not in d3["actual_holes"], d3["actual_holes"])
    check("X 重新成为待打格", [7, 1] in d3["pending_holes"], d3["pending_holes"])
    reset()


def scenario_batch_failure_rollback():
    print("\n[3] 整批保存失败：一格出错 → 整批回滚、留待重试、本轮不求解（后端）")
    health = call("GET", "/api/health")[1]
    db_path = health["db_path"]
    print(f"    服务端 DB 路径：{db_path}")
    reset()

    # 用真实 SQLite 触发器让批次中 col=37 的 INSERT 失败（模拟某格写入失败）
    conn = sqlite3.connect(db_path, timeout=15)
    try:
        conn.execute("DROP TRIGGER IF EXISTS verify_batch_fail")
        conn.execute(
            "CREATE TRIGGER verify_batch_fail BEFORE INSERT ON punches "
            "WHEN NEW.col = 37 BEGIN SELECT RAISE(ABORT, 'verify injected failure'); END"
        )
        conn.commit()
    finally:
        conn.close()

    ops = [
        {"col": 11, "track": 1, "action": "add"},
        {"col": 37, "track": 1, "action": "add"},  # 触发器在此报错
        {"col": 12, "track": 1, "action": "add"},
    ]
    status, data, raw = call("POST", "/api/batch-punches", {"ops": ops})
    check("失败批次返回 HTTP 500", status == 500, f"status={status} raw={raw[:200]}")
    check("响应 ok=false 且 rolled_back=true",
          data and data.get("ok") is False and data.get("rolled_back") is True, data)
    check("响应带回全部 failed_ops 供前端保留",
          data and len(data.get("failed_ops", [])) == 3, data)

    state = call("GET", "/api/state")[1]
    check("整批回滚：同批先/后成功的格 (11,1)/(12,1) 都不在库",
          state["punches"] == [], state.get("punches"))
    health2 = call("GET", "/api/health")[1]
    check("失败后服务仍健康", health2 and health2.get("ok") is True, health2)

    # 前端语义：失败批留在本地 failed，点重排会被拦截（jsdom 场景 C 实测）；
    # 这里验证“重试”路径：移除故障后同批重发成功。
    conn = sqlite3.connect(db_path, timeout=15)
    try:
        conn.execute("DROP TRIGGER IF EXISTS verify_batch_fail")
        conn.commit()
    finally:
        conn.close()

    status, data, raw = call("POST", "/api/batch-punches", {"ops": ops})
    check("故障解除后同批重试返回 200", status == 200 and data.get("ok") is True,
          f"status={status} raw={raw[:200]}")
    state = call("GET", "/api/state")[1]
    check("重试后 3 格全部入账",
          state["punches"] == [[11, 1], [12, 1], [37, 1]], state.get("punches"))
    reset()


def main():
    print(f"== 合批改造交付实测：{BASE} ==")
    try:
        status, health, _ = call("GET", "/api/health")
        if status != 200 or not health or not health.get("ok"):
            print(f"服务不可用：HTTP {status}")
            sys.exit(2)
        scenario_write_counts()
        scenario_same_cell_before_after_rearrange()
        scenario_batch_failure_rollback()
    finally:
        reset()
    print(f"\n== verify_batching 结果：{PASS} 通过 / {FAIL} 失败 ==")
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    main()
