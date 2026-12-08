#!/usr/bin/env python3
"""交付前端到端实测脚本：对正在运行的 Flask 服务走真实 HTTP 流程。

覆盖：
  0. 健康检查与首页
  1. 排曲 → 点待打格补记 → SQLite 持久化 → 用全部实打孔重排
  2. 补记一个额外实打孔后重排，乐句发生换位（最小占列排法改变）
  3. 无解场景：返回原因、待打标记清空、实打孔保留
  4. 上限冒烟：500 列 × 20 音轨 × 12 句

用法：
  PYTHONPATH=/tmp/pylibs python3 tests/verify_flow.py [BASE_URL]
默认 BASE_URL=http://127.0.0.1:8000
"""

import json
import sys
import time
import urllib.error
import urllib.request

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8000"
PASS = 0
FAIL = 0


def call(method, path, body=None, expect_json=True):
    url = BASE + path
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            raw = resp.read().decode("utf-8")
            status = resp.status
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8")
        status = exc.code
    parsed = json.loads(raw) if expect_json and raw else None
    return status, parsed, raw


def check(name, condition, detail=""):
    global PASS, FAIL
    if condition:
        PASS += 1
        print(f"  [PASS] {name}")
    else:
        FAIL += 1
        print(f"  [FAIL] {name} {detail}")


def reset():
    status, data, _ = call("POST", "/api/reset")
    assert status == 200 and data and data.get("ok"), f"reset failed: {status}"


def arrange(payload):
    t0 = time.time()
    status, data, raw = call("POST", "/api/arrange", payload)
    elapsed = time.time() - t0
    if status != 200 or not data:
        raise AssertionError(f"arrange HTTP {status}: {raw[:500]}")
    return data, elapsed


def punch(col, track, method="POST"):
    if method == "POST":
        return call("POST", "/api/punches", {"col": col, "track": track})
    return call("DELETE", f"/api/punches?col={col}&track={track}")


def demo_payload():
    return {
        "columns": 24,
        "tracks": 6,
        "max_gap": 3,
        "existing_holes": [{"col": 6, "track": 2}, {"col": 10, "track": 3}],
        "phrases": [
            {"name": "乐句1·开场", "holes": [
                {"col": 1, "track": 1}, {"col": 3, "track": 1},
                {"col": 3, "track": 2}, {"col": 5, "track": 2}]},
            {"name": "乐句2·应答", "holes": [
                {"col": 1, "track": 2}, {"col": 2, "track": 3},
                {"col": 4, "track": 3}, {"col": 5, "track": 1}]},
        ],
    }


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


def main():
    print(f"== 端到端实测目标：{BASE} ==")

    print("\n[0] 健康检查与首页")
    status, health, _ = call("GET", "/api/health")
    check("GET /api/health 返回 ok", status == 200 and health.get("ok") is True, health)
    try:
        with urllib.request.urlopen(BASE + "/", timeout=10) as resp:
            html = resp.read().decode("utf-8")
            home_status = resp.status
    except urllib.error.HTTPError as exc:
        home_status, html = exc.code, exc.read().decode("utf-8")
    check("GET / 返回 200 且含工坊标题", home_status == 200 and "打孔纸带编曲工坊" in html)
    for asset in ("/static/app.js", "/static/styles.css"):
        try:
            with urllib.request.urlopen(BASE + asset, timeout=10) as resp:
                code = resp.status
        except urllib.error.HTTPError as exc:
            code = exc.code
        check(f"静态资源 {asset} 可访问", code == 200, f"status={code}")

    print("\n[1] 主流程：排曲 → 点待打格补记 → SQLite → 重排")
    reset()
    data, elapsed = arrange(demo_payload())
    check("示例排曲有解", data["solvable"] is True, data.get("reason"))
    if data["solvable"]:
        print(f"    最少占列 {data['span_columns']}（第 {data['first_col']}–{data['last_col']} 列），"
              f"待打 {data['pending_count']} 格，耗时 {elapsed*1000:.0f}ms")
        check("待打格非空", data["pending_count"] >= 1, data.get("pending_holes"))
        check("每个待打格都属于某句计划孔",
              all(any(h["col"] == c and h["track"] == t
                      for p in data["placements"] for h in p["holes"])
                  for c, t in data["pending_holes"]))
        first_pending = data["pending_holes"][0]
        pc, pt = first_pending
        status, pr, _ = punch(pc, pt)
        check(f"点击待打格 ({pc},{pt}) 写入 API 成功", status == 200 and pr.get("ok"), pr)
        status, state, _ = call("GET", "/api/state")
        check("SQLite /api/state 能查到该实打孔",
              [pc, pt] in state["punches"], state.get("punches"))
        check("SQLite 中同时保留表单已有孔",
              [6, 2] in state["punches"] and [10, 3] in state["punches"],
              state.get("punches"))
        data2, _ = arrange(demo_payload())
        check("补记后重排仍有解", data2["solvable"] is True, data2.get("reason"))
        if data2["solvable"]:
            check("刚补记的格子不再出现在待打列表",
                  [pc, pt] not in data2["pending_holes"], data2["pending_holes"])
            check("重排响应的实打计数包含补记孔",
                  data2["actual_count"] >= 3, data2.get("actual_count"))
            print(f"    重排后待打 {data2['pending_count']} 格；"
                  f"各句起始列：{[p['start_col'] for p in data2['placements']]}")

    print("\n[2] 补记额外实打孔 → 重排后换位")
    reset()
    data, _ = arrange(shift_payload())
    check("换位场景首次排曲有解", data["solvable"] is True, data.get("reason"))
    if data["solvable"]:
        s1 = starts(data)
        check("首次最优排法：A 在列6、B 在列7（span=2）",
              s1 == [6, 7] and data["span_columns"] == 2,
              f"starts={s1} span={data['span_columns']}")
        check("列8 初始不是计划孔（用于模拟额外补记）",
              [8, 1] not in data["planned_holes"], data["planned_holes"])
        status, pr, _ = punch(8, 1)  # 在孔位图上点格补记一个额外实打孔
        check("额外实打孔 (8,1) 已存入 SQLite", status == 200 and [8, 1] in pr["punches"], pr)
        data2, _ = arrange(shift_payload())
        check("加入额外实打孔后重排有解", data2["solvable"] is True, data2.get("reason"))
        if data2["solvable"]:
            s2 = starts(data2)
            check("重排后 B 句换位：A=列6、B=列8（span=3）",
                  s2 == [6, 8] and data2["span_columns"] == 3,
                  f"starts={s2} span={data2['span_columns']}")
            check("新排法覆盖全部实打孔（6,1)/(8,1)",
                  [6, 1] in data2["planned_holes"] and [8, 1] in data2["planned_holes"],
                  data2["planned_holes"])
            moved = s1 != s2
            check("确实发生了换位（前后起始列不同）", moved, f"{s1} -> {s2}")
            print(f"    换位：起始列 {s1} -> {s2}；span {data['span_columns']} -> {data2['span_columns']}")

    print("\n[3] 无解场景：提示无解、保留实打孔、清除待打标记")
    reset()
    unsat_payload = {
        "columns": 10, "tracks": 2, "max_gap": 1,
        "existing_holes": [{"col": 5, "track": 2}],
        "phrases": [{"name": "只用音轨1的句", "holes": [{"col": 1, "track": 1}, {"col": 3, "track": 1}]}],
    }
    data, _ = arrange(unsat_payload)
    check("接口返回 solvable=false", data.get("solvable") is False)
    check("给出中文无解原因", bool(data.get("reason")), data.get("reason"))
    print(f"    无解原因：{data.get('reason')}")
    check("待打标记被清除（pending_holes=[]）", data.get("pending_holes") == [])
    check("计划孔/摆放被清空", data.get("planned_holes") == [] and data.get("placements") == [])
    status, state, _ = call("GET", "/api/state")
    check("SQLite 保留实打孔 (5,2)", [5, 2] in state["punches"], state.get("punches"))

    # 另一种无解：空列上限过小 + 锚点冲突（求解器搜索路径）
    tight_payload = shift_payload()
    tight_payload["max_gap"] = 0
    tight_payload["existing_holes"] = [{"col": 6, "track": 1}, {"col": 10, "track": 1}]
    data, _ = arrange(tight_payload)
    check("空列上限 0 且锚点相距 4 时判无解", data.get("solvable") is False, data.get("reason"))

    print("\n[4] 上限冒烟：500 列 × 20 音轨 × 12 句")
    reset()
    big_phrases = []
    for i in range(12):
        big_phrases.append({
            "name": f"乐句{i+1}",
            "holes": [{"col": c, "track": (i % 20) + 1} for c in range(1, 6)]
                     + [{"col": 2, "track": ((i + 3) % 20) + 1}],
        })
    big = {"columns": 500, "tracks": 20, "max_gap": 10,
           "existing_holes": [], "phrases": big_phrases}
    data, elapsed = arrange(big)
    check("12 句上限场景有解", data["solvable"] is True, data.get("reason"))
    if data["solvable"]:
        # 每句 W=4（相对列1..5），零空列时相邻起始差 5，12 句 span=11*5+5=60
        check("无旧孔时取零空列最优 span=60", data["span_columns"] == 60,
              f"span={data['span_columns']}")
        check("求解耗时 < 5s", elapsed < 5, f"{elapsed:.2f}s")
        check("返回 12 个摆放", len(data["placements"]) == 12)

    print("\n[清理] 重置测试数据")
    reset()

    print(f"\n== 结果：{PASS} 通过 / {FAIL} 失败 ==")
    sys.exit(1 if FAIL else 0)


if __name__ == "__main__":
    main()
