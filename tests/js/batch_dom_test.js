#!/usr/bin/env node
/* 孔位图合批协议的 jsdom DOM 实测。
 *
 * 两种模式：
 *   node --no-warnings tests/js/batch_dom_test.js                # 纯 mock fetch，确定性协议测试
 *   node --no-warnings tests/js/batch_dom_test.js --live URL    # fetch 代理到真实运行的服务
 *                                                              # （含真实 SQLite、触发器失败注入）
 *
 * mock 模式覆盖：
 *   A. 12 连点 → 恰好 1 个 /api/batch-punches 请求（12 ops）；同格 add→delete
 *      在同一窗口内合并为第二批里的 1 条 remove（最后状态生效）。
 *   B. 重排前后改同一格 (12,4)：第一次排曲后补记 X；点②发起第二轮且响应
 *      挂起期间删除 X；第二轮结果到达时对账发现求解快照含 X、最新库不含 X
 *      → 保留最新孔位、收起全部待打标记、显示漂移提示；点提示按钮第三轮恢复。
 *   C. 整批 500 → 3 格红标 is-dirty-fail、状态条出现“重试”；失败未处理时
 *      点排曲不发 /api/arrange；mock 恢复后点重试 → 一批成功、3 格入账。
 *
 * 依赖 jsdom（安装在 /tmp/jsdom-verify）：
 *   NODE_PATH=/tmp/jsdom-verify/node_modules node --no-warnings tests/js/batch_dom_test.js
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");
const nodeFetch = globalThis.fetch;

const ROOT = path.resolve(__dirname, "..", "..");
const HTML_SOURCE = fs.readFileSync(path.join(ROOT, "templates", "index.html"), "utf8");
const APP_JS = fs.readFileSync(path.join(ROOT, "static", "app.js"), "utf8");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) {
    pass += 1;
    console.log(`  [PASS] ${name}`);
  } else {
    fail += 1;
    console.log(`  [FAIL] ${name}${detail ? ` :: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  }
}

async function waitFor(fn, { timeout = 5000, interval = 20, label = "" } = {}) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeout) {
    try {
      const value = fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(interval);
  }
  throw new Error(`waitFor 超时：${label}${lastError ? `（${lastError.message}）` : ""}`);
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return payload;
    },
  };
}

function loadPage(fetchImpl, { url = "http://localhost/" } = {}) {
  const html = HTML_SOURCE.replace(
    '<script src="/static/app.js" defer></script>',
    `<script>${APP_JS}<\/script>`
  );
  const dom = new JSDOM(html, {
    url,
    runScripts: "dangerously",
    pretendToBeVisual: true,
    beforeParse(window) {
      window.fetch = fetchImpl;
      window.confirm = () => true;
    },
  });
  const { window } = dom;
  return {
    dom,
    window,
    document: window.document,
    tape: () => window.__tape,
    clickCell(c, t) {
      const el = this.document.querySelector(`.cell[data-c="${c}"][data-t="${t}"]`);
      if (!el) throw new Error(`找不到格子 (${c},${t})`);
      el.click();
    },
    cellClass(c, t) {
      return this.document.querySelector(`.cell[data-c="${c}"][data-t="${t}"]`)?.className || "";
    },
  };
}

function keyOf(c, t) {
  return `${c},${t}`;
}
function dbToPunches(db) {
  return [...db]
    .map((k) => k.split(",").map(Number))
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}
function batchCalls(calls) {
  return calls.filter((c) => c.url.includes("/api/batch-punches"));
}
function arrangeCalls(calls) {
  return calls.filter((c) => c.url === "/api/arrange" || c.url.endsWith("/api/arrange"));
}

/* ---------------- 场景 D：保存在途时继续改孔，跨批顺序不丢更新 ---------------- */

async function scenarioEditDuringSave() {
  console.log("\n[D] 批次在途时继续改同一格/新格：串行批次保证最终状态正确");
  const calls = [];
  const db = new Set();
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const fetchImpl = async (rawUrl, options = {}) => {
    const url = String(rawUrl);
    const method = (options.method || "GET").toUpperCase();
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method, body });
    if (url.includes("/api/state") && method === "GET") {
      return jsonResponse({ ok: true, punches: dbToPunches(db), count: db.size });
    }
    if (url.includes("/api/batch-punches") && method === "POST") {
      if (batchCalls(calls).length === 1) await firstGate; // 卡住第一批，模拟慢保存
      for (const op of body.ops) {
        const k = keyOf(op.col, op.track);
        if (op.action === "add") db.add(k);
        else db.delete(k);
      }
      return jsonResponse({ ok: true, punches: dbToPunches(db) });
    }
    return jsonResponse({ ok: false, error: "unhandled " + url }, 404);
  };

  const page = loadPage(fetchImpl, { url: "http://edit-during-save.example/" });
  await waitFor(() => page.tape(), { label: "__tape" });
  await waitFor(() => page.document.getElementById("dbStatus").textContent.includes("0"));
  const tape = page.tape();
  const doc = page.document;

  // 第一笔：(5,5) 补记 → 防抖后第一批发出并挂起
  page.clickCell(5, 5);
  await waitFor(() => batchCalls(calls).length === 1, { label: "第一批发出" });
  await waitFor(() => tape.state.inFlight.size === 1, { label: "第一批在途" });
  check("在途格显示 saving 标记",
    doc.querySelector('.cell[data-c="5"][data-t="5"]').getAttribute("data-save") === "saving");

  // 等待保存期间继续改孔：删除同一格（进入第二批），再补记另一个格
  doc.getElementById("deleteModeBtn").click();
  page.clickCell(5, 5);
  doc.getElementById("deleteModeBtn").click(); // 关删除模式
  page.clickCell(6, 6);
  check("在途同格的删除意图进入新一批 pending",
    tape.state.pending.get("5,5")?.want === false);
  check("新格补记意图进入 pending", tape.state.pending.get("6,6")?.want === true);

  // 放行第一批（其快照是 add (5,5)）
  releaseFirst();
  await waitFor(() => tape.state.actual.has("5,5"), { label: "第一批入账" });

  // 第二批（含 (5,5) remove 与 (6,6) add）随后发出
  await waitFor(() => batchCalls(calls).length === 2, { label: "第二批发出" });
  await waitFor(() => tape.state.pending.size === 0 && tape.state.inFlight.size === 0, {
    label: "队列排空",
  });
  await sleep(300);

  const secondOps = batchCalls(calls)[1].body.ops;
  check("第二批包含同格 (5,5) remove 与新格 (6,6) add",
    secondOps.length === 2 &&
      secondOps.some((o) => o.col === 5 && o.track === 5 && o.action === "remove") &&
      secondOps.some((o) => o.col === 6 && o.track === 6 && o.action === "add"),
    secondOps);
  check("串行批次后最终库只有 (6,6)：第一批 add 的 (5,5) 被第二批删除",
    db.size === 1 && db.has("6,6") && !db.has("5,5"), dbToPunches(db));
  check("前端真值与库一致且无失败",
    tape.state.actual.size === 1 && tape.state.actual.has("6,6") && tape.state.failed.size === 0);
  page.dom.window.close();
}

/* ---------------- 场景 E：勾选自动重排时，合批成功后自动来一轮 ---------------- */

async function scenarioAutoMode() {
  console.log("\n[E] 自动重排勾选：合批保存成功后自动触发排曲，且无请求风暴");
  const srv = defaultMockServer();
  const page = loadPage(srv.fetchImpl);
  await waitFor(() => page.tape(), { label: "__tape" });
  await waitFor(() => page.document.getElementById("dbStatus").textContent.includes("0"));
  const doc = page.document;

  doc.getElementById("autoRearrange").checked = true;
  page.clickCell(9, 1); // 一次点击 → 合批 → 保存成功 → maybeAutoRearrange
  await waitFor(() => batchCalls(srv.calls).length === 1, { label: "自动模式批次" });
  await waitFor(() => arrangeCalls(srv.calls).length === 1, { label: "自动 arrange" });
  await sleep(900); // 越过防抖窗口，确认没有连锁重复排曲
  check("一批保存后恰好自动发出 1 次 /api/arrange",
    arrangeCalls(srv.calls).length === 1, arrangeCalls(srv.calls).length);
  check("自动排曲使用了合批后的库（批次 1 个、格子 1 个）",
    batchCalls(srv.calls).length === 1 && srv.db.has("9,1"));
  check("页面无未处理失败", page.tape().state.failed.size === 0);
  page.dom.window.close();
}

/* ---------------- mock 路由 ---------------- */

function defaultMockServer({ failNextBatches = 0, arrangePayload = null } = {}) {
  const calls = [];
  const db = new Set();
  const state = { failNextBatches, arrangeCount: 0 };

  const fetchImpl = async (rawUrl, options = {}) => {
    const url = String(rawUrl);
    const method = (options.method || "GET").toUpperCase();
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method, body, at: Date.now() });

    if (url.includes("/api/state") && method === "GET") {
      return jsonResponse({ ok: true, punches: dbToPunches(db), count: db.size });
    }
    if (url.includes("/api/batch-punches") && method === "POST") {
      if (state.failNextBatches > 0) {
        state.failNextBatches -= 1;
        return jsonResponse(
          { ok: false, rolled_back: true, error: "注入故障：整批写入失败，事务已回滚" },
          500
        );
      }
      for (const op of body.ops) {
        const k = keyOf(op.col, op.track);
        if (op.action === "add") db.add(k);
        else db.delete(k);
      }
      return jsonResponse({ ok: true, punches: dbToPunches(db), batch: { cells: body.ops.length } });
    }
    if (url.endsWith("/api/arrange") && method === "POST") {
      state.arrangeCount += 1;
      if (arrangePayload) return jsonResponse(arrangePayload(db));
      return jsonResponse({ ok: true, solvable: true, span_columns: 1, first_col: 1, last_col: 1,
        actual_holes: dbToPunches(db), actual_count: db.size, planned_holes: [], pending_holes: [],
        pending_count: 0, placements: [], gaps: [], max_gap: 3 });
    }
    return jsonResponse({ ok: false, error: `mock 未处理路径 ${method} ${url}` }, 404);
  };

  return { calls, db, state, fetchImpl };
}

/* ---------------- 场景 A：连点合批写库次数 + 同格最后状态 ---------------- */

async function scenarioBurst() {
  console.log("\n[A] 12 连点合批：写库请求次数与同格最后状态");
  const srv = defaultMockServer();
  const page = loadPage(srv.fetchImpl);
  await waitFor(() => page.tape(), { label: "__tape 钩子" });
  await waitFor(() => page.document.getElementById("dbStatus").textContent.includes("0"), {
    label: "初始 state 加载",
  });

  check("孔位图渲染 24×6=144 格", page.document.querySelectorAll(".cell").length === 144);

  for (let c = 1; c <= 12; c += 1) page.clickCell(c, 1);
  const tape = page.tape();
  check("12 次连点在本地合并为 12 个待存意图", tape.state.pending.size === 12, tape.state.pending.size);
  check("12 格立即显示待入账斜纹标记",
    page.document.querySelectorAll('.cell[data-save="queued"].is-dirty-add').length === 12);

  await waitFor(() => batchCalls(srv.calls).length === 1, { label: "第一批发出" });
  await waitFor(() => tape.state.actual.size === 12, { label: "批次响应更新真值" });
  await sleep(800); // 超过一个防抖窗口，确认没有额外请求

  const bcs = batchCalls(srv.calls);
  check("连点 12 格只产生 1 次合批写库 HTTP 请求", bcs.length === 1, bcs.length);
  check("没有走旧的单格 /api/punches 接口",
    !srv.calls.some((c) => c.url.includes("/api/punches") && !c.url.includes("batch")));
  check("唯一批次请求体含 12 个 op", bcs[0].body.ops.length === 12, bcs[0].body.ops.length);
  check("12 个 op 全部为 add", bcs[0].body.ops.every((o) => o.action === "add"));
  check("模拟 SQLite 最终有 12 个孔", srv.db.size === 12, dbToPunches(srv.db));
  check("12 格转为已入账实打样式",
    page.document.querySelectorAll(".cell.is-actual").length === 12);
  check("状态条显示 saved", page.document.getElementById("saveBar").dataset.state === "saved",
    page.document.getElementById("saveBar").dataset.state);

  // 同一格 (15,1)：补记后立刻切删除模式再点 → 同一合批窗口内最后状态=remove
  page.clickCell(15, 1);
  page.document.getElementById("deleteModeBtn").click();
  page.clickCell(15, 1);
  check("同格两次操作后本地意图为 remove（最后状态）",
    tape.state.pending.get("15,1")?.want === false, tape.state.pending.get("15,1"));
  await waitFor(() => batchCalls(srv.calls).length === 2, { label: "第二批发出" });
  await sleep(700);

  const bcs2 = batchCalls(srv.calls);
  check("合批窗口结束后共 2 个批次请求", bcs2.length === 2, bcs2.length);
  const secondOps = bcs2[1].body.ops;
  check("第二批只含同格 1 条 op", secondOps.length === 1, secondOps);
  check("该 op 是 (15,1) remove（同格只存最后状态）",
    secondOps[0].col === 15 && secondOps[0].track === 1 && secondOps[0].action === "remove",
    secondOps[0]);
  check("(15,1) 从未入库，库中仍为 12 孔", !srv.db.has("15,1") && srv.db.size === 12, dbToPunches(srv.db));
  check("无失败批次", tape.state.failed.size === 0);
  page.dom.window.close();
}

/* ---------------- 场景 B：重排前后改同一格 + 结果漂移对账 ---------------- */

function createDriftServer() {
  const calls = [];
  const db = new Set(["6,2", "10,3"]);
  let arrangeRound = 0;
  let releaseRound2;
  const round2Gate = new Promise((resolve) => {
    releaseRound2 = resolve;
  });
  const X = [12, 4];
  const planned = [
    [6, 2], [10, 3], [12, 4], [7, 1], [8, 1],
  ];

  const respR1 = () =>
    jsonResponse({
      ok: true, solvable: true, columns: 24, tracks: 6, max_gap: 3,
      span_columns: 12, first_col: 6, last_col: 12,
      actual_holes: [[6, 2], [10, 3]], actual_count: 2,
      planned_holes: planned.map((p) => p.slice()),
      pending_holes: [[12, 4], [7, 1], [8, 1]], pending_count: 3,
      placements: [
        { phrase_index: 0, name: "乐句1", start_col: 6, shift: 5, width: 6,
          holes: [{ col: 6, track: 2 }, { col: 8, track: 1 }, { col: 12, track: 4 }] },
        { phrase_index: 1, name: "乐句2", start_col: 7, shift: 6, width: 3,
          holes: [{ col: 10, track: 3 }, { col: 7, track: 1 }] },
      ],
      gaps: [{ after_phrase: 0, prev_last_col: 12, next_first_col: 7, empty_columns: 0, max_allowed: 3 }],
    });

  const respR2 = () =>
    jsonResponse({
      ok: true, solvable: true, columns: 24, tracks: 6, max_gap: 3,
      span_columns: 12, first_col: 6, last_col: 12,
      // 第二轮求解快照 = 点击前已保存的状态（含“重排前”对 X 的补记）
      actual_holes: [[6, 2], [10, 3], [12, 4]], actual_count: 3,
      planned_holes: planned.map((p) => p.slice()),
      pending_holes: [[7, 1], [8, 1]], pending_count: 2,
      placements: [
        { phrase_index: 0, name: "乐句1", start_col: 6, shift: 5, width: 6,
          holes: [{ col: 6, track: 2 }, { col: 8, track: 1 }, { col: 12, track: 4 }] },
        { phrase_index: 1, name: "乐句2", start_col: 7, shift: 6, width: 3,
          holes: [{ col: 10, track: 3 }, { col: 7, track: 1 }] },
      ],
      gaps: [{ after_phrase: 0, prev_last_col: 12, next_first_col: 7, empty_columns: 0, max_allowed: 3 }],
    });

  const fetchImpl = async (rawUrl, options = {}) => {
    const url = String(rawUrl);
    const method = (options.method || "GET").toUpperCase();
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ url, method, body });

    if (url.includes("/api/state") && method === "GET") {
      return jsonResponse({ ok: true, punches: dbToPunches(db), count: db.size });
    }
    if (url.includes("/api/batch-punches") && method === "POST") {
      for (const op of body.ops) {
        const k = keyOf(op.col, op.track);
        if (op.action === "add") db.add(k);
        else db.delete(k);
      }
      return jsonResponse({ ok: true, punches: dbToPunches(db) });
    }
    if (url.endsWith("/api/arrange") && method === "POST") {
      arrangeRound += 1;
      if (arrangeRound === 1) return respR1();
      if (arrangeRound === 2) {
        await round2Gate; // 测试在“求解期间”完成对同一格的删孔后再放行
        return respR2();
      }
      // 第三轮：按最新库（X 已删）求解，X 重新成为待打
      return respR1();
    }
    return jsonResponse({ ok: false, error: "unexpected " + url }, 404);
  };

  return { calls, db, get arrangeRound() { return arrangeRound; }, releaseRound2, fetchImpl };
}

async function scenarioDrift() {
  console.log("\n[B] 重排前后改同一格 → 结果漂移对账、收起待打、提示重排");
  const srv = createDriftServer();
  const page = loadPage(srv.fetchImpl, { url: "http://drift.example/" });
  await waitFor(() => page.tape(), { label: "__tape" });
  await waitFor(() => page.document.getElementById("dbStatus").textContent.includes("2"), {
    label: "初始 2 个实打孔",
  });
  const tape = page.tape();
  const doc = page.document;
  const xSelector = '.cell[data-c="12"][data-t="4"]';

  // 第一轮排曲
  doc.getElementById("arrangeBtn").click();
  await waitFor(() => srv.arrangeRound === 1, { label: "第一轮 arrange" });
  await waitFor(() => doc.querySelectorAll(".cell.is-pending").length === 3, { label: "3 个待打格" });
  check("目标格 X=(12,4) 在第一轮是待打格", doc.querySelector(xSelector).classList.contains("is-pending"));

  // —— 重排“前”改同一格 X：补记并入批保存 ——
  page.clickCell(12, 4);
  await waitFor(() => batchCalls(srv.calls).length === 1, { label: "X 补记批次" });
  await waitFor(() => tape.state.actual.has("12,4"), { label: "X 补记入账" });
  check("重排前补记 X 后，X 变为已实打+计划内绿环",
    doc.querySelector(xSelector).classList.contains("is-actual") &&
      doc.querySelector(xSelector).classList.contains("is-planned-actual"),
    page.cellClass(12, 4));

  // 点②发起第二轮；服务端响应故意挂起（模拟求解在途）
  doc.getElementById("rearrangeBtn").click();
  await waitFor(() => srv.arrangeRound === 2, { label: "第二轮 arrange 已发出" });
  check("第二轮请求发出后按钮进入 busy", doc.getElementById("rearrangeBtn").disabled === true);

  // —— 求解期间（结果未回）对“同一格 X”再改：删除，合批入账 ——
  doc.getElementById("deleteModeBtn").click();
  page.clickCell(12, 4);
  await waitFor(() => batchCalls(srv.calls).length === 2, { label: "X 删除批次" });
  await waitFor(() => !tape.state.actual.has("12,4"), { label: "X 删除入账" });
  check("求解期间的后点改动已写入模拟库（X 被删）", !srv.db.has("12,4"), dbToPunches(srv.db));

  // 放行第二轮结果（其求解快照仍含 X）
  srv.releaseRound2();

  await waitFor(() => !doc.getElementById("driftBanner").hidden, { label: "漂移横幅出现" });
  const detail = doc.getElementById("driftDetail").textContent;
  check("漂移提示说明最新孔位比求解快照少 1 格且点名 (12·4)",
    detail.includes("少 1") && detail.includes("12·4"), detail);
  check("漂移横幅含“按最新孔位重新排曲”按钮",
    !doc.getElementById("driftRearrangeBtn").hidden);
  check("旧待打标记已全部收起（图上无 is-pending）",
    doc.querySelectorAll(".cell.is-pending").length === 0);
  check("X 保留最新状态：不是实打、也不是待打",
    !doc.querySelector(xSelector).classList.contains("is-actual") &&
      !doc.querySelector(xSelector).classList.contains("is-pending"),
    page.cellClass(12, 4));
  check("旧结果被标记 stale 且 pending 清空",
    tape.state.lastResult?.stale === true && tape.state.lastResult.pending_count === 0);
  check("统计行提示重新排曲", doc.getElementById("mapStats").textContent.includes("重新排曲"));
  check("结果面板出现 stale 说明", doc.querySelector(".stale-banner") !== null);

  // 点漂移提示按钮 → 第三轮用最新孔位求解，X 重新成为待打
  doc.getElementById("driftRearrangeBtn").click();
  await waitFor(() => srv.arrangeRound === 3, { label: "第三轮 arrange" });
  await waitFor(() => doc.querySelectorAll(".cell.is-pending").length === 3, { label: "第三轮待打恢复" });
  check("漂移横幅已收起", doc.getElementById("driftBanner").hidden === true);
  check("第三轮后 X 重新标为待打", doc.querySelector(xSelector).classList.contains("is-pending"));
  page.dom.window.close();
}

/* ---------------- 场景 C：整批失败回滚 + 留待重试 + 失败时不求解 ---------------- */

async function scenarioFailure() {
  console.log("\n[C] 整批保存失败：红标保留、重试按钮、失败时本轮不求解");
  const srv = defaultMockServer({ failNextBatches: 1 });
  const page = loadPage(srv.fetchImpl);
  await waitFor(() => page.tape(), { label: "__tape" });
  await waitFor(() => page.document.getElementById("dbStatus").textContent.includes("0"));
  const tape = page.tape();
  const doc = page.document;

  for (const [c, t] of [[20, 1], [21, 1], [22, 1]]) page.clickCell(c, t);
  await waitFor(() => tape.state.failed.size === 3, { label: "3 格进入 failed" });

  check("失败批恰好 1 个 HTTP 请求且返回 500", batchCalls(srv.calls).length === 1);
  check("3 格带 is-dirty-fail 红标 + data-save=failed",
    doc.querySelectorAll('.cell[data-save="failed"].is-dirty-fail').length === 3);
  check("状态条为 error 态", doc.getElementById("saveBar").dataset.state === "error");
  check("“重试整批保存”按钮出现", doc.getElementById("retrySaveBtn").hidden === false);
  check("本地已确认真值仍为空（失败批未入账）", tape.state.actual.size === 0);
  check("3 格失败意图保留", ["20,1", "21,1", "22,1"].every((k) => tape.state.failed.has(k)));

  // 有失败批时点排曲 → 前端拦截，不发 /api/arrange
  doc.getElementById("arrangeBtn").click();
  await sleep(150);
  check("存在失败批次时点击排曲不发出 /api/arrange（这轮不求解）",
    arrangeCalls(srv.calls).length === 0, arrangeCalls(srv.calls).length);
  check("表单错误区提示先重试",
    !doc.getElementById("formError").hidden &&
      doc.getElementById("formError").textContent.includes("重试整批保存"),
    doc.getElementById("formError").textContent);

  // mock 故障已一次性解除 → 点重试
  doc.getElementById("retrySaveBtn").click();
  await waitFor(() => tape.state.failed.size === 0 && tape.state.actual.size === 3, {
    label: "重试批次成功",
  });
  await sleep(200);
  const bcs = batchCalls(srv.calls);
  check("重试产生第二个批次请求（共 2 个）", bcs.length === 2, bcs.length);
  check("重试批次携带同样 3 格 add",
    bcs[1].body.ops.length === 3 && bcs[1].body.ops.every((o) => o.action === "add"),
    bcs[1].body.ops);
  check("状态条恢复 saved、重试按钮隐藏",
    doc.getElementById("saveBar").dataset.state === "saved" &&
      doc.getElementById("retrySaveBtn").hidden === true);
  check("3 格转为实打样式", doc.querySelectorAll(".cell.is-actual").length === 3);

  // 重试成功后再排曲 → 正常发出 arrange
  doc.getElementById("arrangeBtn").click();
  await waitFor(() => arrangeCalls(srv.calls).length === 1, { label: "重试后 arrange" });
  await waitFor(() => doc.getElementById("formError").hidden === true);
  page.dom.window.close();
}

/* ----------------  live 模式：真实服务 + 真实 SQLite ---------------- */

async function scenarioLive(base) {
  console.log(`\n[LIVE] 对真实服务 ${base} 做孔位图合批实测`);
  const health = await nodeFetch(`${base}/api/health`).then((r) => r.json());
  check("真实服务健康", health.ok === true, health);
  const dbPath = health.db_path;
  console.log(`    服务端 DB：${dbPath}（punches=${health.punches}）`);

  await nodeFetch(`${base}/api/reset`, { method: "POST" });

  const liveCalls = [];
  const fetchImpl = async (rawUrl, options = {}) => {
    const target = new URL(String(rawUrl), base).href;
    liveCalls.push({ url: String(rawUrl), method: (options.method || "GET").toUpperCase() });
    return nodeFetch(target, options);
  };
  const page = loadPage(fetchImpl, { url: `${base}/` });
  await waitFor(() => page.tape(), { label: "__tape" });
  await waitFor(() => page.document.getElementById("dbStatus").textContent.includes("0"), {
    label: "live state 加载",
    timeout: 8000,
  });
  const tape = page.tape();

  // 12 连点
  for (let c = 1; c <= 12; c += 1) page.clickCell(c, 1);
  await waitFor(() => liveCalls.filter((c) => c.url.includes("/api/batch-punches")).length === 1, {
    label: "live 第一批",
    timeout: 8000,
  });
  await waitFor(() => tape.state.actual.size === 12, { label: "live 真值 12" });
  await sleep(900);
  const liveBatch = liveCalls.filter((c) => c.url.includes("/api/batch-punches"));
  check("真实服务下 12 连点只产生 1 次合批请求", liveBatch.length === 1, liveCalls.map((c) => c.url));
  const state1 = await nodeFetch(`${base}/api/state`).then((r) => r.json());
  check("真实 SQLite 中落库 12 孔", state1.count === 12, state1.punches);

  // 同格 add→delete 合批（地图默认 24 列，用 15 列）
  page.clickCell(15, 1);
  page.document.getElementById("deleteModeBtn").click();
  page.clickCell(15, 1);
  await waitFor(() => liveCalls.filter((c) => c.url.includes("/api/batch-punches")).length === 2, {
    label: "live 第二批",
  });
  await sleep(700);
  const state2 = await nodeFetch(`${base}/api/state`).then((r) => r.json());
  check("同格最后状态 remove：(15,1) 不在库，总数仍 12",
    state2.count === 12 && !state2.punches.some(([c, t]) => c === 15 && t === 1), state2.punches);

  // 真实 SQLite 触发器注入整批失败 → UI 红标 + 重试 → 成功
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch (err) {
    console.log("  [SKIP] node:sqlite 不可用，跳过触发器失败注入：" + err.message);
    page.dom.window.close();
    return;
  }
  await nodeFetch(`${base}/api/reset`, { method: "POST" });
  const sqlite = new DatabaseSync(dbPath);
  sqlite.exec("DROP TRIGGER IF EXISTS jsdom_live_fail;");
  sqlite.exec(
    "CREATE TRIGGER jsdom_live_fail BEFORE INSERT ON punches " +
      "WHEN NEW.col = 22 BEGIN SELECT RAISE(ABORT, 'jsdom injected failure'); END;"
  );

  const page2 = loadPage(fetchImpl, { url: `${base}/` });
  await waitFor(() => page2.tape(), { label: "page2 hook" });
  await waitFor(() => page2.document.getElementById("dbStatus").textContent.includes("0"), {
    label: "page2 state",
  });
  const tape2 = page2.tape();
  for (const [c, t] of [[20, 1], [22, 1], [21, 1]]) page2.clickCell(c, t);
  await waitFor(() => tape2.state.failed.size === 3, { label: "live 失败批回滚", timeout: 8000 });
  const stateFail = await nodeFetch(`${base}/api/state`).then((r) => r.json());
  check("触发器导致整批回滚：真实 SQLite 无任何新孔", stateFail.count === 0, stateFail.punches);
  check("UI 三格红标待重试",
    page2.document.querySelectorAll('.cell.is-dirty-fail').length === 3);
  check("重试按钮可见", page2.document.getElementById("retrySaveBtn").hidden === false);

  sqlite.exec("DROP TRIGGER IF EXISTS jsdom_live_fail;");
  sqlite.close();

  page2.document.getElementById("retrySaveBtn").click();
  await waitFor(() => tape2.state.failed.size === 0 && tape2.state.actual.size === 3, {
    label: "live 重试成功",
    timeout: 8000,
  });
  const stateRetry = await nodeFetch(`${base}/api/state`).then((r) => r.json());
  check("重试后整批 3 格入库（含故障列 22）",
    stateRetry.count === 3 &&
      [[20, 1], [21, 1], [22, 1]].every((p) => stateRetry.punches.some(([c, t]) => c === p[0] && t === p[1])),
    stateRetry.punches);

  await nodeFetch(`${base}/api/reset`, { method: "POST" });
  page.dom.window.close();
  page2.dom.window.close();
}

async function main() {
  const liveIdx = process.argv.indexOf("--live");
  if (liveIdx >= 0) {
    const base = process.argv[liveIdx + 1] || "http://127.0.0.1:8000";
    await scenarioLive(base.replace(/\/$/, ""));
  } else {
    await scenarioBurst();
    await scenarioDrift();
    await scenarioFailure();
    await scenarioEditDuringSave();
    await scenarioAutoMode();
  }
  console.log(`\n== jsdom 合批实测结果：${pass} 通过 / ${fail} 失败 ==`);
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error("测试脚本异常：", err);
  process.exit(2);
});
