# 🎵 打孔纸带编曲工坊（Paper Tape Arranger）

用一条打过孔的纸带编排新曲的 Flask 网页应用。填写纸带列数（≤500）、音轨数（≤20）、
已有孔坐标和按演奏顺序排列的乐句（≤12 句，每句用**相对列号 + 音轨**标孔），
求解器在“乐句不重叠、相邻两句空列不超过所填上限、每个旧孔都与新曲列/音轨对齐”的
约束下，找出**从首孔到末孔占列最少**的整句平移排法；孔位图上标出待打格，
点格即可把实打孔补记进 SQLite，再用全部实打孔重排。排不成时给出无解原因、
保留实打孔并清除待打标记。使用 Docker Compose 一键启动。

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
5. **点格补记实打孔**：左键点击孔位图任意格即把该坐标写入 SQLite
   （`source=click`），格子立即变为实打样式；点击待打格即记录计划内打孔，
   点击空格可补记计划外的真实孔。开启“删除实打孔”模式或在实打孔上右键可删除。
6. **用全部实打孔重排**：点击“② 用 SQLite 全部实打孔重排”（或勾选
   “补记后自动重排”）。服务端以 SQLite 中**所有**实打孔（表单旧孔 +
   历次点格补记）为硬约束重新求最优排法。
7. **无解处理**：若约束不可行，页面显示中文无解原因，待打层清空、
   待打计数归零，SQLite 中的实打孔全部保留并继续绘制。
8. “清空全部实打孔”按钮（带确认）可清空 SQLite，便于换场景/重测。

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
| `POST` | `/api/arrange` | 校验并求解；表单 `existing_holes` 幂等写入 SQLite 后，以全部实打孔为约束 |
| `POST` | `/api/punches` | 补记：`{"col":c,"track":t}` 或 `{"cells":[[c,t],...]}` |
| `DELETE` | `/api/punches` | 删除：JSON `{col,track}` / `{cells}` 或 query `?col=&track=` |
| `POST` | `/api/reset` | 清空全部实打孔 |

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
│   ├── storage.py          # SQLite punches 表与 CRUD（WAL）
│   └── server.py           # Flask 路由、坐标/限额校验、API
├── templates/index.html     # 单页界面
├── static/app.js           # 乐句编辑、孔位图渲染、点格补记、重排、无解展示
├── static/styles.css       # 样式（含 12 乐句配色、粘性标尺/音轨标签）
├── data/.gitkeep           # 本地 SQLite 目录（db 文件被 gitignore）
└── tests/
    ├── test_solver.py      # 求解器单测 + 400 组暴力 fuzz
    ├── test_api.py         # Flask test_client + 临时 SQLite 的 8 个 API 测试
    └── verify_flow.py      # 对运行中服务的 31 项 HTTP 端到端实测脚本
```

---

## 六、交付前验证记录（本环境实际执行）

> 沙箱内**没有 docker / docker compose 可执行文件、也无 root**，
> 因此未能在此机器上真正 `docker compose build/up`；改为用与 Dockerfile
> 完全相同的 gunicorn 命令、按 `requirements.txt` 同版本依赖在本地起服务实测。

1. **后端自动化测试**：`PYTHONPATH=/tmp/pylibs:/workspace python3 -m unittest discover -s tests`
   → **19 个测试全部 OK**（求解器 11 个，含 400 组随机小实例与暴力枚举
   最优 span 逐组一致；API 8 个，覆盖排曲、SQLite 写入、点格后重排、
   换位、无解保留数据、400 校验、删除/重置、坐标越界）。
2. **HTTP 端到端实测**：`python3 tests/verify_flow.py http://127.0.0.1:8000`
   → **31/31 PASS**，关键实测链路：
   - 示例表单（24 列×6 轨、2 句、2 个旧孔）排曲得最少占列 10
     （第 2–11 列）、6 个待打格；点击首个待打格 `(2,1)` 后
     `GET /api/state` 查到 SQLite 记录，重排后该格移出待打列表。
   - **补记后换位**：最小场景（20×1、G=5、两个单孔句、旧孔列 6）首次
     最优为 A=列6、B=列7（span=2）；补记额外实打孔 `(列8,轨1)` 后重排，
     结果变为 **A=列6、B=列8（span=3）**，脚本断言前后起始列确实不同且
     新排法覆盖全部实打孔。
   - **无解**：音轨 2 旧孔无乐句使用 → `solvable:false` + 中文原因，
     `pending_holes=[]`、摆放清空，`/api/state` 仍保留 `(5,2)`；
     另验证 G=0 且锚点相距 4 的搜索型无解。
   - **上限冒烟**：500 列 × 20 轨 × 12 句、无旧孔 → span=60（理论零空列最优），
     耗时约毫秒级（脚本阈值 5s）。
3. **前端 DOM 交互冒烟**：用 jsdom 加载真实 `index.html`/`app.js`，
   并把页面 `fetch` 代理到上述真实 gunicorn → **22/22 PASS、无未捕获 JS 错误**：
   渲染 2 张乐句卡与 24×6=144 格、排曲后 6 个待打格、点击 `(2,1)` 写入
   后端并变实打样式、本地待打数 6→5、重排后仍为 5；无解时红色横幅显示
   原因且待打格清零、SQLite 保留实打孔；删除模式开关正常。
4. **求解器规模压测**：60 组随机大实例（最高 500×20×12 句、400 旧孔）
   全部毫秒级返回（多为前置条件判无解，最慢 2.3ms）；另生成 104 个
   “先构造可行排法再反推旧孔”的较大实例，求解器**全部有解且 span 不劣于
   构造解**，最慢 529ms。
5. **交付文件核对**：`docker-compose.yml` 与 `Dockerfile` 经 YAML/指令
   静态解析核对（端口、卷、构建上下文、`app.server:app` 入口一致）；
   `node --check static/app.js`、`python3 -m py_compile` 全部通过；
   `git diff --check` 干净，运行期 `data/tape.db*` 已被 `.gitignore` 忽略。

复现实验：

```bash
# 终端 A：起服务（或 docker compose up --build）
PYTHONPATH=<flask安装目录> python3 -m gunicorn --bind 127.0.0.1:8000 app.server:app
# 终端 B：
python3 -m unittest discover -s tests -v
python3 tests/verify_flow.py http://127.0.0.1:8000
# jsdom 冒烟脚本在交付工作区之外的 /tmp/jsdom-smoke/smoke.js（依赖 jsdom）
```

---

## 七、未完成项 / 已知限制（如实说明）

- **未在本沙箱实际执行 `docker compose up --build`**：环境中没有 Docker
  运行时/CLI 且无 root 权限；Compose/Dockerfile 已做静态核对，容器启动命令
  已用同版本依赖在本机 gunicorn 实测通过。在具备 Docker 的环境中建议先跑一次
  `docker compose up --build` 做最终确认（首次构建需从 PyPI 拉依赖）。
- **未做真实浏览器像素级视觉验证/截图**：前端用 jsdom 做了 DOM 结构与
  事件级交互冒烟（并连通真实后端），但未在 Chromium 中核对滚动/粘性表头、
  配色与动画的实际渲染；待打格底色使用了 `color-mix()`（现代浏览器支持，
  并提供了 `rgba` 降级底色）。
- 应用定位为**单工坊单磁带**：一个 SQLite 库、无多项目隔离、无登录鉴权；
  多场景测试请用页面“清空全部实打孔”或 `POST /api/reset`（测试脚本即如此隔离）。
- 求解器为精确搜索 + 安全节点上限：题目规定的输入规模（≤12 句、≤500 列、
  ≤20 轨）与常规音乐孔位密度下性能充裕；若一次性填入上万旧孔且乐句也极密集，
  可能触发 20 万节点上限并返回“请减少数据/拆分乐句”的提示（不会给出错误排法）。
- 未附带 CI 工作流与前端自动化测试入库（jsdom 冒烟脚本位于临时目录）；
  `tests/` 下的 Python 测试与端到端脚本可直接纳入 CI。
