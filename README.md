# 🎵 打孔纸带编曲工坊（Paper Tape Arranger）

用一条打过孔的纸带编排新曲的 Flask 网页应用。填写纸带列数（≤500）、音轨数（≤20）、
已有孔坐标和按演奏顺序排列的乐句（≤12 句，每句用**相对列号 + 音轨**标孔），
求解器在“乐句不重叠、相邻两句空列不超过所填上限、每个旧孔都与新曲列/音轨对齐”的
约束下，找出**从首孔到末孔占列最少**的整句平移排法；孔位图上标出待打格，
点格即可把实打孔**合批**写入 SQLite（同一格一批只存最后状态、停手自动保存、
未入账格单独标明），点重排先落盘点击前改动再用整带实打孔求解；求解期间的
后续改动可在结果到达前入账、留到下一轮；结果与最新孔位不一致时保留最新孔位、
收起待打标记并提示重排；批次任一格写入失败则整批回滚、红标留待重试且本轮不求解。
排不成时给出无解原因、保留实打孔并清除待打标记。使用 Docker Compose 一键启动，
可直接从孔位图完成整套演示。

---

## 一、快速启动

### 推荐：Docker Compose

```bash
docker compose up --build
# 浏览器打开 http://localhost:8000
```

- 容器内以非 root 用户运行 gunicorn（1 worker + 4 threads，适配 SQLite）。
- SQLite 数据库位于容器内 `/app/data/tape.db`，由 Compose 命名卷
  `paper-tape-data` 持久化；`docker compose down` 不删卷，加 `-v` 才会删除。
- 镜像内置健康检查 `GET /api/health`。

### 本地直接运行（开发/测试）

```bash
python3 -m pip install -r requirements.txt
# 方式一：gunicorn（与容器 CMD 一致）
python3 -m gunicorn --bind 0.0.0.0:8000 --workers 1 --threads 4 app.server:app
# 方式二：Flask 内置服务器
python3 -m app.server
```

数据库路径可用环境变量 `TAPE_DB_PATH` 覆盖（默认 `<仓库>/data/tape.db`）。

---

## 二、操作流程（对应题目闭环）

1. **纸带与约束**：填写纸带列数（1–500）、音轨数（1–20）、
   相邻乐句最大空列数（0–500，即“所填上限”；`0` 表示两句首尾相接）。
2. **已有孔坐标**：每行一个 `列,音轨`（均从 1 开始，支持 `列 音轨`、中文逗号等），
   可留空。排曲时这些坐标会幂等写入 SQLite，成为“全部实打孔”的一部分。
3. **编排乐句**：最多 12 张乐句卡，顺序即演奏顺序；每张卡逐行填写
   `相对列,音轨`，右侧有句内孔位预览，卡片左边框/序号颜色与孔位图中该句
   待打格颜色一一对应。
4. **排曲**：点击“① 排曲：最少占列”。结果区给出最少占列数、首/末孔列、
   每句平移后的起始列与全部孔坐标、相邻两句空列数核对表；孔位图用
   彩色虚线格标出**待打格**（按乐句着色）。
5. **点格补记/删孔（默认手动模式：合批写入）**：
   勾选框“补记后自动重排”**默认关闭**。此时左键点击孔位图任意格不会立即发请求，
   而是在本地把该格的最终意图（补记 `add` / 删孔 `remove`）记入合批队列：
   - **同格一批只存最后状态**：同一停手窗口内对同一格连续补记、撤销、删孔、再补记，
     队列里只保留最后一个动作；
   - **停手自动保存**：停止操作约 0.6 秒后，整批 ops 经
     `POST /api/batch-punches` 一次性写入；服务端在**单个 SQLite 事务**内执行
     UPSERT/DELETE，并再次按格去重（兜底），因此 12 次连点 = **1 个 HTTP 请求、
     1 个事务、12 条写语句**（旧的逐格 `/api/punches` 路径则是 12 个请求/事务）；
   - **未入账格子单独标明**：已改未存的补记格显示琥珀斜纹 + 角点（`is-dirty-add`，
     `data-save="queued"`），待删格显示红杠虚线（`is-dirty-del`），保存中为
     `data-save="saving"` 脉冲；地图下方状态条实时显示“合并 N 格 / 保存中 / 已保存”。
   - 点击待打格即记录计划内打孔，点击空格可补记计划外的真实孔；开启“删除实打孔”
     模式或在实打孔上右键可删孔。同一批内补记后立刻删同一格，最终以删除为准。
6. **点“② 用 SQLite 全部实打孔重排”的完整时序**：
   1. 若存在上一批失败、尚未重试的格子 → **直接拦截，本轮不求解**，表单区与状态条
      提示先点“重试整批保存”；
   2. `flushAll()` 取消防抖并串行排空队列：**这次点击之前**的全部改动先整批落盘
      （批次串行，保存在途时仍可继续点格，新改动进入下一批，不会乱序覆盖）；
   3. 再发 `POST /api/arrange`，服务端把表单旧孔幂等并入后，以 SQLite 中**保存后的
      整带实打孔**为硬约束求解；响应的 `actual_holes` 即“求解时快照”；
   4. 结果等待期间用户**后点的改动**继续走合批队列；结果到达时前端再排空队列并
      `GET /api/state` 取最新权威孔位，与求解快照逐格对账；
   5. 若两者**一致** → 正常渲染新排法与待打格；若**不一致**（求解期间孔位变了）→
      **保留最新孔位**（不用旧响应覆盖 `state.actual`）、把旧结果的 `pending_holes`
      清空并标 `stale`（孔位图彩色待打层收起、计划格转为普通网格）、结果面板显示
      琥珀色 stale 说明、地图上方弹出漂移横幅“孔位与求解时不同”，列出多/少的格子，
      点“按最新孔位重新排曲”即进入下一轮（自动重排勾选时会自动再来一轮）。
   - 后点但在本轮快照之后才入账的改动，按约定**留到下一轮排曲**使用。
7. **整批失败与重试**：批次中任一格写入失败（如磁盘/约束/触发器故障），服务端事务
   回滚整批并返回 HTTP 500 + `rolled_back:true` + 全部 `failed_ops`；前端把该批快照
   移入 `state.failed`，三格（及同批其他格）全部加红圈 `is-dirty-fail` 与 `!` 角标，
   状态条变红并出现“重试整批保存”。失败批未清空前点排曲不会发 `/api/arrange`；
   点重试后整批重新提交，成功即转实打样式。
8. **无解处理**：若约束不可行，页面显示中文无解原因，待打层清空、
   待打计数归零，SQLite 中的实打孔全部保留并继续绘制。
9. “清空全部实打孔”按钮（带确认）可清空 SQLite 与本地待存队列，便于换场景/重测。

页面打开时会先 `GET /api/state`，把 SQLite 中已有的实打孔直接画在图上，
因此重启容器/服务后记录不丢。

---

## 三、排曲模型与算法

### 坐标与约束（求解器内部为 0 基）

- 纸带 `C` 列 × `T` 音轨；所有网页/API/DB 坐标为 1 基。
- 乐句 `i` 的相对孔集合 `P_i={(r,t)}`，按最左孔归一化（最左孔 `r=0`），
  `W_i=max r` 为该句列跨度。
- `s_i`：乐句 `i` 最左孔的绝对列（整句平移量），孔落到 `(s_i+r, t)`。
- 按演奏顺序自左向右，乐句列区间不重叠；相邻空列数
  `gap_i = s_{i+1} - (s_i + W_i) - 1` 满足 `0 ≤ gap_i ≤ G`：

  ```
  L_i = W_i + 1 ≤ s_{i+1} - s_i ≤ U_i = W_i + 1 + G
  ```

- 每个旧孔 `(c,t)` 必须被某乐句的同轨孔覆盖：
  `∃ i, (r,t)∈P_i ⇒ s_i = c - r`。
- 目标：`min span = s_{n-1} + W_{n-1} - s_0 + 1`（首孔到末孔的占列数）。

### 求解方法（`app/solver.py`，纯标准库）

1. 前置必要条件快速拒绝：旧孔超出纸带、旧孔音轨无任何乐句使用、
   旧孔数 > 计划孔总数、乐句宽度/链长超出纸带等。
2. 把每个旧孔建成“覆盖约束”，候选方式是若干 `(乐句 i, 平移 s_i=v)` 等式；
   用链上差分边界传播（前后向不动点）维护各句平移区间。
3. 回溯搜索：每次选当前可行候选最少的未覆盖旧孔分支（MRV），
   分支后做边界传播与覆盖约束单元强制；冲突即剪枝，状态去重。
4. 每个节点用 **O(n·C) 滑动窗口单调队列 DP** 求当前区间下的最小跨度补全
   （同时作为分支限界下界），找到可行叶节点即更新最优；
   分支按 `(乐句, 平移)` 排序保证结果确定性。
5. 搜索设 20 万节点安全上限，触顶返回明确的“规模超限”提示，绝不返回错误排法。

正确性由 `tests/test_solver.py` 中 **400 组小规模随机实例与暴力枚举
（全偏移组合）逐组对照 span** 保证；另含换位代数场景、空列上限冲突、
音轨缺失、越界、确定性等专项用例。

---

## 四、HTTP API

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/` | 网页 |
| `GET` | `/api/health` | 健康检查（含 DB 路径与实打孔数） |
| `GET` | `/api/state` | SQLite 全部实打孔 `{punches:[[col,track],...], detail:[...]}` |
| `POST` | `/api/arrange` | 校验并求解；表单 `existing_holes` 幂等写入 SQLite 后，以全部实打孔为约束；响应 `actual_holes` 为求解时快照 |
| `POST` | `/api/punches` | 旧版单格/批量补记：`{"col":c,"track":t}` 或 `{"cells":[[c,t],...]}`（保留兼容） |
| `POST` | `/api/batch-punches` | **合批写入**：`{"ops":[{"col":c,"track":t,"action":"add\|remove"},...]}`（也接受 `[c,t,"add"]`）；同格最后动作生效，整批单事务；成功返回全量 `punches` 与 `batch:{cells,adds,removes}`；坐标非法 400 且不写库；事务失败 500 + `rolled_back:true` |
| `DELETE` | `/api/punches` | 删除：JSON `{col,track}` / `{cells}` 或 query `?col=&track=` |
| `POST` | `/api/reset` | 清空全部实打孔 |

`POST /api/batch-punches` 请求示例（12 次连点在前端合并后的形态；同格以最后动作准）：

```json
{
  "ops": [
    {"col": 1, "track": 1, "action": "add"},
    {"col": 2, "track": 1, "action": "add"},
    {"col": 7, "track": 1, "action": "add"},
    {"col": 7, "track": 1, "action": "remove"}
  ]
}
```

失败响应（整批回滚，前端据此保留红标待重试）：

```json
{"ok": false, "rolled_back": true, "error": "整批 4 格写入失败，事务已全部回滚……",
 "failed_ops": [{"col": 1, "track": 1, "action": "add"}, "..."]}
```

`POST /api/arrange` 请求示例：

```json
{
  "columns": 20, "tracks": 1, "max_gap": 5,
  "existing_holes": [{"col": 6, "track": 1}],
  "phrases": [
    {"name": "A", "holes": [{"col": 1, "track": 1}]},
    {"name": "B", "holes": [{"col": 1, "track": 1}]}
  ]
}
```

有解响应关键字段：`solvable:true`、`span_columns`、`first_col/last_col`、
`placements[].start_col/shift/holes[]`、`gaps[]`、`planned_holes`、
`actual_holes`（SQLite 全量）、`pending_holes = planned - actual`。
无解响应为 HTTP 200 + `solvable:false` + 中文 `reason`，且
`pending_holes:[]`、`placements:[]`，`actual_holes` 照常返回。
输入非法返回 HTTP 400 + `{ok:false,error:"中文原因"}`。

---

## 五、目录结构

```
.
├── Dockerfile              # python:3.12-slim + gunicorn，非 root，健康检查
├── docker-compose.yml      # 8000 端口 + tape-data 命名卷
├── requirements.txt        # Flask 3.1.3 / gunicorn 27.0.1
├── .dockerignore / .gitignore
├── app/
│   ├── __init__.py
│   ├── solver.py           # 排曲 CSP + DP + 分支限界（含暴力对照预言机）
│   ├── storage.py          # SQLite punches 表 CRUD（WAL）+ apply_cell_batch 单事务合批
│   └── server.py           # Flask 路由、坐标/限额校验、/api/batch-punches 原子合批
├── templates/index.html     # 单页界面（合批状态条、漂移横幅、新图例）
├── static/app.js           # 乐句编辑、孔位图渲染、SaveBatcher 合批队列、
│                           # 漂移对账、点格/删孔、重排、无解展示
├── static/styles.css       # 样式（含 12 乐句配色、粘性标尺、待入账/失败标记）
├── data/.gitkeep           # 本地 SQLite 目录（db 文件被 gitignore）
└── tests/
    ├── test_solver.py      # 求解器单测 + 400 组暴力 fuzz
    ├── test_api.py         # Flask test_client + 临时 SQLite 的 8 个 API 测试
    ├── test_batching.py    # 合批 8 测：同格最后状态、单事务计数、触发器整批回滚、
    │                       #   API 400/500/重试（CountingConn 统计 commit/写语句）
    ├── verify_flow.py      # 对运行中服务的 31 项 HTTP 端到端实测脚本
    ├── verify_batching.py  # 合批三项实测（写库次数/重排前后改同格/整批失败回滚）25 项
    └── js/
        └── batch_dom_test.js  # jsdom 加载真实 index.html+app.js：mock 协议 47 项
                               #   （合批请求数、同格合并、漂移时序、失败重试、在途改孔）
                               #   与 --live 真实服务 8 项（真实点击 + 触发器回滚）
```

---

## 六、交付前验证记录（本次合批改造，本环境实际执行）

> 沙箱内**没有 docker / docker compose / dockerd，也无 root**（已全盘查找，
> 仅有 Node 镜像自带的 `docker-entrypoint.sh`，非 Docker 运行时），因此仍未能
> 在此机器真正 `docker compose build/up`；改为用与 Dockerfile CMD **完全相同**
> 的 gunicorn 27.0.1（1 worker + 4 threads）、按 `requirements.txt` 同版本
> （Flask 3.1.3）在独立 venv 起服务实测；Compose/Dockerfile 另经 YAML 解析与
> 一致性断言，容器 HEALTHCHECK 同款 `urllib` 探针实测退出码 0。
> 运行时：Python 3.11.2、Node v22.23.4、jsdom 24.1.3（装在工作区外
> `/tmp/jsdom-verify`，测试脚本本身入库于 `tests/js/`）。

### 实测矩阵（完工前最后一次全量运行，全部通过）

| 层 | 命令 | 结果 |
|---|---|---|
| Python 自动化 | `/tmp/tape-venv/bin/python -m unittest discover -s tests` | **27/27 OK**（求解器 11 含 400 组暴力 fuzz；旧 API 8；新增合批 8） |
| 旧链路 HTTP E2E | `python tests/verify_flow.py http://127.0.0.1:8012` | **31/31 PASS**（原有排曲/换位/无解/上限链路无回归） |
| 合批 HTTP 实测 | `python tests/verify_batching.py http://127.0.0.1:8012` | **25/25 PASS** |
| 前端协议（jsdom mock） | `NODE_PATH=/tmp/jsdom-verify/node_modules node --no-warnings tests/js/batch_dom_test.js` | **50/50 PASS**（A 合批计数/B 漂移时序/C 失败重试/D 在途改孔/E 自动模式） |
| 前端 + 真实服务 | `... batch_dom_test.js --live http://127.0.0.1:8012` | **8/8 PASS**（真实点击、真实 gunicorn、真实 SQLite 触发器回滚/重试） |

合计 **141 项断言/测试全部通过**。

### 题目要求三项关键实测的具体数字与证据

1. **实测连点的写库次数**：jsdom `--live` 中对真实页面连续点击 12 个不同格，
   拦截页面 `fetch` 计数：`/api/batch-punches` **仅 1 个请求**（0.6s 停手防抖
   合批），随后 `GET /api/state` 核对 SQLite 落库 12 孔。后端用 `CountingConn`
   代理统计同一批：**1 个数据连接（=1 个事务）、12 条写语句、1 次 commit、
   0 次 rollback**（`tests/test_batching.py::test_burst_is_single_transaction...`
   断言）。对照旧路径逐格 `POST /api/punches`：`verify_batching [1]` 实测
   12 次连点 = **12 个 HTTP 请求、12 个独立事务**。同格 `add→remove→add`
   一批的服务端 stats 为 `{cells:1,adds:1,removes:0}`，最终只存最后状态；
   jsdom 场景 A 另测同一防抖窗口内 `add (15,1)` → 开删除模式 → 再点同一格，
   第二批请求体只有 1 条 `(15,1,"remove")`，该格从未入库、总数保持 12。
2. **重排前后改同一格**：jsdom 场景 B 用“第二轮 arrange 响应挂起”精确复现
   时序。目标格 `X=(12,4)` 第一轮为待打；**重排前**点击 X 补记，批次入账后
   X 变为 `is-actual is-planned-actual`；点②发起第二轮（其求解快照
   `actual_holes=[[6,2],[10,3],[12,4]]` 含 X），请求在途时切删除模式再点
   **同一格 X**，删除批次先入账（最新库不含 X）；放行第二轮后前端对账
   快照 ≠ 最新 → 断言：漂移横幅出现且文案点名“少 1 格（12·4）”、图上
   `.is-pending` 数量归零（**收起待打标记**）、X 的类既非 `is-actual` 也非
   `is-pending`（**保留最新删除孔位**）、`lastResult.stale===true`、
   结果面板出现 `.stale-banner`、统计行提示重新排曲；点“按最新孔位重新排曲”
   触发第三轮（mock 返回与最新库一致的结果）后 X 恢复待打、横幅隐藏。
   HTTP 层 `verify_batching [2]` 用最小换位场景（20×1、G=5、旧孔 (6,1)、
   两个单孔句）验证：首排 `[6,7]`、X=(7,1) 待打；重排前 X 合批补记 →
   第二轮以保存后的 `{(6,1),(7,1)}` 求解仍为 `[6,7]` 且 X 移出待打；
   结果后对 X 删孔入账，第二轮快照 `[(6,1),(7,1)]` 与最新 `[(6,1)]`
   判异（即前端漂移判据）；第三轮用最新整带 `{(6,1)}` 求解，X 重新成为
   待打——**后点改动留到下一轮排曲再用**。场景 D 额外验证“等待保存时继续
   改孔”：第一批 `add(5,5)` 被闸门挂起时，排队 `remove(5,5)+add(6,6)`
   进入串行的第二批；两批完成后最终库恰为 `{(6,6)}`，证明同格跨批顺序与
   不丢更新。
3. **整批保存失败（整批回滚、留待重试、这轮不求解）**：
   - 后端单测用 SQLite 触发器 `BEFORE INSERT ON punches WHEN NEW.col=37
     BEGIN SELECT RAISE(ABORT,...) END` 让批次第 2 格失败：
     `apply_cell_batch([(11,1,add),(37,1,add),(12,1,add)])` 抛出
     `sqlite3.Error`，同批先插入的 (11,1) 与未执行的 (12,1) **均不在库**；
     CountingConn 测得失败连接 **rollback=1、commit=0**。API 实测返回
     **HTTP 500 + `ok:false` + `rolled_back:true` + 3 个 `failed_ops`**，
     `GET /api/state` 为 `[]`；非法坐标（999）/非法动作/空 ops 在路由校验
     阶段返回 400 且完全不触库。
   - 真实服务 E2E（`verify_batching [3]`，对 gunicorn 打开的同一个
     `/tmp/tape-final/tape.db` 建触发器）复现同一链路；删触发器后同批
     重试 → 200，库为 `[[11,1],[12,1],[37,1]]`，期间 `/api/health` 正常。
   - 真实 UI（jsdom live，`node:sqlite` 建/删触发器）：页面连点
     `(20,1),(22,1),(21,1)`（故障列 22）→ 三个格子带
     `data-save="failed"` 与 `is-dirty-fail` 红圈 `!` 角标、状态条
     `data-state="error"`、“重试整批保存”按钮出现，真实库 count=0；
     删除触发器后点重试 → 3 格全部入账并转实打样式。mock 场景 C 另断言：
     失败批仍在 `failed` 中时点“① 排曲”，**页面不发出 `/api/arrange`**
     （`arrangeCalls=0`），表单错误区提示先重试；重试成功后排曲正常发出。

### 回归与交付物核对

- 原有求解器 11 个测试（含 400 组随机小实例与暴力枚举最优 span 逐组一致、
  换位代数、G=0 冲突、音轨缺失、越界、确定性）与旧 API 8 测全部继续通过；
  `verify_flow.py` 31 项全绿，保留关键旧链路证据：示例表单排曲 span=10、
  6 个待打格；补记 `(8,1)` 后换位 `[6,7]→[6,8]`（span 2→3）；两类无解
  中文原因且实打孔保留；500×20×12 句无旧孔 span=60、毫秒级。
- `node --check static/app.js` 通过；`python3 -m py_compile app/*.py
  tests/*.py` 通过；`docker-compose.yml` 经 PyYAML 解析并断言
  build context=`.`/dockerfile、`8000:8000`、`TAPE_DB_PATH=/app/data/tape.db`、
  `tape-data:/app/data` 与命名卷 `paper-tape-data`；`Dockerfile` 断言
  `python:3.12-slim`、依赖固定版本、非 root `tape`(uid 10001)、
  HEALTHCHECK、CMD `gunicorn ... app.server:app` 一致；容器同款健康探针
  对实测服务退出码 0。
- 本次所有运行期数据库均通过 `TAPE_DB_PATH` 指向 `/tmp` 临时目录，
  仓库 `data/` 下无 db 产物；`data/*.db*` 已被 `.gitignore` 忽略。

复现实验（依赖装在工作区之外；jsdom 脚本已入库，CI 可直接调用）：

```bash
# 1) Python 依赖（与 requirements.txt 同版本；本机用 /tmp/tape-venv）
python3 -m venv /tmp/tape-venv
/tmp/tape-venv/bin/pip install Flask==3.1.3 gunicorn==27.0.1
# 2) 起服务（与 Dockerfile CMD 相同；交付环境直接 docker compose up --build）
TAPE_DB_PATH=/tmp/tape-demo/tape.db /tmp/tape-venv/bin/gunicorn \
  --bind 127.0.0.1:8000 --workers 1 --threads 4 --timeout 60 app.server:app
# 3) 后端测试 + 两套 HTTP 实测
/tmp/tape-venv/bin/python -m unittest discover -s tests -v
/tmp/tape-venv/bin/python tests/verify_flow.py http://127.0.0.1:8000
/tmp/tape-venv/bin/python tests/verify_batching.py http://127.0.0.1:8000
# 4) 前端 jsdom 协议测试（mock，无需服务；jsdom 装在独立空目录）
mkdir -p /tmp/jsdom-verify && npm install --prefix /tmp/jsdom-verify jsdom@24.1.3
NODE_PATH=/tmp/jsdom-verify/node_modules node --no-warnings tests/js/batch_dom_test.js
# 5) 前端连通真实服务（含真实 SQLite 触发器回滚/重试）
NODE_PATH=/tmp/jsdom-verify/node_modules node --no-warnings \
  tests/js/batch_dom_test.js --live http://127.0.0.1:8000
```

---

## 七、未完成项 / 已知限制（如实说明）

- **未在本沙箱实际执行 `docker compose up --build`**：环境中没有 Docker
  运行时/CLI/daemon 且无 root 权限（全盘未找到 docker/podman/buildah）；
  Compose/Dockerfile 已做 YAML 与指令一致性静态核对，容器 CMD 已用
  `requirements.txt` 同版本依赖的 gunicorn 1w/4t 在本机实测，HEALTHCHECK
  同款探针通过。在具备 Docker 的环境中建议先跑一次 `docker compose up --build`
  做最终确认（首次构建需从 PyPI 拉依赖）。
- **未做真实浏览器像素级视觉验证/截图**：前端协议与事件级行为由入库的
  `tests/js/batch_dom_test.js` 在 jsdom 中加载真实 `index.html`/`app.js`
  验证（mock 时序 50 项 + 连通真实 gunicorn/SQLite 8 项，含 fetch 计数、
  触发器失败与重试），但未在 Chromium 中核对滚动/粘性表头、斜纹/红标/
  动画的实际像素渲染；待打格底色仍使用 `color-mix()`（现代浏览器支持，
  并保留 `rgba` 降级底色）。
- 合批队列是**单页面前端队列**：同一浏览器标签内的连点按要求合批；多标签页
  同时操作同一库时，各页队列独立、服务端单事务与 SQLite 锁（WAL +
  busy_timeout 15s）保证不损坏，但跨页的“求解快照漂移”对账只在各自收到
  结果时触发提示，不做跨页实时协同。应用定位仍为**单工坊单磁带**：一个
  SQLite 库、无多项目隔离、无登录鉴权；多场景测试用页面“清空全部实打孔”
  或 `POST /api/reset` 隔离。
- 自动重排勾选时，每批合批保存成功后会自动触发一轮排曲；若排曲进行中又有
  批次提交，会在本轮结束后补一轮（`autoQueued`）。该路径有场景 E 的
  jsdom 覆盖（单次点击→1 次 arrange、无风暴），但未做长时间高频自动模式
  压测。
- 求解器为精确搜索 + 安全节点上限：题目规定的输入规模（≤12 句、≤500 列、
  ≤20 轨）与常规音乐孔位密度下性能充裕（原验证中 104 个反推大实例最慢
  529ms）；若一次性填入上万旧孔且乐句也极密集，可能触发 20 万节点上限并
  返回“请减少数据/拆分乐句”的提示（不会给出错误排法）。
- 未附带 CI 工作流文件；`tests/` 下 Python 测试、两套 HTTP 脚本与
  `tests/js/batch_dom_test.js` 均可直接纳入 CI（jsdom 需 `npm i jsdom`）。
