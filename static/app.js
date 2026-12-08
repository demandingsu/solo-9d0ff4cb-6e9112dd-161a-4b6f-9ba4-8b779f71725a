/* 打孔纸带编曲工坊前端逻辑（原生 JS，无构建依赖）。 */
"use strict";

const PHRASE_COLORS = [
  "#e11d48", "#ea580c", "#ca8a04", "#16a34a", "#0d9488", "#0284c7",
  "#4f46e5", "#7c3aed", "#c026d3", "#db2777", "#65a30d", "#0891b2",
];
const MAX_PHRASES = 12;
const CELL_PX = 20;

const state = {
  phrases: [], // { id, name, text }
  phraseSeq: 0,
  lastResult: null, // /api/arrange 最近一次响应
  actual: new Set(), // "col,track"（1 基）
  deleteMode: false,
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

/* ---------------- 孔位图渲染 ---------------- */

function currentDims() {
  const c = Number($("columns").value);
  const t = Number($("tracks").value);
  return {
    C: Number.isInteger(c) && c >= 1 && c <= 500 ? c : 0,
    T: Number.isInteger(t) && t >= 1 && t <= 20 ? t : 0,
  };
}

function renderMap() {
  const inner = $("mapInner");
  const { C, T } = currentDims();
  inner.classList.toggle("delete-mode", state.deleteMode);
  if (!C || !T) {
    inner.innerHTML = "";
    $("mapStats").textContent = "请先填写有效的纸带列数与音轨数";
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
      const isActual = state.actual.has(k);
      const pi = phraseOf.get(k);
      let cls = "cell ";
      let style = "";
      if (pi !== undefined) style = ` style="--ph:${PHRASE_COLORS[pi % PHRASE_COLORS.length]}"`;
      if (isActual) {
        cls += "is-actual";
        if (pi !== undefined) cls += " is-planned-actual";
      } else if (pending.has(k)) {
        cls += "is-pending";
      } else {
        cls += "is-empty";
      }
      parts.push(
        `<div class="${cls}" data-c="${c}" data-t="${t}"${style} title="列 ${c} · 音轨 ${t}"></div>`
      );
    }
  }
  inner.innerHTML = parts.join("");

  const actualCount = state.actual.size;
  let stats;
  if (result && result.solvable) {
    stats =
      `排法：最少占列 <b>${result.span_columns}</b> 列（第 ${result.first_col}–${result.last_col} 列）` +
      `｜计划孔 ${(result.planned_holes || []).length} 个｜待打 ${pending.size} 格｜SQLite 实打 ${actualCount} 个`;
  } else if (result && result.solvable === false) {
    stats = `本次排曲无解：待打标记已清除；SQLite 保留实打孔 ${actualCount} 个。`;
  } else {
    stats = `尚未排曲｜SQLite 实打孔 ${actualCount} 个（点击“排曲”后在此标出待打格）`;
  }
  $("mapStats").innerHTML = stats;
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
    <div class="summary-chips">${chips}</div>
    <div class="placement-grid">${cards}</div>
    ${
      gapRows
        ? `<div class="gap-table-wrap"><table class="gap-table">
             <thead><tr><th>相邻乐句</th><th>前句末孔</th><th>后句首孔</th><th>空列数</th><th>允许范围</th></tr></thead>
             <tbody>${gapRows}</tbody></table></div>`
        : ""
    }
    <p class="hint">孔位图中彩色虚线格即本次待打格；点击待打格补记实打孔后，可用“② 用 SQLite 全部实打孔重排”验证换位与对齐。</p>`;
}

/* ---------------- 接口调用 ---------------- */

function setBusy(busy) {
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
  }, 4200);
}

async function arrange() {
  showFormError("");
  const { payload, errors } = validateForm();
  if (errors.length) {
    showFormError("表单校验未通过：\n" + errors.slice(0, 12).join("\n"));
    return;
  }
  setBusy(true);
  try {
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
    state.lastResult = data;
    state.actual = new Set((data.actual_holes || []).map(([c, t]) => cellKey(c, t)));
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
    setBusy(false);
  }
}

function applyPunchesResponse(data) {
  state.actual = new Set((data.punches || []).map(([c, t]) => cellKey(c, t)));
  // 依据最近一次排曲计划，本地重算待打集合（已实打的计划格转为实打样式）
  const r = state.lastResult;
  if (r && r.solvable) {
    const planned = (r.planned_holes || []).map(([c, t]) => cellKey(c, t));
    r.pending_holes = planned
      .filter((k) => !state.actual.has(k))
      .map((k) => k.split(",").map(Number));
    r.pending_count = r.pending_holes.length;
    r.actual_count = state.actual.size;
  }
  renderMap();
}

async function recordPunch(c, t) {
  try {
    const resp = await fetch("/api/punches", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ col: c, track: t }),
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data || !data.ok) {
      showToast(data?.error || "记录实打孔失败", "err");
      return;
    }
    applyPunchesResponse(data);
    showToast(`已补记实打孔：列 ${c} · 音轨 ${t}（SQLite 共 ${data.punches.length} 个）。`, "ok");
    if ($("autoRearrange").checked) {
      await arrange();
    }
  } catch (err) {
    showToast(`网络错误：${err.message}`, "err");
  }
}

async function deletePunch(c, t) {
  try {
    const resp = await fetch(`/api/punches?col=${c}&track=${t}`, { method: "DELETE" });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data || !data.ok) {
      showToast(data?.error || "删除实打孔失败", "err");
      return;
    }
    applyPunchesResponse(data);
    showToast(`已删除实打孔：列 ${c} · 音轨 ${t}。`, "");
  } catch (err) {
    showToast(`网络错误：${err.message}`, "err");
  }
}

async function loadState() {
  try {
    const resp = await fetch("/api/state");
    const data = await resp.json();
    if (data.ok) {
      state.actual = new Set((data.punches || []).map(([c, t]) => cellKey(c, t)));
      const badge = $("dbStatus");
      badge.textContent = `SQLite 已连接 · ${data.count} 个实打孔`;
      badge.className = "db-badge ok";
      renderMap();
    }
  } catch (err) {
    const badge = $("dbStatus");
    badge.textContent = "SQLite 连接失败";
    badge.className = "db-badge err";
  }
}

async function resetAll() {
  if (!window.confirm("确定清空 SQLite 中全部实打孔吗？\n（表单里填写的已有孔会在下次排曲时重新写入）")) return;
  try {
    const resp = await fetch("/api/reset", { method: "POST" });
    const data = await resp.json();
    if (!resp.ok || !data.ok) {
      showToast(data.error || "清空失败", "err");
      return;
    }
    state.actual.clear();
    if (state.lastResult && state.lastResult.solvable) {
      // 清空后所有计划孔重新成为待打
      state.lastResult.pending_holes = (state.lastResult.planned_holes || []).map((p) => p.slice());
      state.lastResult.pending_count = state.lastResult.pending_holes.length;
      state.lastResult.actual_count = 0;
    }
    renderMap();
    showToast("已清空全部实打孔。", "ok");
  } catch (err) {
    showToast(`网络错误：${err.message}`, "err");
  }
}

/* ---------------- 事件绑定与初始化 ---------------- */

function bindEvents() {
  $("addPhraseBtn").addEventListener("click", () => addPhrase());
  $("arrangeBtn").addEventListener("click", arrange);
  $("rearrangeBtn").addEventListener("click", arrange);
  $("resetBtn").addEventListener("click", resetAll);

  $("deleteModeBtn").addEventListener("click", () => {
    state.deleteMode = !state.deleteMode;
    const btn = $("deleteModeBtn");
    btn.classList.toggle("active", state.deleteMode);
    btn.setAttribute("aria-pressed", String(state.deleteMode));
    btn.textContent = `删除实打孔：${state.deleteMode ? "开" : "关"}`;
    renderMap();
  });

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
    if (state.deleteMode) {
      if (state.actual.has(cellKey(c, t))) deletePunch(c, t);
      else showToast("该格不是实打孔，无需删除。", "");
      return;
    }
    if (state.actual.has(cellKey(c, t))) {
      showToast(`列 ${c} · 音轨 ${t} 已是实打孔（如需删除请开启删除模式或右键）。`, "");
      return;
    }
    recordPunch(c, t);
  });
  inner.addEventListener("contextmenu", (e) => {
    const cellEl = e.target.closest(".cell");
    if (!cellEl) return;
    e.preventDefault();
    const c = Number(cellEl.dataset.c);
    const t = Number(cellEl.dataset.t);
    if (state.actual.has(cellKey(c, t))) deletePunch(c, t);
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
    const k = cellKey(c, t);
    let status = "空格";
    if (state.actual.has(k)) status = "实打孔";
    else if (cellEl.classList.contains("is-pending")) status = "待打格（点击补记）";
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
