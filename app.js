/* Clean 2x2 Single-Viewport AutoBE Expert Blind Review Frontend */
(function () {
  const params = new URLSearchParams(window.location.search);
  const TOKEN = (params.get("token") || "").trim();

  let STATE = null;
  let CURRENT_IDX = 0;
  let DIFF_ENABLED = true;
  let DRAFT_STATE = {};
  let SLOT_ENTER_TS = Date.now();
  let BASE_DWELL_SEC = 0;
  let DRAFT_TIMER = null;
  let AUTO_ADVANCE_TIMER = null;
  let LANG = localStorage.getItem("autobe_eval_lang") || "zh"; // default clean Chinese; instant 中 / 英 / 中英 switch
  if (!["bi", "zh", "en"].includes(LANG)) LANG = "zh";

  const $ = (sel) => document.querySelector(sel);

  /* === GitHub Pages + Auto-Per-Device Rater ID + Supabase REST Adapter === */
  const CFG = window.AUTOBE_CONFIG || {};
  const SB_URL = String(CFG.SUPABASE_URL || "").replace(/\/+$/, "");
  const SB_KEY = String(CFG.SUPABASE_ANON_KEY || "").trim();
  const HAS_SUPABASE = Boolean(SB_URL && SB_KEY && !SB_URL.includes("YOUR_PROJECT_ID") && !SB_KEY.includes("YOUR_"));

  function hashStr(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h >>> 0;
  }

  function seededShuffle(list, seedStr) {
    const arr = [...list];
    let s = hashStr(seedStr) || 1;
    for (let i = arr.length - 1; i > 0; i--) {
      s = (Math.imul(1664525, s) + 1013904223) >>> 0;
      const j = s % (i + 1);
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function getOrCreateDeviceRaterId(urlToken, bundle) {
    // 1) If an explicit legacy ?token= matches a preset rater, honor it
    if (urlToken && bundle.raters_by_token && bundle.raters_by_token[urlToken]) {
      return { preset: bundle.raters_by_token[urlToken], raterId: bundle.raters_by_token[urlToken].rater_id };
    }
    // 2) If URL has ?id=rater_xxx (e.g. bookmark / cross-device resume), adopt & persist it
    const urlId = (params.get("id") || urlToken || "").trim();
    const storageKey = "autobe_device_rater_id";
    let raterId = urlId || localStorage.getItem(storageKey) || "";
    if (!raterId) {
      const bytes = new Uint8Array(4);
      if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
      else for (let i = 0; i < 4; i++) bytes[i] = Math.floor(Math.random() * 256);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      raterId = `rater_${hex}`;
    }
    try { localStorage.setItem(storageKey, raterId); } catch {}
    // Keep ?id=rater_xxxxxxxx in URL cleanly so bookmarking/refreshing preserves identity
    try {
      const nextUrl = new URL(window.location.href);
      if (!nextUrl.searchParams.get("id") && !nextUrl.searchParams.get("token")) {
        nextUrl.searchParams.set("id", raterId);
        window.history.replaceState({}, "", nextUrl.toString());
      }
    } catch {}
    return { preset: null, raterId };
  }

  function lsKey(raterId) { return `autobe_gh_subs_${raterId}`; }
  function loadLocalSubs(raterId) {
    try { return JSON.parse(localStorage.getItem(lsKey(raterId)) || "{}"); } catch { return {}; }
  }
  function saveLocalSub(raterId, slotId, rec) {
    const all = loadLocalSubs(raterId);
    if (!rec) delete all[slotId];
    else all[slotId] = rec;
    try { localStorage.setItem(lsKey(raterId), JSON.stringify(all)); } catch {}
  }

  function sbHeaders(extra) {
    return Object.assign({
      "apikey": SB_KEY,
      "Authorization": `Bearer ${SB_KEY}`,
      "Content-Type": "application/json",
    }, extra || {});
  }

  async function sbFetchRaterSubs(raterId) {
    const local = loadLocalSubs(raterId);
    if (!HAS_SUPABASE) return local;
    try {
      const url = `${SB_URL}/rest/v1/submissions?rater_id=eq.${encodeURIComponent(raterId)}&select=*`;
      const resp = await fetch(url, { headers: sbHeaders() });
      if (!resp.ok) return local;
      const rows = await resp.json();
      const map = Object.assign({}, local);
      for (const row of rows) {
        map[row.slot_id] = {
          slot_id: row.slot_id,
          blind_id: row.blind_id,
          is_draft: Boolean(row.is_draft),
          ratings: row.ratings,
          notes: row.notes || "",
          dwell_time_sec: row.dwell_time_sec || 0,
          updated_at: row.updated_at,
        };
      }
      try { localStorage.setItem(lsKey(raterId), JSON.stringify(map)); } catch {}
      return map;
    } catch {
      return local;
    }
  }

  async function sbUpsertSub(rec) {
    saveLocalSub(rec.rater_id, rec.slot_id, rec);
    if (!HAS_SUPABASE) return { ok: true, updated_at: rec.updated_at };
    const url = `${SB_URL}/rest/v1/submissions?on_conflict=rater_id,slot_id`;
    const resp = await fetch(url, {
      method: "POST",
      headers: sbHeaders({ "Prefer": "resolution=merge-duplicates,return=minimal" }),
      body: JSON.stringify(rec),
    });
    if (!resp.ok) throw new Error(`Supabase error ${resp.status}`);
    return { ok: true, updated_at: rec.updated_at };
  }

  async function sbDeleteSub(raterId, slotId) {
    saveLocalSub(raterId, slotId, null);
    if (!HAS_SUPABASE) return { ok: true, deleted: true };
    const url = `${SB_URL}/rest/v1/submissions?rater_id=eq.${encodeURIComponent(raterId)}&slot_id=eq.${encodeURIComponent(slotId)}`;
    const resp = await fetch(url, { method: "DELETE", headers: sbHeaders() });
    if (!resp.ok) throw new Error(`Supabase delete error ${resp.status}`);
    return { ok: true, deleted: true };
  }


  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function trZh(enText) {
    if (!enText || !STATE || !STATE.translations_zh) return "";
    return STATE.translations_zh[enText] || STATE.translations_zh[String(enText).trim()] || "";
  }

  /* Clean UI label helper: in bi mode avoid noisy slash clutter on short UI labels */
  function ui(en, zh) {
    if (LANG === "en") return esc(en);
    return esc(zh);
  }

  function renderShort(enText) {
    const en = String(enText ?? "");
    const zh = trZh(en);
    if (LANG === "en" || !zh) return esc(en);
    if (LANG === "zh") return esc(zh);
    return `${esc(en)}<span class="bi-zh-inline"> · ${esc(zh)}</span>`;
  }

  function renderBlock(enText) {
    const en = String(enText ?? "");
    const zh = trZh(en);
    if (LANG === "en" || !zh) return esc(en);
    if (LANG === "zh") return esc(zh);
    return `<div>${esc(en)}</div><div class="bi-zh">${esc(zh)}</div>`;
  }

  function tokenizeForDiff(text, isZh) {
    if (isZh) {
      return String(text || "").match(/[\u4e00-\u9fff]|[\$€£¥]?\d[\d,.]*|[A-Za-z0-9_]+|[^\s\u4e00-\u9fffA-Za-z0-9_]+|\s+/g) || [];
    }
    return String(text || "").match(/\S+|\s+/g) || [];
  }

  /* Clean clause/phrase-level diff: finds common prefix & suffix per sentence/segment
     so manipulations highlight as smooth contiguous phrases without choppy 1-char confetti. */
  function highlightSegmentPair(a, b, isZh) {
    if (!a || !b || a === b) return [esc(a), esc(b)];
    const tokA = tokenizeForDiff(a, isZh);
    const tokB = tokenizeForDiff(b, isZh);
    let pre = 0;
    const minLen = Math.min(tokA.length, tokB.length);
    while (pre < minLen && tokA[pre] === tokB[pre]) pre++;
    let suf = 0;
    while (
      suf < minLen - pre &&
      tokA[tokA.length - 1 - suf] === tokB[tokB.length - 1 - suf]
    ) {
      suf++;
    }
    const midA = tokA.slice(pre, tokA.length - suf).join("");
    const midB = tokB.slice(pre, tokB.length - suf).join("");
    const preStr = esc(tokA.slice(0, pre).join(""));
    const sufStr = esc(tokA.slice(tokA.length - suf).join(""));
    const htmlA = preStr + (midA ? `<mark class="diff-ref">${esc(midA)}</mark>` : "") + sufStr;
    const htmlB = preStr + (midB ? `<mark class="diff-add">${esc(midB)}</mark>` : "") + sufStr;
    return [htmlA, htmlB];
  }

  function diffPairHtml(refText, cmpText, isZh) {
    if (!refText || !cmpText || refText === cmpText) return [esc(refText), esc(cmpText)];
    // Split into sentences preserving delimiters so multiple placeholders in separate sentences highlight cleanly
    const splitter = isZh ? /(?<=[。！？\n])/ : /(?<=[.!?\n]\s)/;
    const sA = String(refText).split(splitter);
    const sB = String(cmpText).split(splitter);
    if (sA.length === sB.length && sA.length > 1) {
      const outA = [], outB = [];
      for (let i = 0; i < sA.length; i++) {
        const [hA, hB] = highlightSegmentPair(sA[i], sB[i], isZh);
        outA.push(hA);
        outB.push(hB);
      }
      return [outA.join(""), outB.join("")];
    }
    return highlightSegmentPair(refText, cmpText, isZh);
  }

  function renderScenarioDiff(refEn, cmpEn, side) {
    // side === "ref" renders Ref with soft blue diff; side === "cmp" renders Cmp with soft yellow diff
    const enPair = (DIFF_ENABLED && refEn && cmpEn && refEn !== cmpEn)
      ? diffPairHtml(refEn, cmpEn, false)
      : [esc(refEn), esc(cmpEn)];
    const enHtml = side === "ref" ? enPair[0] : enPair[1];

    const refZh = trZh(refEn);
    const cmpZh = trZh(cmpEn);
    const curZh = side === "ref" ? refZh : cmpZh;
    if (LANG === "en" || !curZh) return `<div>${enHtml}</div>`;

    const zhPair = (DIFF_ENABLED && refZh && cmpZh && refZh !== cmpZh)
      ? diffPairHtml(refZh, cmpZh, true)
      : [esc(refZh), esc(cmpZh)];
    const zhHtml = side === "ref" ? zhPair[0] : zhPair[1];
    if (LANG === "zh") return `<div>${zhHtml}</div>`;
    return `<div>${enHtml}</div><div class="bi-zh">${zhHtml}</div>`;
  }

  function disciplineLabel(disc) {
    if (disc === "Management") return ui("Management", "管理学");
    if (disc === "Psychology") return ui("Psychology", "心理学");
    return esc(disc);
  }

  function assignLabel(a) {
    if (a === "between_subject") return ui("Between-subject", "被试间");
    if (a === "within_subject") return ui("Within-subject", "被试内");
    return esc(a || "—");
  }

  function rolePill(role) {
    if (!role) return `<span class="role-dot other">${ui("Cond", "条件")}</span>`;
    if (role.includes("reference")) return `<span class="role-dot ref">${ui("Ref", "基线")}</span>`;
    if (role.includes("comparison")) return `<span class="role-dot cmp">${ui("Cmp", "比较")}</span>`;
    return `<span class="role-dot other">${esc(role)}</span>`;
  }

  function renderLevels(obj) {
    if (!obj || !Object.keys(obj).length) return "—";
    return Object.entries(obj).map(([k, v]) => `${renderShort(k)}: ${renderShort(v)}`).join(" · ");
  }

  function emptyRatings() {
    const obj = {};
    for (const st of STATE.stages) obj[st] = { score: undefined, reason: "", error_types: [] };
    return obj;
  }

  function cloneSavedToDraft(slotItem) {
    if (slotItem.saved && slotItem.saved.ratings) {
      const ratings = {};
      for (const st of STATE.stages) {
        const src = slotItem.saved.ratings[st] || {};
        ratings[st] = {
          score: "score" in src ? src.score : undefined,
          reason: src.reason || "",
          error_types: Array.isArray(src.error_types) ? [...src.error_types] : [],
        };
      }
      return { ratings, notes: slotItem.saved.notes || "" };
    }
    return { ratings: emptyRatings(), notes: "" };
  }

  function setSaveStatus(key, cls) {
    const el = $("#saveStatus");
    if (!el) return;
    const map = {
      "": ["", ""],
      saving: ["Saving...", "保存中..."],
      saved: ["Saved", "已保存"],
      submitted: ["Submitted ✓", "已提交 ✓"],
      error: ["Error", "保存失败"],
    };
    const pair = map[key] || [key, key];
    el.textContent = LANG === "en" ? pair[0] : pair[1];
    el.className = "save-indicator " + (cls || "");
  }

  function currentDwellSec() {
    return Math.round((BASE_DWELL_SEC + (Date.now() - SLOT_ENTER_TS) / 1000) * 10) / 10;
  }

  function hasAnyScore() {
    return STATE.stages.some((st) => typeof DRAFT_STATE.ratings[st].score === "number");
  }

  function missingStages() {
    return STATE.stages.filter((st) => typeof DRAFT_STATE.ratings[st].score !== "number");
  }

  function updateHeaderChrome() {
    $("#brandTitle").textContent = ui("AutoBE Review", "AutoBE 专家盲评");
    $("#openRubricBtn").textContent = ui("Rubric", "评分标准");
    $("#rubricModalTitle").textContent = ui("Evaluation Rubric", "评分标准");
    $("#closeRubricBtn").textContent = ui("Close ✕", "关闭 ✕");

    if (STATE) {
      const rid = STATE.rater.rater_id;
      if (rid.startsWith("expert_")) {
        const n = parseInt(rid.replace("expert_", ""), 10);
        $("#raterInfo").textContent = ui(`Expert ${n}`, `专家 ${n}`);
      } else {
        $("#raterInfo").textContent = `ID: ${rid.replace(/^rater_/, "")}`;
      }
      const total = STATE.queue.length;
      const done = STATE.queue.filter((q) => q.status === "done").length;
      const pct = total ? Math.round((100 * done) / total) : 0;
      $("#progressText").textContent = ui(`· ${done}/${total}`, `· 已完成 ${done}/${total}`);
      $("#progressBar").style.width = `${pct}%`;
    }

    document.querySelectorAll(".lang-opt").forEach((b) => {
      b.classList.toggle("active", b.dataset.lang === LANG);
    });
  }

  function renderStageBody(stage, cand) {
    if (stage === "construct") {
      const iv = cand.construct?.independent_variable || {};
      const dv = cand.construct?.dependent_variable || {};
      return `
        <div class="ivdv-grid">
          <div class="ivdv-box">
            <div class="ivdv-k">${ui("IV (Compared)", "自变量 IV")}</div>
            <div class="ivdv-name">${renderShort(iv.name || "—")}</div>
            <div class="ivdv-desc">${renderBlock(iv.description || "")}</div>
          </div>
          <div class="ivdv-box">
            <div class="ivdv-k">${ui("DV (Measured)", "因变量 DV")}</div>
            <div class="ivdv-name">${renderShort(dv.name || "—")}</div>
            <div class="ivdv-desc">${renderBlock(dv.description || "")}</div>
          </div>
        </div>
      `;
    }

    if (stage === "manipulation") {
      const ds = cand.manipulation?.design_structure || {};
      const factors = ds.factors || [];
      const groups = cand.manipulation?.groups || [];
      const chips = factors
        .map((f) => `<span class="meta-chip">${renderShort(f.name)}: ${assignLabel(f.assignment)}</span>`)
        .join("");
      const grpChip = `<span class="meta-chip">${ui(`${groups.length} group(s)`, `共 ${groups.length} 组`)}</span>`;
      const rationaleHtml = ds.combination_rationale
        ? `<div class="rationale-line">${renderBlock(ds.combination_rationale)}</div>`
        : "";
      const rows = [];
      groups.forEach((g, gi) => {
        (g.conditions || []).forEach((c) => {
          const role = c.comparison_role || g.comparison_role || "";
          const lv = renderLevels(c.factor_levels || g.between_subject_levels);
          const valsHtml = c.values
            ? Object.entries(c.values)
                .map(([pk, pv]) => `<div class="cond-val"><code>${esc(pk)}</code> ${renderBlock(pv)}</div>`)
                .join("")
            : "";
          rows.push(`
            <div class="cond-row">
              <div class="cond-top">
                ${rolePill(role)}
                <span style="color:#94a3b8;font-size:11px">${ui(`G${gi + 1}`, `组${gi + 1}`)}</span>
                <span>${lv}</span>
              </div>
              ${valsHtml}
            </div>
          `);
        });
      });
      return `
        <div class="meta-line">${chips}${grpChip}</div>
        ${rationaleHtml}
        <div class="cond-list">${rows.join("")}</div>
      `;
    }

    if (stage === "scenario") {
      const groups = cand.scenario || [];
      const flat = [];
      groups.forEach((g) => {
        (g.conditions || []).forEach((c) => {
          const role = c.comparison_role || g.comparison_role || "";
          flat.push({
            gIdx: g.group_index,
            role,
            levels: c.factor_levels || g.between_subject_levels || {},
            text: c.scenario_text || "",
          });
        });
      });

      // Match each Ref <-> Cmp pair within the same group first, else by maximum shared factor levels
      const refs = flat.filter((x) => x.role.includes("reference"));
      const cmps = flat.filter((x) => x.role.includes("comparison"));
      function findCounterpart(item, pool) {
        if (!pool.length) return null;
        // 1) Same group (within-subject pair)
        const sameGroup = pool.find((p) => p.gIdx === item.gIdx && p !== item);
        if (sameGroup) return sameGroup;
        // 2) Best overlap on non-focal factor levels (between-subject factorial pair)
        let best = pool[0], bestScore = -1;
        for (const p of pool) {
          let sc = 0;
          for (const [k, v] of Object.entries(item.levels || {})) {
            if (p.levels && p.levels[k] === v) sc++;
          }
          if (sc > bestScore) { bestScore = sc; best = p; }
        }
        return best;
      }

      const items = flat.map((item, idx) => {
        const isRef = item.role.includes("reference") || (idx === 0 && !item.role);
        const isCmp = item.role.includes("comparison");
        const roleCls = isRef ? "role-ref" : (isCmp ? "role-cmp" : "");
        const lvHtml = (item.levels && Object.keys(item.levels).length) ? renderLevels(item.levels) : "";

        let bodyHtml;
        if (isRef) {
          const pairCmp = findCounterpart(item, cmps);
          bodyHtml = pairCmp ? renderScenarioDiff(item.text, pairCmp.text, "ref") : renderBlock(item.text);
        } else if (isCmp) {
          const pairRef = findCounterpart(item, refs);
          bodyHtml = pairRef ? renderScenarioDiff(pairRef.text, item.text, "cmp") : renderBlock(item.text);
        } else {
          bodyHtml = renderBlock(item.text);
        }

        return `
          <div class="scen-item ${roleCls}">
            <div class="scen-head">
              ${rolePill(item.role)}
              <span>${lvHtml}</span>
            </div>
            ${bodyHtml}
          </div>
        `;
      }).join("");

      const wrapCls = flat.length === 2 ? "scen-cols" : "scen-stack";
      return `<div class="${wrapCls}">${items}</div>`;
    }

    if (stage === "measurement") {
      const m = cand.measurement || {};
      const dvName = cand.construct?.dependent_variable?.name || "";
      const rf = m.response_format || {};
      const opts = rf.options || [];
      const sc = m.scoring || {};
      const allOptsHtml = opts.map((o) => `<span><strong>${esc(o.value)}</strong> ${renderShort(o.label)}</span>`).join("");
      const items = (m.items || []).map((it) => `
        <li>
          ${renderBlock(it.text)}
          ${it.reverse_scored ? `<span class="rev-tag">${ui("Reverse", "反向计分")}</span>` : ""}
        </li>
      `).join("");
      const aggTxt = sc.aggregation === "mean" ? ui("mean", "均值 (mean)") : esc(sc.aggregation || "mean");
      const revFormula = esc(sc.reverse_formula || "6 - score");
      return `
        <div class="meas-bar">
          ${dvName ? `<span><strong>${ui("DV", "目标")}:</strong> ${renderShort(dvName)}</span>` : ""}
          <span><strong>${ui("Scale", "量表")}:</strong> ${esc(sc.minimum ?? 1)}–${esc(sc.maximum ?? 5)}</span>
        </div>
        <div class="meas-opts">${allOptsHtml}</div>
        ${rf.instruction ? `<div class="meas-inst">${renderBlock(rf.instruction)}</div>` : ""}
        <ol class="item-ol">${items}</ol>
        <div class="meas-scoring">
          <strong>${ui("Scoring", "计分规则")}:</strong> ${aggTxt} · ${ui("Reverse formula", "反向计分公式")}: <code>${revFormula}</code>
        </div>
      `;
    }
    return "";
  }

  function renderStageCard(stage, cand) {
    const cfg = STATE.rubric[stage];
    const r = DRAFT_STATE.ratings[stage];
    const isScored = typeof r.score === "number";
    const isLow = isScored && r.score <= 3;
    const cardState = isScored ? (isLow ? "scored-low" : "scored-high") : "";

    const btns = STATE.scale_anchors.map((a) => {
      const sel = r.score === a.value ? (a.value <= 3 ? "sel-low" : "sel-high") : "";
      const tip = LANG === "en" ? a.en : a.zh;
      const sub = LANG === "en" ? (a.short_en || a.en) : (a.short_zh || a.zh);
      return `<button type="button" class="score-btn ${sel}" data-stage="${stage}" data-score="${a.value}" title="${esc(tip)}"><span class="s-n">${a.value}</span><span class="s-t">${esc(sub)}</span></button>`;
    }).join("");

    const pills = cfg.error_types.map((et) => {
      const ck = r.error_types.includes(et.id) ? "checked" : "";
      return `<span class="tag-pill ${ck}" data-stage="${stage}" data-tag="${et.id}">${ui(et.en, et.zh)}</span>`;
    }).join("");
    const noteHtml = (isLow || r.error_types.length > 0 || (r.reason && r.reason.trim()))
      ? `<input type="text" class="note-line" data-stage="${stage}" value="${esc(r.reason)}" placeholder="${ui("Optional note...", "简短备注（选填）...")}" />`
      : "";
    const reasonsBar = `
      <div class="quad-reasons">
        <div class="tag-row">
          <span class="tag-label">${ui("Issue tags", "扣分原因")}:</span>
          ${pills}
        </div>
        ${noteHtml}
      </div>
    `;

    const shortTitle = LANG === "en" ? cfg.title_en.replace(/^\d+\.\s*/, "") : cfg.title_zh;
    const diffToggleHtml = stage === "scenario"
      ? `<label class="diff-inline"><input type="checkbox" id="diffToggle" ${DIFF_ENABLED ? "checked" : ""} /> ${ui("Diff", "高亮差异")}</label>`
      : "";
    const promptTxt = LANG === "en" ? cfg.prompt_en : cfg.prompt_zh;

    return `
      <section class="quad-card ${cardState}" id="sec-${stage}">
        <div class="quad-head">
          <div class="quad-title">
            <span class="stage-badge">${cfg.order}</span>
            <span>${esc(shortTitle)}</span>
            ${diffToggleHtml}
          </div>
          <div class="score-seg">${btns}</div>
        </div>
        <div class="quad-body">
          <div class="stage-prompt">${esc(promptTxt)}</div>
          ${renderStageBody(stage, cand)}
        </div>
        ${reasonsBar}
      </section>
    `;
  }

  function renderCurrentSlot() {
    const savedScrolls = {};
    document.querySelectorAll(".brief-scroll, .quad-body").forEach((el, idx) => {
      savedScrolls[idx] = el.scrollTop;
    });

    const slot = STATE.queue[CURRENT_IDX];
    const c = slot.case;
    const brief = c.study_brief;

    const tilesHtml = STATE.queue.map((q, idx) => {
      const cls = ["case-tile", q.status, idx === CURRENT_IDX ? "active" : ""].join(" ");
      const stTxt = q.status === "done" ? ui("Done", "已完成") : (q.status === "draft" ? ui("Draft", "草稿") : ui("Pending", "未做"));
      return `<button type="button" class="${cls}" data-case-idx="${idx}" title="Case ${idx + 1} · ${stTxt}">${idx + 1}</button>`;
    }).join("");

    const topSlot = $("#topbarCaseSlot");
    if (topSlot) {
      topSlot.innerHTML = `
        <div class="case-tiles">${tilesHtml}</div>
        <span class="pill-tag">${disciplineLabel(c.discipline)}</span>
      `;
    }

    const stagesHtml = STATE.stages.map((st) => renderStageCard(st, c.candidate)).join("");
    const prevTxt = ui("← Prev", "← 上一题");
    const isLast = CURRENT_IDX === STATE.queue.length - 1;
    const nextTxt = isLast ? ui("Finish ✓", "完成 ✓") : ui("Next →", "下一题 →");

    $("#appRoot").innerHTML = `
      <div class="workspace-2x2">
        <aside class="brief-pane">
          <div class="brief-header">
            <span>${ui("Study Brief", "研究需求 (Study Brief)")}</span>
            <span style="font-size:11.5px;color:#94a3b8;font-weight:500">${esc(c.blind_id)}</span>
          </div>
          <div class="brief-scroll">
            <div class="field-label">${ui("Research Question", "研究问题")}</div>
            <div class="brief-rq">${renderBlock(brief.research_question)}</div>

            <div class="field-label">${ui("Focal Contrast", "核心对比")}</div>
            <div class="contrast-bar">
              <div class="contrast-pill ref">
                <span class="ck">${ui("Reference (Ref)", "基线条件 (Ref)")}</span>
                <span class="cv">${renderShort(brief.reference_level)}</span>
              </div>
              <div class="contrast-pill cmp">
                <span class="ck">${ui("Comparison (Cmp)", "比较条件 (Cmp)")}</span>
                <span class="cv">${renderShort(brief.comparison_level)}</span>
              </div>
            </div>

            <div class="field-label">${ui("Scenario Context", "实验背景")}</div>
            <div class="brief-ctx">${renderBlock(brief.scenario_context)}</div>
          </div>

          <div class="brief-footer">
            <span class="err-inline" id="footerErr"></span>
            <div class="brief-footer-row">
              <button type="button" class="btn" id="prevBtn" ${CURRENT_IDX === 0 ? "disabled" : ""}>${prevTxt}</button>
              <button type="button" class="btn btn-primary" id="submitNextBtn">${nextTxt}</button>
            </div>
          </div>
        </aside>

        <div class="quad-grid">
          ${stagesHtml}
        </div>
      </div>
    `;

    bindEvents();
    updateHeaderChrome();
    renderRubricModal();

    document.querySelectorAll(".brief-scroll, .quad-body").forEach((el, idx) => {
      if (savedScrolls[idx]) el.scrollTop = savedScrolls[idx];
    });
  }

  function syncLocalSlotStatus() {
    const slot = STATE.queue[CURRENT_IDX];
    const allDone = missingStages().length === 0;
    const anyDone = hasAnyScore();
    slot.status = allDone ? "done" : (anyDone ? "draft" : "pending");
  }

  function scheduleAutoSave(immediate) {
    clearTimeout(DRAFT_TIMER);
    syncLocalSlotStatus();
    setSaveStatus("saving", "saving");
    const run = () => {
      const allDone = missingStages().length === 0;
      persistCurrent(!allDone, true);
    };
    if (immediate) run();
    else DRAFT_TIMER = setTimeout(run, 450);
  }

  async function persistCurrent(isDraft, silent) {
    const slot = STATE.queue[CURRENT_IDX];
    const anyScore = hasAnyScore();

    // Never send a draft request for an untouched case that has no saved record
    if (isDraft && !anyScore && !slot.saved) {
      slot.status = "pending";
      return true;
    }

    if (!isDraft) {
      const miss = missingStages();
      if (miss.length) {
        const names = miss.map((m) => LANG === "en" ? STATE.rubric[m].short_en : STATE.rubric[m].short_zh).join("、");
        const el = $("#footerErr");
        if (el) el.textContent = LANG === "en" ? `Missing score: ${names}` : `请先完成打分：${names}`;
        return false;
      }
    }

    const ratingsPayload = {};
    for (const st of STATE.stages) {
      const r = DRAFT_STATE.ratings[st];
      ratingsPayload[st] = {
        score: typeof r.score === "number" ? r.score : null,
        reason: (r.reason || "").trim(),
        error_types: (typeof r.score === "number" && r.score <= 3) ? [...r.error_types] : [],
      };
    }

    setSaveStatus("saving", "saving");
    try {
      const nowIso = new Date().toISOString();
      if (!anyScore) {
        await sbDeleteSub(STATE.rater.rater_id, slot.slot_id);
        slot.status = "pending";
        slot.saved = null;
        setSaveStatus("", "saved");
        updateHeaderChrome();
        return true;
      }
      const rec = {
        rater_id: STATE.rater.rater_id,
        slot_id: slot.slot_id,
        blind_id: slot.blind_id,
        kind: "main",
        is_draft: Boolean(isDraft),
        ratings: ratingsPayload,
        notes: "",
        dwell_time_sec: currentDwellSec(),
        updated_at: nowIso,
      };
      await sbUpsertSub(rec);
      slot.status = isDraft ? "draft" : "done";
      slot.saved = {
        slot_id: slot.slot_id,
        blind_id: slot.blind_id,
        is_draft: isDraft,
        ratings: JSON.parse(JSON.stringify(DRAFT_STATE.ratings)),
        notes: "",
        dwell_time_sec: rec.dwell_time_sec,
        updated_at: nowIso,
      };
      setSaveStatus(isDraft ? "saved" : "submitted", "saved");
      updateHeaderChrome();
      return true;
    } catch (e) {
      setSaveStatus("error", "error");
      return false;
    }
  }

  function goToSlot(newIdx) {
    if (newIdx < 0 || newIdx >= STATE.queue.length) return;
    clearTimeout(DRAFT_TIMER);
    clearTimeout(AUTO_ADVANCE_TIMER);
    CURRENT_IDX = newIdx;
    const slot = STATE.queue[CURRENT_IDX];
    DRAFT_STATE = cloneSavedToDraft(slot);
    BASE_DWELL_SEC = slot.saved?.dwell_time_sec || 0;
    SLOT_ENTER_TS = Date.now();
    renderCurrentSlot();
    document.querySelectorAll(".brief-scroll, .quad-body").forEach((el) => { el.scrollTop = 0; });
  }

  function bindEvents() {
    document.querySelectorAll(".score-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        clearTimeout(AUTO_ADVANCE_TIMER);
        const wasAllDone = missingStages().length === 0;
        const st = btn.dataset.stage;
        const val = parseInt(btn.dataset.score, 10);
        // Click an already-selected score to toggle/deselect it
        if (DRAFT_STATE.ratings[st].score === val) {
          DRAFT_STATE.ratings[st].score = undefined;
          DRAFT_STATE.ratings[st].error_types = [];
        } else {
          DRAFT_STATE.ratings[st].score = val;
          if (val >= 4) DRAFT_STATE.ratings[st].error_types = [];
        }
        const nowAllDone = missingStages().length === 0;
        syncLocalSlotStatus();
        renderCurrentSlot();
        scheduleAutoSave(true);

        // Auto-advance smoothly to the next case once all 4 stages are completed
        if (!wasAllDone && nowAllDone) {
          AUTO_ADVANCE_TIMER = setTimeout(() => {
            if (CURRENT_IDX < STATE.queue.length - 1) {
              goToSlot(CURRENT_IDX + 1);
            } else {
              const rem = STATE.queue.findIndex((q) => q.status !== "done");
              if (rem >= 0) goToSlot(rem);
              else alert(LANG === "en" ? `All ${STATE.queue.length} cases are complete. Thank you!` : `🎉 全部 ${STATE.queue.length} 题盲评已完成，非常感谢您的评审！`);
            }
          }, 450);
        }
      });
    });

    document.querySelectorAll(".tag-pill").forEach((pill) => {
      pill.addEventListener("click", () => {
        clearTimeout(AUTO_ADVANCE_TIMER);
        const st = pill.dataset.stage;
        const tag = pill.dataset.tag;
        const list = DRAFT_STATE.ratings[st].error_types;
        const i = list.indexOf(tag);
        if (i >= 0) list.splice(i, 1);
        else list.push(tag);
        renderCurrentSlot();
        scheduleAutoSave(false);
      });
    });

    document.querySelectorAll(".note-line").forEach((inp) => {
      inp.addEventListener("focus", () => clearTimeout(AUTO_ADVANCE_TIMER));
      inp.addEventListener("input", () => {
        clearTimeout(AUTO_ADVANCE_TIMER);
        DRAFT_STATE.ratings[inp.dataset.stage].reason = inp.value;
        scheduleAutoSave(false);
      });
    });

    $("#diffToggle")?.addEventListener("change", (e) => {
      DIFF_ENABLED = e.target.checked;
      renderCurrentSlot();
    });

    document.querySelectorAll(".case-tile").forEach((tile) => {
      tile.addEventListener("click", async () => {
        const idx = parseInt(tile.dataset.caseIdx, 10);
        if (idx === CURRENT_IDX) return;
        const allDone = missingStages().length === 0;
        await persistCurrent(!allDone, true);
        goToSlot(idx);
      });
    });

    $("#prevBtn")?.addEventListener("click", async () => {
      const allDone = missingStages().length === 0;
      await persistCurrent(!allDone, true);
      goToSlot(CURRENT_IDX - 1);
    });

    $("#submitNextBtn")?.addEventListener("click", async () => {
      const allDone = missingStages().length === 0;
      await persistCurrent(!allDone, true);
      if (CURRENT_IDX < STATE.queue.length - 1) {
        goToSlot(CURRENT_IDX + 1);
      } else {
        const rem = STATE.queue.findIndex((q) => q.status !== "done");
        if (rem >= 0) goToSlot(rem);
        else {
          alert(LANG === "en" ? `All ${STATE.queue.length} cases are complete. Thank you!` : `🎉 全部 ${STATE.queue.length} 题盲评已完成，非常感谢您的评审！`);
          renderCurrentSlot();
        }
      }
    });
  }

  function renderRubricModal() {
    if (!STATE) return;
    const rules = STATE.general_rules.en.map((en, i) => {
      const zh = STATE.general_rules.zh[i];
      if (LANG === "en") return `<li style="margin-bottom:4px">${esc(en)}</li>`;
      if (LANG === "zh") return `<li style="margin-bottom:4px">${esc(zh)}</li>`;
      return `<li style="margin-bottom:5px">${esc(zh)}<div style="color:#64748b;font-size:12px">${esc(en)}</div></li>`;
    }).join("");

    // Show 5 -> 1 descending in the guide so high-to-low reads intuitively
    const descAnchors = [...STATE.scale_anchors].sort((a, b) => b.value - a.value);
    const anchorsHtml = descAnchors.map((a) => {
      const pillCls = a.value >= 4 ? "hi" : "lo";
      const lbl = LANG === "en" ? esc(a.en) : (LANG === "zh" ? esc(a.zh) : `${esc(a.zh)} / ${esc(a.en)}`);
      const desc = LANG === "en" ? esc(a.desc_en || "") : (LANG === "zh" ? esc(a.desc_zh || "") : `${esc(a.desc_zh || "")}<div style="color:#64748b;font-size:11.5px">${esc(a.desc_en || "")}</div>`);
      return `<tr><td style="width:36px"><span class="score-pill-sm ${pillCls}">${a.value}</span></td><td style="white-space:nowrap;font-weight:600">${lbl}</td><td>${desc}</td></tr>`;
    }).join("");

    const stageRows = STATE.stages.map((st) => {
      const c = STATE.rubric[st];
      const name = LANG === "en" ? c.title_en : (LANG === "zh" ? `${c.order}. ${c.title_zh}` : `${c.title_en} · ${c.title_zh}`);
      const pTxt = LANG === "en" ? esc(c.pass_en) : (LANG === "zh" ? esc(c.pass_zh) : `${esc(c.pass_zh)}<div style="color:#64748b;font-size:11.5px">${esc(c.pass_en)}</div>`);
      const fTxt = LANG === "en" ? esc(c.fail_en) : (LANG === "zh" ? esc(c.fail_zh) : `${esc(c.fail_zh)}<div style="color:#64748b;font-size:11.5px">${esc(c.fail_en)}</div>`);
      return `<tr><td style="white-space:nowrap;font-weight:700">${esc(name)}</td><td>${pTxt}</td><td>${fTxt}</td></tr>`;
    }).join("");

    const startBtnTxt = LANG === "en" ? "Got it, Start Review" : "我已了解，开始评审";
    const footHint = LANG === "en"
      ? `Total ${STATE.queue.length} cases (~12–18 min). Auto-saves on every click.`
      : `共 ${STATE.queue.length} 题（约 12–18 分钟），每次点击自动保存，4 项打完自动进下一题。`;

    $("#rubricModalBody").innerHTML = `
      <div class="modal-sec-title">${ui("1. Overview & General Rules", "一、任务说明与评审原则")}</div>
      <ul style="margin:0 0 10px 18px;padding:0">${rules}</ul>

      <div class="modal-sec-title">${ui("2. 1–5 Rating Scale", "二、1–5 分值标准（重点区分 4 分 vs. 3 分）")}</div>
      <table class="data-table" style="margin-bottom:12px">
        <thead><tr><th>${ui("Score", "分值")}</th><th>${ui("Level", "档位")}</th><th>${ui("Criteria", "判定说明")}</th></tr></thead>
        <tbody>${anchorsHtml}</tbody>
      </table>

      <div class="modal-sec-title">${ui("3. Four-Stage Quick Guide", "三、四阶段判定速查表")}</div>
      <table class="data-table">
        <thead><tr><th>${ui("Stage", "阶段")}</th><th style="color:#15803d">${ui("4–5 (Meets Goal)", "4–5 分（满足目标）")}</th><th style="color:#b91c1c">${ui("1–3 (Substantive Issue)", "1–3 分（存在实质缺陷）")}</th></tr></thead>
        <tbody>${stageRows}</tbody>
      </table>

      <div class="modal-footer">
        <span style="font-size:12px;color:#64748b">${esc(footHint)}</span>
        <button type="button" class="btn btn-primary" id="modalStartBtn">${esc(startBtnTxt)}</button>
      </div>
    `;

    $("#modalStartBtn")?.addEventListener("click", closeRubricModal);
  }

  function closeRubricModal() {
    $("#rubricModal").classList.remove("open");
    const gk = STATE?.rater?.rater_id || TOKEN || "default"; localStorage.setItem(`autobe_seen_guide_${gk}`, "1");
  }

  async function init() {
    document.querySelectorAll(".lang-opt").forEach((btn) => {
      btn.addEventListener("click", () => {
        LANG = btn.dataset.lang;
        localStorage.setItem("autobe_eval_lang", LANG);
        updateHeaderChrome();
        if (STATE) renderCurrentSlot();
      });
    });

    $("#openRubricBtn").addEventListener("click", () => $("#rubricModal").classList.add("open"));
    $("#closeRubricBtn").addEventListener("click", closeRubricModal);
    $("#rubricModal").addEventListener("click", (e) => {
      if (e.target === $("#rubricModal")) closeRubricModal();
    });

    updateHeaderChrome();

    try {
      const resp = await fetch("./data/public_bundle.json", { cache: "no-cache" });
      if (!resp.ok) throw new Error(`Failed to load cases (${resp.status})`);
      const bundle = await resp.json();
      const { preset, raterId } = getOrCreateDeviceRaterId(TOKEN, bundle);

      const rawQueue = preset
        ? preset.queue
        : seededShuffle(bundle.case_ids || Object.keys(bundle.cases), raterId).map((bid, idx) => ({
            index: idx + 1,
            slot_id: `Q${String(idx + 1).padStart(2, "0")}`,
            blind_id: bid,
          }));

      const savedMap = await sbFetchRaterSubs(raterId);
      // Match saved records by blind_id OR slot_id so order is always safe
      const savedByBlind = {};
      for (const s of Object.values(savedMap)) {
        if (s && s.blind_id) savedByBlind[s.blind_id] = s;
      }

      const queue = rawQueue.map((slot) => {
        const sub = savedMap[slot.slot_id] || savedByBlind[slot.blind_id];
        const hasScored = Boolean(sub && sub.ratings && Object.values(sub.ratings).some((v) => v && typeof v.score === "number"));
        const status = (sub && !sub.is_draft) ? "done" : (hasScored ? "draft" : "pending");
        return {
          index: slot.index,
          slot_id: slot.slot_id,
          blind_id: slot.blind_id,
          display_kind: "evaluation",
          status,
          saved: status !== "pending" ? sub : null,
          case: bundle.cases[slot.blind_id],
        };
      });

      const shortId = raterId.replace(/^rater_/, "#");
      STATE = {
        rater: {
          rater_id: raterId,
          display_name: preset ? preset.display_name : `Reviewer ${shortId}`,
          scope: `${queue.length} cases`,
        },
        stages: bundle.stages,
        scale_anchors: bundle.scale_anchors,
        general_rules: bundle.general_rules,
        rubric: bundle.rubric,
        translations_zh: bundle.translations_zh,
        queue,
      };
      const firstPending = STATE.queue.findIndex((q) => q.status !== "done");
      goToSlot(firstPending >= 0 ? firstPending : 0);
      if (!localStorage.getItem(`autobe_seen_guide_${raterId}`)) {
        $("#rubricModal").classList.add("open");
      }
    } catch (e) {
      $("#appRoot").innerHTML = `<div class="center-box"><h3>Connection Error</h3><p style="color:#dc2626">${esc(e.message)}</p></div>`;
    }
  }

  init();
})();
