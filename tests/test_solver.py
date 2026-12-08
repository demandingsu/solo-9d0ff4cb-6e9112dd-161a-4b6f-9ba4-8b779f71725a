"""求解器单元测试：确定性场景 + 小规模暴力枚举对照 fuzz。

运行：PYTHONPATH=/tmp/pylibs python3 -m unittest tests.test_solver -v
（无第三方依赖，仅用 unittest）
"""

import random
import unittest

from app.solver import brute_force_solve, solve_arrangement


def phrase(holes, name="P"):
    """holes: [(相对列(1基语义会在路由转换；这里直接给0基相对), 音轨0基)]"""
    return {"name": name, "holes": list(holes)}


class SolverBasicTests(unittest.TestCase):
    def test_single_phrase_no_existing_compresses_to_min_span(self):
        # 一句，孔在相对 0..3 列（W=3），无旧孔；最优起始列 0，占 4 列
        res = solve_arrangement(
            columns=20, tracks=4, max_gap=5,
            existing=[],
            phrase_specs=[phrase([(0, 0), (2, 1), (3, 0)], "only")],
        )
        self.assertTrue(res["solvable"], res.get("reason"))
        self.assertEqual(res["span_columns"], 4)
        self.assertEqual(res["first_col"], 1)
        self.assertEqual(res["last_col"], 4)
        self.assertEqual(res["placements"][0]["start_col"], 1)
        # 所有孔都在第 1..4 列
        cols = {h["col"] for h in res["placements"][0]["holes"]}
        self.assertEqual(cols, {1, 3, 4})

    def test_two_phrases_default_zero_gap(self):
        # 两句都是单孔（W=0），G=0：必须首尾相邻，span=2
        res = solve_arrangement(
            columns=20, tracks=1, max_gap=0,
            existing=[],
            phrase_specs=[phrase([(0, 0)], "A"), phrase([(0, 0)], "B")],
        )
        self.assertTrue(res["solvable"], res.get("reason"))
        self.assertEqual(res["span_columns"], 2)
        self.assertEqual(
            [(p["start_col"], p["holes"][0]["col"]) for p in res["placements"]],
            [(1, 1), (2, 2)],
        )
        self.assertEqual(res["gaps"][0]["empty_columns"], 0)

    def test_gap_cap_forces_spacing_through_anchors(self):
        # 两个单孔句；旧孔分别钉在 0 基列 5 与 9（1基 6 与 10）。
        # 覆盖组合：A->col5, B->col9，差 4；G=1 要求差 <= W+1+G=2 -> 无解。
        unsat = solve_arrangement(
            columns=20, tracks=1, max_gap=1,
            existing=[(5, 0), (9, 0)],
            phrase_specs=[phrase([(0, 0)], "A"), phrase([(0, 0)], "B")],
        )
        self.assertFalse(unsat["solvable"])
        self.assertTrue(unsat["reason"])

        ok = solve_arrangement(
            columns=20, tracks=1, max_gap=4,
            existing=[(5, 0), (9, 0)],
            phrase_specs=[phrase([(0, 0)], "A"), phrase([(0, 0)], "B")],
        )
        self.assertTrue(ok["solvable"], ok.get("reason"))
        self.assertEqual(ok["span_columns"], 5)  # 列 6..10
        self.assertEqual(ok["placements"][0]["holes"][0]["col"], 6)
        self.assertEqual(ok["placements"][1]["holes"][0]["col"], 10)
        self.assertEqual(ok["gaps"][0]["empty_columns"], 3)

    def test_existing_track_not_in_any_phrase_is_unsat(self):
        res = solve_arrangement(
            columns=10, tracks=4, max_gap=2,
            existing=[(2, 3)],  # 音轨 4（0基3）没有任何乐句使用
            phrase_specs=[phrase([(0, 0), (1, 1)], "A")],
        )
        self.assertFalse(res["solvable"])
        self.assertIn("音轨 4", res["reason"])

    def test_existing_outside_tape_is_unsat(self):
        res = solve_arrangement(
            columns=5, tracks=2, max_gap=1,
            existing=[(9, 0)],
            phrase_specs=[phrase([(0, 0)], "A")],
        )
        self.assertFalse(res["solvable"])
        self.assertIn("超出当前纸带范围", res["reason"])

    def test_too_many_existing_holes_is_unsat(self):
        # 一个单孔句只有 1 个计划孔，却有 3 个旧孔
        res = solve_arrangement(
            columns=10, tracks=1, max_gap=0,
            existing=[(0, 0), (1, 0), (2, 0)],
            phrase_specs=[phrase([(0, 0)], "A")],
        )
        self.assertFalse(res["solvable"])
        self.assertIn("总共只有 1 个孔", res["reason"])

    def test_phrase_wider_than_tape_is_unsat(self):
        res = solve_arrangement(
            columns=3, tracks=1, max_gap=0,
            existing=[],
            phrase_specs=[phrase([(0, 0), (5, 0)], "wide")],  # W=5
        )
        self.assertFalse(res["solvable"])

    def test_supplementary_punch_causes_reposition(self):
        """核心“补记后换位”代数场景。

        C=20,T=1,G=5，两个单孔乐句 A/B（W=0，间距差 ∈ [1,6]）。
        初始旧孔 E0={0基(5,0)}（1基列6）：最优 A 在列6、B 在列7
        （span=2，确定性分支优先把锚给 A）。
        补记一个额外实打孔 (7,0)（1基列8，初始排法中它是空列格）后，
        两个锚 {5,7} 只能 A->5、B->7，于是 B 从 1基列7 移到列8，
        span 变为 3。
        """
        specs = [phrase([(0, 0)], "A"), phrase([(0, 0)], "B")]
        first = solve_arrangement(20, 1, 5, [(5, 0)], specs)
        self.assertTrue(first["solvable"], first.get("reason"))
        self.assertEqual(first["span_columns"], 2)
        self.assertEqual(first["placements"][0]["holes"][0]["col"], 6)
        self.assertEqual(first["placements"][1]["holes"][0]["col"], 7)

        second = solve_arrangement(20, 1, 5, [(5, 0), (7, 0)], specs)
        self.assertTrue(second["solvable"], second.get("reason"))
        self.assertEqual(second["span_columns"], 3)
        self.assertEqual(second["placements"][0]["holes"][0]["col"], 6)
        self.assertEqual(second["placements"][1]["holes"][0]["col"], 8)
        self.assertEqual(second["gaps"][0]["empty_columns"], 1)

    def test_all_old_holes_are_covered_by_result(self):
        specs = [
            phrase([(0, 0), (2, 1), (4, 0)], "A"),  # W=4
            phrase([(0, 1), (1, 2), (3, 0)], "B"),  # W=3
        ]
        # 由已知可行排法反推旧孔：sA=2、gap=1 => sB=8
        # A 孔：(2,0),(4,1),(6,0)；B 孔：(8,1),(9,2),(11,0)
        existing = [(2, 0), (4, 1), (9, 2), (11, 0)]
        res = solve_arrangement(30, 3, 4, existing, specs)
        self.assertTrue(res["solvable"], res.get("reason"))
        self.assertEqual(res["span_columns"], 10)  # 0基列 2..11
        planned = {tuple(h) for h in res["planned_holes"]}
        for c, t in existing:
            self.assertIn([c + 1, t + 1], [list(x) for x in planned])
        # 链约束与空列上限
        self.assertEqual(res["gaps"][0]["empty_columns"], 1)
        for g in res["gaps"]:
            self.assertGreaterEqual(g["empty_columns"], 0)
            self.assertLessEqual(g["empty_columns"], 4)
        # 边界
        self.assertGreaterEqual(res["first_col"], 1)
        self.assertLessEqual(res["last_col"], 30)

    def test_deterministic_same_input_same_output(self):
        specs = [
            phrase([(0, 0), (1, 0), (3, 1)], "A"),
            phrase([(0, 1), (2, 0)], "B"),
            phrase([(0, 0), (2, 2)], "C"),
        ]
        existing = [(2, 0), (5, 1), (8, 0)]
        r1 = solve_arrangement(40, 3, 3, existing, specs)
        r2 = solve_arrangement(40, 3, 3, existing, specs)
        self.assertEqual(r1["span_columns"], r2["span_columns"])
        self.assertEqual(
            [p["start_col"] for p in r1["placements"]],
            [p["start_col"] for p in r2["placements"]],
        )


class FuzzOracleTests(unittest.TestCase):
    def test_random_small_instances_match_brute_force(self):
        rng = random.Random(20261207)
        for trial in range(400):
            C = rng.randint(1, 8)
            T = rng.randint(1, 3)
            G = rng.randint(0, 3)
            n = rng.randint(1, 3)
            specs = []
            for i in range(n):
                # 随机乐句：1..4 个孔，相对列 0..C-1（可能比带宽）
                k = rng.randint(1, 4)
                holes = set()
                for _ in range(k):
                    holes.add((rng.randint(0, C - 1), rng.randint(0, T - 1)))
                specs.append({"name": f"P{i}", "holes": list(holes)})
            # 随机旧孔：0..6 个
            m = rng.randint(0, 6)
            existing = set()
            for _ in range(m):
                existing.add((rng.randint(0, C - 1), rng.randint(0, T - 1)))

            got = solve_arrangement(C, T, G, list(existing), specs)
            oracle = brute_force_solve(C, G, existing, specs)

            if oracle is None:
                self.assertFalse(
                    got["solvable"],
                    f"trial {trial}: solver found solution but brute force says none\n"
                    f"C={C} T={T} G={G} E={sorted(existing)} specs={specs}\n"
                    f"got={got}",
                )
            else:
                self.assertTrue(
                    got["solvable"],
                    f"trial {trial}: solver unsat but oracle span={oracle['span']}\n"
                    f"C={C} T={T} G={G} E={sorted(existing)} specs={specs}\n"
                    f"reason={got.get('reason')}",
                )
                self.assertEqual(
                    got["span_columns"],
                    oracle["span"],
                    f"trial {trial}: span mismatch\n"
                    f"C={C} T={T} G={G} E={sorted(existing)} specs={specs}\n"
                    f"solver={got['span_columns']} starts="
                    f"{[p['shift'] for p in got['placements']]} "
                    f"oracle={oracle['span']} starts={oracle['starts']}",
                )


if __name__ == "__main__":
    unittest.main(verbosity=2)
