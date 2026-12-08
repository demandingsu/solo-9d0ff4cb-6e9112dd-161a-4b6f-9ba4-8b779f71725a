"""打孔纸带排曲求解器（仅依赖标准库）。

坐标约定
--------
* 求解器内部一律使用 **0 基绝对列号 / 0 基音轨号**。
* 路由层负责把网页/API 的 1 基坐标换算进来。
* 每个乐句给出的是“相对列号”（同样先减 1 变成 0 基相对坐标），
  求解器再按该乐句最左孔归一化，使最左孔的相对列 r = 0。

模型
----
设乐句 i 归一化后孔集合为 ``P_i = {(r, t)}``，最大相对列 ``W_i``。
``s_i`` 表示乐句 i 最左孔落在纸带上的绝对列（整句平移量），则该句
所有孔落在 ``(s_i + r, t)``。

相邻乐句按演奏顺序自左向右，乐句列区间不得重叠；相邻两句之间的
空列数 ``gap_i`` 满足 ``0 <= gap_i <= G``（G 为用户填写的空列上限）：

    gap_i = s_{i+1} - (s_i + W_i) - 1
    L_i = W_i + 1  <=  s_{i+1} - s_i  <=  U_i = W_i + 1 + G

每个旧孔 ``(c, t)`` 都必须被某个乐句的某个孔在“同列、同音轨”覆盖：

    存在 i 与 (r, t) in P_i，使得 s_i = c - r。

优化目标是从首孔（乐句 0 最左孔，列 s_0）到末孔（乐句 n-1 最右孔，
列 s_{n-1} + W_{n-1}）的占列数最小：

    span = s_{n-1} + W_{n-1} - s_0 + 1

求解方法
--------
把每个旧孔看成一个“覆盖约束”，其候选覆盖方式是若干 ``(乐句 i, 平移 s_i=v)``
等式。搜索时每次选可行候选最少的未覆盖旧孔分支，并用链上的差分边界
传播 + 单元强制收缩各句平移区间；全部旧孔都被某个单值区间保证覆盖后，
用 O(n*C) 的滑动窗口 DP 求当前区间下的最小跨度补全。分支限界保证
返回全局最优；小规模随机实例另有暴力枚举对照测试。
"""

from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field
from typing import Iterable, Optional

NEG = -10 ** 18


@dataclass
class Phrase:
    name: str
    holes: frozenset[tuple[int, int]]
    width: int
    by_track: dict[int, set[int]] = field(default_factory=dict)

    @classmethod
    def build(cls, name: str, raw_holes: Iterable[tuple[int, int]]) -> "Phrase":
        """raw_holes: 可迭代的 (0 基相对列, 0 基音轨)。按最左孔归一化。"""
        raw = list(raw_holes)
        if not raw:
            raise ValueError("乐句没有孔")
        min_r = min(r for r, _t in raw)
        holes = frozenset((r - min_r, t) for r, t in raw)
        width = max(r for r, _t in holes)
        by_track: dict[int, set[int]] = {}
        for r, t in holes:
            by_track.setdefault(t, set()).add(r)
        return cls(name=name or "", holes=holes, width=width, by_track=by_track)


def _tighten(lo: list[int], hi: list[int], lower: list[int], upper: list[int]) -> bool:
    """对链上差分约束 L_i <= s_{i+1}-s_i <= U_i 做边界不动点传播。

    直接在 lo/hi 上原地收紧；出现 lo>hi 返回 False。
    """
    n = len(lo)
    changed = True
    while changed:
        changed = False
        # 前向：用左侧约束收紧右侧
        for i in range(n - 1):
            nlo = lo[i] + lower[i]
            if nlo > lo[i + 1]:
                lo[i + 1] = nlo
                changed = True
            nhi = hi[i] + upper[i]
            if nhi < hi[i + 1]:
                hi[i + 1] = nhi
                changed = True
        # 反向：用右侧约束收紧左侧
        for i in range(n - 2, -1, -1):
            nlo = lo[i + 1] - upper[i]
            if nlo > lo[i]:
                lo[i] = nlo
                changed = True
            nhi = hi[i + 1] - lower[i]
            if nhi < hi[i]:
                hi[i] = nhi
                changed = True
        for i in range(n):
            if lo[i] > hi[i]:
                return False
    return True


def optimal_completion(
    lo: list[int],
    hi: list[int],
    columns: int,
    lower: list[int],
    upper: list[int],
) -> Optional[tuple[int, list[int]]]:
    """在给定平移区间与链约束下，求最小 ``s[-1]-s[0]`` 及对应赋值。

    DP：``dp[w]`` 表示走到乐句 i、其平移为 w 时，可达的最大 s_0。
    转移窗口 ``w-U_i <= v <= w-L_i`` 用单调队列做滑动窗口最大值，
    复杂度 O(n*C)。返回 ``(spread, assignment)``，无解返回 None。
    """
    n = len(lo)
    dp = [NEG] * columns
    for v in range(lo[0], hi[0] + 1):
        if 0 <= v < columns:
            dp[v] = v  # s_0 = v 时最大的 s_0 就是 v 本身

    parents: list[Optional[list[int]]] = [None] * n
    for i in range(n - 1):
        new_dp = [NEG] * columns
        parent = [-1] * columns
        dq: deque[int] = deque()
        li, ui = lower[i], upper[i]
        for w in range(columns):
            # 窗口新上界 v = w - L_i 进入候选
            v_add = w - li
            if 0 <= v_add < columns and dp[v_add] > NEG // 2:
                # 严格更小才出队尾；相等保留较早（更小）的列，保证确定性
                while dq and dp[dq[-1]] < dp[v_add]:
                    dq.pop()
                dq.append(v_add)
            # 移除低于窗口下界 w - U_i 的候选
            low = w - ui
            while dq and dq[0] < low:
                dq.popleft()
            if lo[i + 1] <= w <= hi[i + 1] and dq:
                best_v = dq[0]
                new_dp[w] = dp[best_v]
                parent[w] = best_v
        dp = new_dp
        parents[i + 1] = parent

    best_w = -1
    best_spread: Optional[int] = None
    for w in range(lo[n - 1], hi[n - 1] + 1):
        if not (0 <= w < columns) or dp[w] <= NEG // 2:
            continue
        spread = w - dp[w]
        if best_spread is None or spread < best_spread or (
            spread == best_spread and w < best_w
        ):
            best_spread = spread
            best_w = w
    if best_spread is None:
        return None

    assignment = [0] * n
    assignment[n - 1] = best_w
    for i in range(n - 2, -1, -1):
        p = parents[i + 1]
        assert p is not None
        prev = p[assignment[i + 1]]
        if prev < 0:  # 理论上不会发生
            return None
        assignment[i] = prev
    return best_spread, assignment


def _viable_options(
    cover: tuple[int, int],
    phrases: list[Phrase],
    lo: list[int],
    hi: list[int],
) -> list[tuple[int, int]]:
    """返回某旧孔在当前平移区间下仍可能的覆盖方式 ``(乐句i, 平移v)``。"""
    c, t = cover
    out: set[tuple[int, int]] = set()
    for i, p in enumerate(phrases):
        rs = p.by_track.get(t)
        if not rs:
            continue
        for r in rs:
            v = c - r
            if lo[i] <= v <= hi[i]:
                out.add((i, v))
    return sorted(out, key=lambda x: (x[0], x[1]))


def solve_arrangement(
    columns: int,
    tracks: int,
    max_gap: int,
    existing: Iterable[tuple[int, int]],
    phrase_specs: list[dict],
) -> dict:
    """求解排曲。

    参数坐标全部为 0 基：``columns/tracks`` 为纸带上的列数/音轨数，
    ``existing`` 为旧孔 ``(col0, track0)`` 集合，
    ``phrase_specs`` 为 ``[{"name": str, "holes": [(rel_col0, track0), ...]}]``。

    返回 JSON 可序列化的结果字典（坐标在结果中转回 1 基）。
    """
    try:
        phrases = [
            Phrase.build(str(spec.get("name", "")), spec["holes"])
            for spec in phrase_specs
        ]
    except ValueError as exc:
        return _unsat(f"乐句数据无效：{exc}")

    n = len(phrases)
    if n == 0:
        return _unsat("至少需要填写一个乐句")
    if columns < 1 or tracks < 1:
        return _unsat("纸带列数和音轨数必须为正整数")
    if max_gap < 0:
        return _unsat("相邻乐句空列上限不能为负数")

    existing_set = set(existing)
    for c, t in existing_set:
        if not (0 <= c < columns and 0 <= t < tracks):
            return _unsat(
                f"实打孔坐标 (列 {c + 1}, 音轨 {t + 1}) 超出当前纸带范围 "
                f"(列 1..{columns}，音轨 1..{tracks})"
            )

    # 必要条件：旧孔数量不能超过新曲计划孔总数（乐句列区间互不相交，
    # 所以各句孔数直接相加就是计划孔总数）。
    total_plan_holes = sum(len(p.holes) for p in phrases)
    if len(existing_set) > total_plan_holes:
        return _unsat(
            f"旧孔/实打孔共 {len(existing_set)} 个，而 {n} 个乐句总共只有 "
            f"{total_plan_holes} 个孔，无法让每个旧孔都与新曲对上"
        )

    all_tracks = set()
    for p in phrases:
        all_tracks.update(p.by_track.keys())
    for c, t in sorted(existing_set):
        if t not in all_tracks:
            return _unsat(
                f"旧孔 (列 {c + 1}, 音轨 {t + 1}) 所在音轨没有任何乐句包含该音轨，"
                "无法对齐"
            )

    # 每个旧孔的覆盖约束（候选方式在搜索时按当前区间动态过滤）
    covers = sorted(existing_set, key=lambda x: (x[0], x[1]))

    lower = [phrases[i].width + 1 for i in range(n - 1)]
    upper = [lower[i] + max_gap for i in range(n - 1)]

    # 不带锚点时的全局平移区间：纸带边界 + 链约束
    base_lo = [0] * n
    base_hi = [columns - 1 - p.width for p in phrases]
    lo0, hi0 = base_lo[:], base_hi[:]
    if not _tighten(lo0, hi0, lower, upper):
        return _unsat(
            "纸带列数不足，或相邻乐句的空列上限过小，"
            "无法按演奏顺序放下全部乐句"
        )

    best: Optional[tuple[int, list[int]]] = None
    dead: set[tuple[Optional[int], ...]] = set()
    nodes = 0
    NODE_LIMIT = 200_000

    def propagate(fixed: tuple[Optional[int], ...]):
        """根据已固定平移做边界传播 + 覆盖约束单元强制。

        返回 (ok, fixed2, lo, hi)；ok=False 表示冲突。
        """
        lo, hi = lo0[:], hi0[:]
        for i, v in enumerate(fixed):
            if v is None:
                continue
            if not (lo[i] <= v <= hi[i]):
                return False, None, None, None
            lo[i] = hi[i] = v
        if not _tighten(lo, hi, lower, upper):
            return False, None, None, None

        fixed2 = list(fixed)
        while True:
            forced: list[tuple[int, int]] = []
            progressed = False
            for cover in covers:
                opts = _viable_options(cover, phrases, lo, hi)
                # 已被某个单值区间保证覆盖？
                guaranteed = any(
                    lo[i] == hi[i] == v for i, v in opts
                )
                if guaranteed:
                    continue
                if not opts:
                    return False, None, None, None
                if len(opts) == 1:
                    i, v = opts[0]
                    if fixed2[i] is None:
                        fixed2[i] = v
                        forced.append((i, v))
                        progressed = True
                    elif fixed2[i] != v:
                        return False, None, None, None
            if not progressed:
                break
            for i, v in forced:
                lo[i] = hi[i] = v
            if not _tighten(lo, hi, lower, upper):
                return False, None, None, None
            for i in range(n):
                if lo[i] > hi[i]:
                    return False, None, None, None
        return True, tuple(fixed2), lo, hi

    def dfs(fixed: tuple[Optional[int], ...]) -> None:
        nonlocal best, nodes
        nodes += 1
        if nodes > NODE_LIMIT:
            raise SearchLimit(nodes)
        ok, fixed2, lo, hi = propagate(fixed)
        if not ok:
            dead.add(fixed)
            return
        assert fixed2 is not None and lo is not None and hi is not None
        if fixed2 in dead:
            return

        completion = optimal_completion(lo, hi, columns, lower, upper)
        if completion is None:
            return
        spread, assignment = completion
        lb_span = spread + phrases[-1].width + 1
        if best is not None and lb_span >= best[0]:
            return  # 分支限界：该子树不可能优于已有解

        # 选可行候选最少的未覆盖旧孔进行分支（MRV）
        choice_cover = None
        choice_opts: Optional[list[tuple[int, int]]] = None
        for cover in covers:
            opts = _viable_options(cover, phrases, lo, hi)
            guaranteed = any(lo[i] == hi[i] == v for i, v in opts)
            if guaranteed:
                continue
            if not opts:
                return
            if choice_opts is None or len(opts) < len(choice_opts):
                choice_cover = cover
                choice_opts = opts
                if len(opts) == 1:
                    break  # 单元情况已在 propagate 处理，这里理论上不会到

        if choice_cover is None:
            # 所有旧孔均已被保证覆盖：当前 DP 补全即该锚点集合下的最优
            span = lb_span
            if best is None or span < best[0]:
                best = (span, assignment)
            return

        for i, v in choice_opts:  # 已按 (乐句, 平移) 排序，优先找到好解
            nf = list(fixed2)
            if nf[i] is not None and nf[i] != v:
                continue
            nf[i] = v
            dfs(tuple(nf))

    try:
        dfs(tuple(None for _ in range(n)))
    except SearchLimit:
        # 兜底：理论上在题目规模与常规数据下不会触发；触发时用更保守的
        # 全变量候选枚举代价过高，这里返回明确的“求解规模超限”而非错误结果。
        return _unsat(
            "求解搜索规模超过安全上限（旧孔/乐句数据过于密集），"
            "请减少已有孔数量或拆分乐句后重试"
        )

    if best is None:
        return _unsat(
            "不存在满足全部约束的排法：乐句不能重叠、相邻空列不超过上限，"
            "且每个旧孔都必须与新曲的列和音轨对齐"
        )

    span, starts = best
    return _build_result(phrases, starts, lower, upper, span)


class SearchLimit(Exception):
    pass


def _unsat(reason: str) -> dict:
    return {"solvable": False, "reason": reason}


def _build_result(
    phrases: list[Phrase],
    starts: list[int],
    lower: list[int],
    upper: list[int],
    span: int,
) -> dict:
    n = len(phrases)
    placements = []
    planned: list[tuple[int, int]] = []
    for i, p in enumerate(phrases):
        s = starts[i]
        holes_1b = sorted(
            (s + r + 1, t + 1) for r, t in p.holes
        )  # 转回 1 基
        placements.append(
            {
                "phrase_index": i,
                "name": p.name or f"乐句 {i + 1}",
                "start_col": s + 1,  # 该句最左孔的 1 基列号
                "shift": s,  # 相对归一化起点的 0 基平移量
                "width": p.width + 1,  # 乐句占的列数（含两端）
                "holes": [{"col": c, "track": t} for c, t in holes_1b],
            }
        )
        planned.extend((s + r, t) for r, t in p.holes)

    planned_sorted = sorted(set(planned), key=lambda x: (x[0], x[1]))
    first_col0 = starts[0]
    last_col0 = starts[-1] + phrases[-1].width
    assert span == last_col0 - first_col0 + 1

    gaps = []
    for i in range(n - 1):
        prev_last = starts[i] + phrases[i].width
        next_first = starts[i + 1]
        empty = next_first - prev_last - 1
        gaps.append(
            {
                "after_phrase": i,
                "empty_columns": empty,
                "prev_last_col": prev_last + 1,
                "next_first_col": next_first + 1,
                "min_allowed": 0,
                "max_allowed": upper[i] - lower[i],
            }
        )

    return {
        "solvable": True,
        "reason": None,
        "span_columns": span,
        "first_col": first_col0 + 1,
        "last_col": last_col0 + 1,
        "placements": placements,
        "planned_holes": [[c + 1, t + 1] for c, t in planned_sorted],
        "gaps": gaps,
    }


def brute_force_solve(
    columns: int,
    max_gap: int,
    existing: set[tuple[int, int]],
    phrase_specs: list[dict],
) -> Optional[dict]:
    """小规模暴力枚举预言机，仅供测试对照。返回最优 span 或 None。"""
    phrases = [
        Phrase.build(str(spec.get("name", "")), spec["holes"])
        for spec in phrase_specs
    ]
    n = len(phrases)
    domains = [range(0, columns - p.width) for p in phrases]
    best_span: Optional[int] = None
    best_starts = None

    def rec(i: int, starts: list[int]) -> None:
        nonlocal best_span, best_starts
        if i == n:
            # 链约束
            for k in range(n - 1):
                gap = starts[k + 1] - (starts[k] + phrases[k].width) - 1
                if gap < 0 or gap > max_gap:
                    return
            # 覆盖旧孔
            covered = set()
            for k, p in enumerate(phrases):
                for r, t in p.holes:
                    covered.add((starts[k] + r, t))
            if not existing.issubset(covered):
                return
            span = starts[-1] + phrases[-1].width - starts[0] + 1
            if best_span is None or span < best_span:
                best_span = span
                best_starts = starts[:]
            return
        for v in domains[i]:
            starts.append(v)
            rec(i + 1, starts)
            starts.pop()

    rec(0, [])
    if best_span is None:
        return None
    return {"span": best_span, "starts": best_starts}
