/* 打孔纸带编曲工坊前端逻辑（原生 JS，无构建依赖）。
 *
 * 手动模式（“补记后自动重排”勾选框关闭，即默认）下的合批协议：
 * 1. 点格/删孔只改本地意图表 state.pending（同格以最后一次意图为准），
 *    图上立即给出“待入账”单独标记（斜纹补记 / 红杠删孔）。
 * 2. 停止操作 BATCH_DEBOUNCE_MS 毫秒后，把整批 ops 用一个 POST
 *    /api/batch-punches 写入；服务端单事务落库，同格只存最后状态。
 * 3. 批次串行排队（SaveBatcher.chain）：保存在途时仍可继续改孔，
 *    新改动进入下一批；一批失败则整批回滚，快照移入 state.failed
 *    （红标 + 状态条“重试整批保存”），不自动重试。
 * 4. 点“① 排曲 / ② 重排”时，arrange() 先 flushAll() 把点击前的
 *    改动全部入账；若有失败批则本轮不求解。随后 POST /api/arrange，
 *    服务端以保存后的整带实打孔求解，响应里的 actual_holes 是求解快照。
 * 5. 结果到达后再排空求解期间后点的批次，并 GET /api/state 取最新
 *    权威孔位与求解快照对账：不一致 → 保留最新孔位、收起待打层、
 *    显示漂移提示并可一键重排（自动模式下直接再来一轮）。
 */
"use strict";

const PHRASE_COLORS = [
  "#e11d48", "#ea580c", "#ca8a04", "#16a34a", "#0d9488", "#0284c7",
  "#4f46e5", "#7c3aed", "#c026d3", "#db2777", "#65a30d", "#0891b2",
];
const MAX_PHRASES = 12;
const CELL_PX = 20;
const BATCH_DEBOUNCE_MS = 600;
const DEFAULT_SAVE_HINT =
  "关闭“点格补记后自动重排”时，连续点格的补记/删孔会在本地按格合并：同一格只保留最后状态，停手约 0.6 秒后整批写入 SQLite；尚未入账的格子用斜纹/红标单独标明。";

const state = {
  phrases: [], // { id, name, text }
  phraseSeq: 0,
  lastResult: null, // /api/arrange 最近一次已采纳的响应
  actual: new Set(), // "col,track"（1 基）：已确认入账的 SQLite 真值
  pending: new Map(), // "c,t" -> { c, t, want } 已改动、等待合批保存的最终意图
  failed: new Map(), // "c,t" -> { c, t, want, error } 上一批整批失败、回滚留待重试
  inFlight: new Map(), // "c,t" -> { c, t, want } 正在 HTTP 写入的批次快照
  deleteMode: false,
  saveState: "idle", // idle | saving | saved | error
  lastBatchCount: 0,
  lastBatchAt: 0,
  arrangeInFlight: false,
  autoQueued: false,
};

const $ = (id) => document.getElementById(id);
const cellKey = (c, t) => `${c},${t}`;

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const k of a) if (!b.has(k)) return false;
  return true;
}

/* ---------------- 坐标文本解析 ---------------- */

function parseCoordText(text) {
  const cells = [];
  const errors = [];
  String(text || "")
    .split(/\r?\n/)
    .forEach((line, idx) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return;
      const m = trimmed.match(/^([+-]?\d+)\s*[,，;；\t ]\s*([+-]?\d+)\s*$/);
      if (!m) {
        errors.push(`第 ${idx + 1} 行无法识别：“${trimmed}”（应为“列,音轨”）`);
        return;
      }
      cells.push([parseInt(m[1], 10), parseInt(m[2], 10)]);
    });
  return { cells, errors };
}

/* ---------------- 乐句卡片 ---------------- */

function addPhrase(initial) {
  if (state.phrases.length >= MAX_PHRASES) {
    showToast(`最多只能添加 ${MAX_PHRASES} 个乐句`, "err");
    return;
  }
  const id = ++state.phraseSeq;
  state.phrases.push({
    id,
    name: (initial && initial.name) || `乐句 ${state.phrases.length + 1}`,
    text: (initial && initial.text) || "",
  });
  renderPhraseCards();
}

function renderPhraseCards() {
  const list = $("phraseList");
  list.innerHTML = state.phrases
    .map((p, i) => {
      const color = PHRASE_COLORS[i % PHRASE_COLORS.length];
      return `
      <div class="phrase-card" data-id="${p.id}" style="--pc:${color}">
        <div class="phrase-card-head">
          <span class="phrase-order">第 ${i + 1} 句</span>
          <input type="text" class="phrase-name" data-id="${p.id}"
                 value="${escapeHtml(p.name)}" maxlength="40" aria-label="乐句名称">
          <button type="button" class="phrase-remove" data-id="${p.id}"
                  title="删除该乐句" aria-label="删除第 ${i + 1} 句">✕</button>
        </div>
        <div class="phrase-card-body">
          <textarea class="phrase-holes" data-id="${p.id}" rows="5" spellcheck="false"
            placeholder="相对列,音轨，每行一个&#10;例如：&#10;1,1&#10;3,1&#10;3,2">${escapeHtml(p.text)}</textarea>
          <div class="phrase-preview" data-preview="${p.id}"></div>
        </div>
      </div>`;
    })
    .join("");

  state.phrases.forEach((p, i) => renderPhrasePreview(p, i));
  $("addPhraseBtn").disabled = state.phrases.length >= MAX_PHRASES;
  $("phraseCountHint").textContent = `已添加 ${state.phrases.length} / ${MAX_PHRASES} 句（顺序即演奏顺序，排曲自左向右）。`;
}

function renderPhrasePreview(phrase, index) {
  const box = document.querySelector(`[data-preview="${phrase.id}"]`);
  if (!box) return;
  const { cells } = parseCoordText(phrase.text);
  const valid = cells.filter(([c, t]) => Number.isInteger(c) && Number.isInteger(t) && c >= 1 && t >= 1);
  if (!valid.length) {
    box.innerHTML = `<span class="preview-empty">孔预览</span>`;
    return;
  }
  const minCol = Math.min(...valid.map(([c]) => c));
  const maxCol = Math.max(...valid.map(([c]) => c));
  const maxTrack = Math.max(...valid.map(([, t]) => t));
  const stepX = 15;
  const stepY = 15;
  const pad = 8;
  const w = (maxCol - minCol + 1) * stepX + pad * 2;
  const h = maxTrack * stepY + pad * 2;
  const color = PHRASE_COLORS[index % PHRASE_COLORS.length];
  const dots = valid
    .map(([c, t]) => {
      const x = pad + (c - minCol) * stepX + stepX / 2;
      const y = pad + (t - 1) * stepY + stepY / 2;
      return `<circle cx="${x}" cy="${y}" r="4.2" fill="${color}"/>`;
    })
    .join("");
  box.innerHTML = `<svg viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="乐句孔位预览">${dots}</svg>`;
}

/* ---------------- 表单收集与校验 ---------------- */

function readNumber(id, label, lo, hi) {
  const raw = $(id).value;
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(n)) {
    return { error: `“${label}”必须是整数` };
  }
  if (n < lo || n > hi) {
    return { error: `“${label}”必须在 ${lo}..${hi} 之间（当前 ${n}）` };
  }
  return { value: n };
}

function validateForm() {
  const errors = [];
  const cols = readNumber("columns", "纸带列数", 1, 500);
  const tracks = readNumber("tracks", "音轨数", 1, 20);
  const gap = readNumber("maxGap", "相邻乐句最大空列", 0, 500);
  if (cols.error) errors.push(cols.error);
  if (tracks.error) errors.push(tracks.error);
  if (gap.error) errors.push(gap.error);

  const existingParsed = parseCoordText($("existingText").value);
  errors.push(...existingParsed.errors);
  for (const [c, t] of existingParsed.cells) {
    if (c < 1 || c > 500 || t < 1 || t > 20) {
      errors.push(`已有孔坐标 (${c}, ${t}) 超出 1..500 列 / 1..20 音轨范围`);
    } else if (!cols.error && !tracks.error && (c > cols.value || t > tracks.value)) {
      errors.push(`已有孔 (列 ${c}, 音轨 ${t}) 超出当前纸带 ${cols.value} 列 × ${tracks.value} 音轨`);
    }
  }

  if (state.phrases.length < 1) errors.push("至少需要一个乐句");
  if (state.phrases.length > MAX_PHRASES) errors.push(`乐句最多 ${MAX_PHRASES} 句`);

  const phrasesPayload = [];
  state.phrases.forEach((p, i) => {
    const parsed = parseCoordText(p.text);
    parsed.errors.forEach((msg) => errors.push(`第 ${i + 1} 句（${p.name || "未命名"}）：${msg}`));
    const holes = parsed.cells;
    if (!holes.length) errors.push(`第 ${i + 1} 句（${p.name || "未命名"}）没有有效孔`);
    holes.forEach(([c, t], hi2) => {
      if (c < 1 || c > 10000) errors.push(`第 ${i + 1} 句第 ${hi2 + 1} 个相对列号 (${c}) 无效（1..10000）`);
      if (t < 1 || t > 20) errors.push(`第 ${i + 1} 句第 ${hi2 + 1} 个音轨号 (${t}) 无效（1..20）`);
      else if (!tracks.error && t > tracks.value) {
        errors.push(`第 ${i + 1} 句含音轨 ${t}，超过当前音轨数 ${tracks.value}`);
      }
    });
    phrasesPayload.push({ name: p.name || `乐句 ${i + 1}`, holes: holes.map(([col, track]) => ({ col, track })) });
  });

  const payload = {
    columns: cols.value,
    tracks: tracks.value,
    max_gap: gap.value,
    existing_holes: existingParsed.cells.map(([col, track]) => ({ col, track })),
    phrases: phrasesPayload,
  };
  return { payload, errors };
}

/* ---------------- 合批保存队列 ---------------- */

class SaveBatcher {
  constructor() {
    this.timer = null;
    this.chain = Promise.resolve(); // 批次串行：保证同格跨批的先后顺序
    this.generation = 0; // reset（清空全部）时使在途响应失效
  }

  schedule(delay = BATCH_DEBOUNCE_MS) {
    this.cancelTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.requestDrain();
    }, delay);
  }

  cancelTimer() {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  requestDrain() {
    this.chain = this.chain
      .then(() => this.drainOnce())
      .catch((err) => {
        console.error("合批保存链异常：", err);
      });
    return this.chain;
  }

  reset() {
    this.generation += 1;
    this.cancelTimer();
    state.pending.clear();
    state.failed.clear();
    state.inFlight.clear();
    state.saveState = "idle";
    state.lastBatchCount = 0;
  }

  async drainOnce() {
    if (state.pending.size === 0) return { ok: true, flushed: 0 };
    const gen = this.generation;
    const snapshot = [];
    for (const [k, op] of state.pending) {
      snapshot.push({ key: k, col: op.c, track: op.t, want: op.want });
    }
    // 快照后立刻从 pending 摘除：请求期间的新改动进入下一批，不会混入本批
    for (const op of snapshot) state.pending.delete(op.key);
    state.inFlight = new Map(snapshot.map((op) => [op.key, { c: op.col, t: op.t, want: op.want }]));
    state.saveState = "saving";
    renderMap();

    const bodyOps = snapshot.map((op) => ({
      col: op.col,
      track: op.track,
      action: op.want ? "add" : "remove",
    }));
    try {
      const resp = await fetch("/api/batch-punches", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ops: bodyOps }),
      });
      const data = await resp.json().catch(() => null);
      if (gen !== this.generation) return { ok: false, reset: true };
      if (!resp.ok || !data || !data.ok) {
        throw new Error(data?.error || `批次保存失败（HTTP ${resp.status}）`);
      }
      // 成功：以服务端返回的全量实打孔为新真值
      state.actual = new Set((data.punches || []).map(([c, t]) => cellKey(c, t)));
      for (const op of snapshot) state.failed.delete(op.key);
      state.inFlight.clear();
      state.saveState = "saved";
      state.lastBatchCount = snapshot.length;
      state.lastBatchAt = Date.now();
      recomputeResultPending();
      renderMap();
      if (state.pending.size > 0) this.schedule(); // 在途期间又有连点 → 再开一个合批窗口
      maybeAutoRearrange();
      return { ok: true, count: snapshot.length };
    } catch (err) {
      if (gen !== this.generation) return { ok: false, reset: true };
      // 整批回滚（服务端单事务）：快照放回 failed 留待重试；
      // 若同格已有更新的 pending 意图，保留新意图，不用旧快照覆盖。
      state.inFlight.clear();
      for (const op of snapshot) {
        if (!state.pending.has(op.key)) {
          state.failed.set(op.key, {
            c: op.col,
            t: op.track,
            want: op.want,
            error: err.message,
          });
        }
      }
      state.saveState = "error";
      renderMap();
      showToast(
        `合批保存失败：本批 ${snapshot.length} 格已整批回滚、一格未入账，红标改动保留待重试。`,
        "err"
      );
      return { ok: false, error: err.message };
    }
  }

  /** 取消防抖并串行排空所有已排队批次；失败立即返回（批次留在 failed）。 */
  async flushAll() {
    this.cancelTimer();
    for (let guard = 0; guard < 500; guard += 1) {
      await this.chain;
      if (state.pending.size === 0 && state.inFlight.size === 0) {
        return {
          ok: state.failed.size === 0,
          error: state.failed.size > 0 ? "存在整批保存失败、待重试的格子" : null,
        };
      }
      const result = await this.requestDrain();
      if (result && result.ok === false && !result.reset) {
        return { ok: false, error: result.error || "批次保存失败" };
      }
    }
    return { ok: false, error: "保存队列排空超时" };
  }

  /** 用户点“重试整批保存”：把失败批重新并入 pending 并立即排空。 */
  retryFailed() {
    if (state.failed.size === 0) return;
    for (const [k, op] of Array.from(state.failed.entries())) {
      state.pending.set(k, { c: op.c, t: op.t, want: op.want });
    }
    state.failed.clear();
    state.saveState = "idle";
    renderMap();
    this.flushAll();
  }
}

const batcher = new SaveBatcher();

function setCellIntent(c, t, want) {
  const k = cellKey(c, t);
  if (state.failed.has(k)) state.failed.delete(k); // 新意图覆盖失败快照
  const cur = state.pending.get(k);
  if (cur && cur.want === want) return;
  state.pending.set(k, { c, t, want });
  state.saveState = "idle";
  renderMap();
  batcher.schedule();
}

/** 某格当前的渲染/判定视图：pending > failed > 在途快照 > SQLite 真值。 */
function cellView(k) {
  const p = state.pending.get(k);
  if (p) return { kind: p.want ? "dirty-add" : "dirty-del", save: "queued" };
  const f = state.failed.get(k);
  if (f) return { kind: f.want ? "dirty-add" : "dirty-del", save: "failed" };
  const g = state.inFlight.get(k);
  if (g) return { kind: g.want ? "dirty-add" : "dirty-del", save: "saving" };
  if (state.actual.has(k)) return { kind: "actual", save: null };
  return { kind: "empty", save: null };
}

function effectivePunched(k) {
  const view = cellView(k);
  return view.kind === "actual" || view.kind === "dirty-add";
}

function cellTitle(c, t, view, isPending) {
  const base = `列 ${c} · 音轨 ${t}`;
  if (view.kind === "actual") return `${base} — 实打孔（已入账 SQLite）`;
  if (view.kind === "dirty-add") {
    if (view.save === "failed") return `${base} — 待入账补记：整批保存失败已回滚，请点“重试整批保存”`;
    if (view.save === "saving") return `${base} — 待入账补记：正在整批写入 SQLite…`;
    return `${base} — 待入账补记：同批合并中，停手后自动保存`;
  }
  if (view.kind === "dirty-del") {
    if (view.save === "failed") return `${base} — 待入账删孔：整批保存失败已回滚，请点“重试整批保存”`;
    if (view.save === "saving") return `${base} — 待入账删孔：正在整批写入 SQLite…`;
    return `${base} — 待入账删孔：同批合并中，停手后自动保存`;
  }
  return `${base} — ${isPending ? "待打格（点击补记）" : "空格"}`;
}

function handleCellClick(c, t) {
  const k = cellKey(c, t);
  const view = cellView(k);

  if (state.deleteMode) {
    if (view.kind === "actual" || view.kind === "dirty-add") {
      setCellIntent(c, t, false);
    } else {
      showToast(`列 ${c} · 音轨 ${t} 当前不是实打孔（含未入账改动），无需删除。`, "");
    }
    return;
  }

  // 普通补记模式
  if (view.save === "queued" && view.kind === "dirty-add") {
    // 同一批窗口内对“待存补记”再点一次 → 撤销这笔尚未发送的补记
    state.pending.delete(k);
    renderMap();
    showToast(`已撤销该格的待入账补记：列 ${c} · 音轨 ${t}。`, "");
    return;
  }
  if (view.save === "saving") {
    showToast(`列 ${c} · 音轨 ${t} 的改动正在整批保存，可继续点击其他格子。`, "");
    return;
  }
  if (view.kind === "actual") {
    showToast(`列 ${c} · 音轨 ${t} 已是实打孔（如需删除请开启删除模式或右键）。`, "");
    return;
  }
  // 空格 / 待入账删除 / 失败格 → 最终意图置为补记（同格后动作覆盖）
  setCellIntent(c, t, true);
}

function toggleDeleteMode() {
  state.deleteMode = !state.deleteMode;
  const btn = $("deleteModeBtn");
  btn.classList.toggle("active", state.deleteMode);
  btn.setAttribute("aria-pressed", String(state.deleteMode));
  btn.textContent = `删除实打孔：${state.deleteMode ? "开" : "关"}`;
  renderMap();
}

/* 依据最新已确认实打孔，就地修正最近一次排曲结果的待打集合（仅展示用）。 */
function recomputeResultPending() {
  const r = state.lastResult;
  if (!r || !r.solvable || r.stale) return;
  const planned = (r.planned_holes || []).map(([c, t]) => cellKey(c, t));
  r.pending_holes = planned.filter((k) => !state.actual.has(k)).map((k) => {
    const [c, t] = k.split(",").map(Number);
    return [c, t];
  });
  r.pending_count = r.pending_holes.length;
  r.actual_count = state.actual.size;
}

function maybeAutoRearrange() {
  const cb = $("autoRearrange");
  if (!cb || !cb.checked) return;
  if (state.arrangeInFlight) {
    state.autoQueued = true; // 本轮结束后补一轮
    return;
  }
  arrange();
}

/* ---------------- 孔位图渲染 ---------------- */

function currentDims() {
  const c = Number($("columns").value);
  const t = Number($("tracks").value);
  return {
    C: Number.isInteger(c) && c >= 1 && c <= 500 ? c : 0,
    T: Number.isInteger(t) && t >= 1 && t <= 20 ? t : 0,
  };
}

function renderSaveBar() {
  const bar = $("saveBar");
  const text = $("saveStatusText");
  const btn = $("retrySaveBtn");
  if (!bar || !text || !btn) return;

  const qAdd = [...state.pending.values()].filter((o) => o.want).length;
  const qDel = state.pending.size - qAdd;
  const fN = state.failed.size;
  const inflight = state.inFlight.size;

  let name = "idle";
  let msg = DEFAULT_SAVE_HINT;
  btn.hidden = true;

  if (state.saveState === "saving" || inflight > 0) {
    name = "saving";
    msg = `正在把合批改动写入 SQLite（在途 ${inflight} 格；同一格只写最后状态，整批一个事务）……`;
  } else if (fN > 0) {
    name = "error";
    msg = `⚠ ${fN} 格所在的整批写入失败，事务已回滚、这批一格都未入账；图上红标保留最后改动。请点“重试整批保存”，成功后再点重排。`;
    btn.hidden = false;
  } else if (state.pending.size > 0) {
    name = "idle";
    msg = `已在本地合并 ${state.pending.size} 格改动（补记 ${qAdd} / 删孔 ${qDel}），停手 ${
      BATCH_DEBOUNCE_MS / 1000
    } 秒后自动整批写入；现在点“② 重排”会先立即保存点击前的改动。`;
  } else if (state.saveState === "saved" && state.lastBatchCount > 0) {
    name = "saved";
    msg = `✓ 最近一批 ${state.lastBatchCount} 格已合批写入 SQLite（1 个事务、同格仅最终状态）；当前库中共 ${state.actual.size} 个实打孔。`;
  }
  bar.dataset.state = name;
  text.textContent = msg;
}

function renderMap() {
  const inner = $("mapInner");
  const { C, T } = currentDims();
  inner.classList.toggle("delete-mode", state.deleteMode);
  if (!C || !T) {
    inner.innerHTML = "";
    $("mapStats").textContent = "请先填写有效的纸带列数与音轨数";
    renderSaveBar();
    return;
  }

  const result = state.lastResult;
  const phraseOf = new Map(); // "c,t" -> phrase index
  const pending = new Set();
  if (result && result.solvable) {
    (result.placements || []).forEach((pl) => {
      const colorIdx = pl.phrase_index;
      (pl.holes || []).forEach((h) => phraseOf.set(cellKey(h.col, h.track), colorIdx));
    });
    (result.pending_holes || []).forEach(([c, t]) => pending.add(cellKey(c, t)));
  }

  inner.style.setProperty("--cell", `${CELL_PX}px`);
  inner.style.gridTemplateColumns = `46px repeat(${C}, var(--cell))`;
  inner.style.gridTemplateRows = `24px repeat(${T}, var(--cell))`;

  const parts = [];
  parts.push(`<div class="ruler-corner" title="列号 / 音轨">列＼轨</div>`);
  for (let c = 1; c <= C; c += 1) {
    const major = c === 1 || c % 10 === 0;
    parts.push(
      `<div class="ruler-cell${major ? " ruler-major" : ""}" title="第 ${c} 列">${major ? c : ""}</div>`
    );
  }
  for (let t = 1; t <= T; t += 1) {
    parts.push(`<div class="track-label" title="音轨 ${t}">${t}</div>`);
    for (let c = 1; c <= C; c += 1) {
      const k = cellKey(c, t);
      const pi = phraseOf.get(k);
      const view = cellView(k);
      let cls = "cell ";
      const style = pi !== undefined ? ` style="--ph:${PHRASE_COLORS[pi % PHRASE_COLORS.length]}"` : "";
      const attrs = [`data-c="${c}"`, `data-t="${t}"`];
      if (view.save) attrs.push(`data-save="${view.save}"`);

      if (view.kind === "actual") {
        cls += "is-actual";
        if (pi !== undefined) cls += " is-planned-actual";
      } else if (view.kind === "dirty-add") {
        cls += "is-dirty-add";
        if (view.save === "failed") cls += " is-dirty-fail";
        else if (view.save === "saving") cls += " is-save-saving";
      } else if (view.kind === "dirty-del") {
        cls += "is-dirty-del";
        if (view.save === "failed") cls += " is-dirty-fail";
        else if (view.save === "saving") cls += " is-save-saving";
      } else if (pending.has(k)) {
        cls += "is-pending";
      } else {
        cls += "is-empty";
        if (result && result.stale && pi !== undefined) cls += " is-plan-collapsed";
      }
      const title = cellTitle(c, t, view, pending.has(k));
      parts.push(
        `<div class="${cls}" ${attrs.join(" ")}${style} title="${escapeHtml(title)}"></div>`
      );
    }
  }
  inner.innerHTML = parts.join("");

  // 统计行
  let pendingVisible = 0;
  pending.forEach((k) => {
    if (!effectivePunched(k)) pendingVisible += 1;
  });
  const qAdd = [...state.pending.values()].filter((o) => o.want).length;
  const qDel = state.pending.size - qAdd;
  const fN = state.failed.size;
  const bits = [];
  if (qAdd) bits.push(`待入账补记 ${qAdd}`);
  if (qDel) bits.push(`待入账删孔 ${qDel}`);
  if (state.inFlight.size) bits.push(`保存中 ${state.inFlight.size}`);
  if (fN) bits.push(`保存失败 ${fN}`);
  const batchText = bits.length ? `｜<b class="save-count">${bits.join(" · ")}</b>` : "";
  const actualCount = state.actual.size;

  let stats;
  if (result && result.stale) {
    stats =
      `孔位在求解后发生变化：旧排法的待打标记已收起、最新孔位保留` +
      `｜SQLite 实打 ${actualCount} 个${batchText}｜请按最新孔位重新排曲`;
  } else if (result && result.solvable) {
    stats =
      `排法：最少占列 <b>${result.span_columns}</b> 列（第 ${result.first_col}–${result.last_col} 列）` +
      `｜计划孔 ${(result.planned_holes || []).length} 个｜待打 ${pendingVisible} 格` +
      `｜SQLite 实打 ${actualCount} 个${batchText}`;
  } else if (result && result.solvable === false) {
    stats = `本次排曲无解：待打标记已清除；SQLite 保留实打孔 ${actualCount} 个${batchText}。`;
  } else {
    stats = `尚未排曲｜SQLite 实打孔 ${actualCount} 个（点击“排曲”后在此标出待打格）${batchText}`;
  }
  $("mapStats").innerHTML = stats;
  renderSaveBar();
}

/* ---------------- 结果面板 ---------------- */

function renderResult(data) {
  const panel = $("resultPanel");
  if (!data.solvable) {
    panel.innerHTML = `
      <div class="unsat-banner">
        <strong>⚠ 无解：找不到满足全部约束的排法</strong>
        <p>${escapeHtml(data.reason || "未知原因")}</p>
        <p class="hint">已保留 SQLite 中的 ${data.actual_count ?? state.actual.size} 个实打孔，并清除全部待打标记。请调整纸带列数 / 音轨数 / 空列上限 / 乐句孔位或旧孔坐标后重新排曲。</p>
      </div>`;
    return;
  }

  const staleNotice = data.stale
    ? `
      <div class="stale-banner" role="alert">
        <strong>⚠ 该排法基于变化前的实打孔（求解快照），孔位图上的待打标记已收起</strong>
        <p>求解期间孔位又有改动并已/将入账；图上保留的是最新孔位。请点击孔位图中的“按最新孔位重新排曲”或“② 用 SQLite 全部实打孔重排”。</p>
      </div>`
    : "";

  const chips = [
    `<span class="chip">最少占列 <b>${data.span_columns}</b> 列</span>`,
    `<span class="chip">首孔：第 <b>${data.first_col}</b> 列</span>`,
    `<span class="chip">末孔：第 <b>${data.last_col}</b> 列</span>`,
    `<span class="chip chip-warn">待打 <b>${data.pending_count ?? 0}</b> 格</span>`,
    `<span class="chip">SQLite 实打 <b>${data.actual_count ?? state.actual.size}</b> 个</span>`,
    `<span class="chip">相邻空列上限 <b>${data.max_gap}</b></span>`,
  ].join("");

  const cards = (data.placements || [])
    .map((pl) => {
      const color = PHRASE_COLORS[pl.phrase_index % PHRASE_COLORS.length];
      const chipsHtml = (pl.holes || [])
        .map((h) => `<span class="hole-chip">列${h.col}·轨${h.track}</span>`)
        .join("");
      return `
      <div class="placement-card" style="--pc:${color}">
        <h3><span>第 ${pl.phrase_index + 1} 句 · ${escapeHtml(pl.name)}</span>
          <span class="hint">${(pl.holes || []).length} 孔</span></h3>
        <div class="placement-meta">整句平移后最左孔落在 <b>第 ${pl.start_col} 列</b>（0 基平移量 shift=${pl.shift}），句宽 ${pl.width} 列</div>
        <div class="hole-chips">${chipsHtml}</div>
      </div>`;
    })
    .join("");

  const gapRows = (data.gaps || [])
    .map((g) => {
      const cls = g.empty_columns === 0 ? "zero" : g.empty_columns > g.max_allowed ? "over" : "";
      return `<tr>
        <td>第 ${g.after_phrase + 1} 句 → 第 ${g.after_phrase + 2} 句</td>
        <td>第 ${g.prev_last_col} 列（前句末孔）</td>
        <td>第 ${g.next_first_col} 列（后句首孔）</td>
        <td class="${cls}">${g.empty_columns}</td>
        <td>0..${g.max_allowed}</td>
      </tr>`;
    })
    .join("");

  panel.innerHTML = `
    ${staleNotice}
    <div class="summary-chips">${chips}</div>
    <div class="placement-grid">${cards}</div>
    ${
      gapRows
        ? `<div class="gap-table-wrap"><table class="gap-table">
             <thead><tr><th>相邻乐句</th><th>前句末孔</th><th>后句首孔</th><th>空列数</th><th>允许范围</th></tr></thead>
             <tbody>${gapRows}</tbody></table></div>`
        : ""
    }
    <p class="hint">${
      data.stale
        ? "上方摆放与核对表仍为旧快照，仅供对照；重新排曲后会整体刷新。"
        : "孔位图中彩色虚线格即本次待打格；手动模式下点击格改动会先合批保存，再用“② 用 SQLite 全部实打孔重排”验证换位与对齐。"
    }</p>`;
}

/* ---------------- 通用提示 ---------------- */

function setArrangeBusy(busy) {
  ["arrangeBtn", "rearrangeBtn"].forEach((id) => {
    $(id).disabled = busy;
  });
}

function showFormError(message) {
  const box = $("formError");
  if (!message) {
    box.hidden = true;
    box.textContent = "";
    return;
  }
  box.hidden = false;
  box.textContent = message;
}

let toastTimer = null;
function showToast(message, kind = "") {
  const box = $("toast");
  box.textContent = message;
  box.className = `toast ${kind}`.trim();
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    box.hidden = true;
  }, 4600);
}

function hideDriftBanner() {
  const banner = $("driftBanner");
  if (banner) banner.hidden = true;
}

/* ---------------- 排曲（含“先保存点击前改动 + 结果漂移对账”） ---------------- */

function handleDrift(data, solvedSet, latestSet) {
  const added = [...latestSet].filter((k) => !solvedSet.has(k)).sort();
  const removed = [...solvedSet].filter((k) => !latestSet.has(k)).sort();

  // 关键：保留最新孔位，绝不用旧响应的 actual_holes 覆盖本地最新状态
  state.actual = new Set(latestSet);

  if (data.solvable) {
    // 收起旧排法的待打标记（清空待打层、标 stale），摆放卡片保留供对照
    data.pending_holes = [];
    data.pending_count = 0;
    data.stale = true;
    state.lastResult = data;
    renderResult(data);
  } else {
    state.lastResult = data;
    renderResult(data);
  }
  renderMap();

  const fmt = (ks) =>
    ks
      .slice(0, 6)
      .map((k) => k.replace(",", "·"))
      .join("、") + (ks.length > 6 ? ` 等 ${ks.length} 格` : "");
  const detailParts = [];
  if (added.length) detailParts.push(`最新孔位比求解快照多 ${added.length} 格（${fmt(added)}）`);
  if (removed.length) detailParts.push(`最新孔位比求解快照少 ${removed.length} 格（${fmt(removed)}）`);
  if (!detailParts.length) detailParts.push("最新孔位与求解时快照不一致");
  $("driftDetail").textContent = `${detailParts.join("；")}。`;
  $("driftBanner").hidden = false;
  showToast("排曲结果与最新孔位不一致：已保留最新孔位并收起待打标记，请重新排曲。", "err");

  if ($("autoRearrange").checked) {
    // 自动模式：交给 arrange 的 finally 统一补一轮（与 autoQueued 同路径，不重复触发）
    state.autoQueued = true;
  }
}

async function arrange() {
  showFormError("");
  const { payload, errors } = validateForm();
  if (errors.length) {
    showFormError("表单校验未通过：\n" + errors.slice(0, 12).join("\n"));
    return;
  }
  // 已有一轮排曲在途（含“点击前保存”阶段）时忽略重复点击；孔位图改孔不受此限
  if (state.arrangeInFlight) return;

  // 1) 点重排前：失败批未处理 → 本轮不求解
  if (state.failed.size > 0) {
    const msg =
      `有 ${state.failed.size} 格的整批写入失败并已回滚（孔位图红标）。` +
      `请先点击“重试整批保存”，待状态条显示已保存后再排曲；本轮不求解。`;
    showFormError(msg);
    showToast(msg, "err");
    renderSaveBar();
    return;
  }

  state.arrangeInFlight = true;
  state.autoQueued = false;
  setArrangeBusy(true);
  hideDriftBanner();

  try {
    // 2) 先把这次点击之前尚未入账的合批改动全部落盘，再用保存后的整带求解
    const before = await batcher.flushAll();
    if (!before.ok) {
      const msg = `点击重排前的改动未能全部写入 SQLite（${before.error || "保存失败"}）。整批已回滚、保留待重试，本轮不求解。`;
      showFormError(msg);
      showToast(msg, "err");
      return;
    }

    const resp = await fetch("/api/arrange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data || !data.ok) {
      showFormError(data?.error || `排曲请求失败（HTTP ${resp.status}）`);
      return;
    }

    // 3) 求解期间用户后点的改动仍在合批队列里：结果到达时把它们也入账，
    //    这些改动按约定留给下一轮排曲使用。
    await batcher.flushAll();

    // 4) 取服务端当前权威孔位，与本次求解所用快照 data.actual_holes 对账
    const solvedSet = new Set((data.actual_holes || []).map(([c, t]) => cellKey(c, t)));
    let latestSet = new Set(state.actual);
    try {
      const sresp = await fetch("/api/state");
      const sdata = await sresp.json().catch(() => null);
      if (sdata && sdata.ok) {
        latestSet = new Set((sdata.punches || []).map(([c, t]) => cellKey(c, t)));
      }
    } catch (_err) {
      // 对账请求失败时沿用本地最近确认集
    }

    if (!setsEqual(solvedSet, latestSet)) {
      handleDrift(data, solvedSet, latestSet);
      return;
    }

    // 快照与最新一致：正常采纳结果
    state.lastResult = data;
    state.actual = new Set(solvedSet);
    renderMap();
    renderResult(data);
    if (data.solvable) {
      showToast(
        `排曲完成：最少占列 ${data.span_columns} 列（第 ${data.first_col}–${data.last_col} 列），待打 ${data.pending_count} 格，实打孔 ${data.actual_count} 个。`,
        "ok"
      );
    } else {
      showToast(`无解：${data.reason}`, "err");
    }
  } catch (err) {
    showFormError(`网络错误，无法连接排曲服务：${err.message}`);
  } finally {
    state.arrangeInFlight = false;
    setArrangeBusy(false);
    if (state.autoQueued && $("autoRearrange").checked) {
      state.autoQueued = false;
      arrange();
    }
  }
}

/* ---------------- 状态加载 / 清空 ---------------- */

async function loadState() {
  try {
    const resp = await fetch("/api/state");
    const data = await resp.json();
    if (data.ok) {
      state.actual = new Set((data.punches || []).map(([c, t]) => cellKey(c, t)));
      const badge = $("dbStatus");
      badge.textContent = `SQLite 已连接 · ${data.count} 个实打孔`;
      badge.className = "db-badge ok";
      recomputeResultPending();
      renderMap();
    }
  } catch (err) {
    const badge = $("dbStatus");
    badge.textContent = "SQLite 连接失败";
    badge.className = "db-badge err";
  }
}

async function resetAll() {
  if (
    !window.confirm(
      "确定清空 SQLite 中全部实打孔吗？\n（表单里填写的已有孔会在下次排曲时重新写入；本地尚未保存的合批改动也会一并丢弃）"
    )
  ) {
    return;
  }
  try {
    const resp = await fetch("/api/reset", { method: "POST" });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data || !data.ok) {
      showToast(data?.error || "清空失败", "err");
      return;
    }
    batcher.reset();
    state.actual.clear();
    state.lastResult = null;
    hideDriftBanner();
    $("resultPanel").innerHTML =
      '<p class="hint">已清空全部实打孔与本地待存改动。填写表单后点击“① 排曲：最少占列”重新开始。</p>';
    renderMap();
    showToast("已清空全部实打孔。", "ok");
  } catch (err) {
    showToast(`网络错误：${err.message}`, "err");
  }
}

/* ---------------- 事件绑定与初始化 ---------------- */

function bindEvents() {
  $("addPhraseBtn").addEventListener("click", () => addPhrase());
  $("arrangeBtn").addEventListener("click", () => arrange());
  $("rearrangeBtn").addEventListener("click", () => arrange());
  $("resetBtn").addEventListener("click", resetAll);
  $("retrySaveBtn").addEventListener("click", () => batcher.retryFailed());
  $("driftRearrangeBtn").addEventListener("click", () => arrange());

  $("deleteModeBtn").addEventListener("click", toggleDeleteMode);

  $("phraseList").addEventListener("input", (e) => {
    const target = e.target;
    const id = Number(target.dataset.id);
    const phrase = state.phrases.find((p) => p.id === id);
    if (!phrase) return;
    if (target.classList.contains("phrase-name")) {
      phrase.name = target.value;
    } else if (target.classList.contains("phrase-holes")) {
      phrase.text = target.value;
      const idx = state.phrases.indexOf(phrase);
      renderPhrasePreview(phrase, idx);
      updateExistingHint();
    }
  });

  $("phraseList").addEventListener("click", (e) => {
    const btn = e.target.closest(".phrase-remove");
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const idx = state.phrases.findIndex((p) => p.id === id);
    if (idx >= 0) {
      state.phrases.splice(idx, 1);
      renderPhraseCards();
    }
  });

  // 孔位图事件委托
  const inner = $("mapInner");
  inner.addEventListener("click", (e) => {
    const cellEl = e.target.closest(".cell");
    if (!cellEl) return;
    const c = Number(cellEl.dataset.c);
    const t = Number(cellEl.dataset.t);
    handleCellClick(c, t);
  });
  inner.addEventListener("contextmenu", (e) => {
    const cellEl = e.target.closest(".cell");
    if (!cellEl) return;
    e.preventDefault();
    const c = Number(cellEl.dataset.c);
    const t = Number(cellEl.dataset.t);
    if (effectivePunched(cellKey(c, t))) {
      setCellIntent(c, t, false);
    } else {
      showToast(`列 ${c} · 音轨 ${t} 当前没有可删除的实打孔。`, "");
    }
  });
  inner.addEventListener("mouseover", (e) => {
    const cellEl = e.target.closest(".cell");
    const hover = $("hoverCoord");
    if (!cellEl) {
      hover.textContent = "";
      return;
    }
    const c = Number(cellEl.dataset.c);
    const t = Number(cellEl.dataset.t);
    const view = cellView(cellKey(c, t));
    let status;
    if (view.kind === "actual") status = "实打孔";
    else if (view.kind === "dirty-add") {
      status =
        view.save === "failed" ? "待入账补记（保存失败，可重试）"
        : view.save === "saving" ? "待入账补记（保存中）"
        : "待入账补记（停手自动保存）";
    } else if (view.kind === "dirty-del") {
      status =
        view.save === "failed" ? "待入账删孔（保存失败，可重试）"
        : view.save === "saving" ? "待入账删孔（保存中）"
        : "待入账删孔（停手自动保存）";
    } else if (cellEl.classList.contains("is-pending")) status = "待打格（点击补记）";
    else status = "空格";
    hover.textContent = `悬停：列 ${c} / 音轨 ${t} — ${status}`;
  });

  // 已有孔文本框实时解析提示
  $("existingText").addEventListener("input", updateExistingHint);

  // 维度变化后防抖重绘网格
  let dimTimer = null;
  ["columns", "tracks"].forEach((id) => {
    $(id).addEventListener("input", () => {
      clearTimeout(dimTimer);
      dimTimer = setTimeout(renderMap, 180);
    });
  });
}

function updateExistingHint() {
  const parsed = parseCoordText($("existingText").value);
  const hint = $("existingParseHint");
  if (!parsed.cells.length && !parsed.errors.length) {
    hint.textContent = "尚未填写已有孔（可以留空，表示纸带暂无旧孔）。";
    hint.className = "hint";
    return;
  }
  if (parsed.errors.length) {
    hint.textContent = `发现 ${parsed.errors.length} 处格式问题：${parsed.errors[0]}`;
    hint.className = "hint hint-error";
  } else {
    const uniq = new Set(parsed.cells.map(([c, t]) => cellKey(c, t))).size;
    hint.textContent = `已解析 ${parsed.cells.length} 个坐标（去重后 ${uniq} 个）。排曲时会写入 SQLite 作为全部实打孔的一部分。`;
    hint.className = "hint hint-ok";
  }
}

function init() {
  bindEvents();
  // 预置一组可直接排曲的示例乐句
  addPhrase({ name: "乐句 1 · 开场", text: "1,1\n3,1\n3,2\n5,2" });
  addPhrase({ name: "乐句 2 · 应答", text: "1,2\n2,3\n4,3\n5,1" });
  updateExistingHint();
  renderMap();
  loadState();
}

document.addEventListener("DOMContentLoaded", init);

/* 自动化实测钩子（jsdom 冒烟/回归使用；不影响正常页面） */
if (typeof window !== "undefined") {
  window.__tape = {
    state,
    batcher,
    arrange,
    handleCellClick,
    setCellIntent,
    cellView,
    effectivePunched,
    cellKey,
    flushAll: () => batcher.flushAll(),
  };
}
