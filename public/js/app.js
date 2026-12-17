(function () {
  "use strict";

  /* ---------- API helpers ---------- */

  async function fetchJson(url, options) {
    const response = await fetch(url, options);
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      const err = new Error(`Request to ${url} failed (${response.status}): ${text}`);
      err.status = response.status; // lets callers distinguish a 401 (needs re-login) from other failures
      throw err;
    }
    return response.json();
  }

  function isoDate(d) {
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }

  // A few table-rendering paths below build rows via innerHTML string
  // concatenation and now need to interpolate a device name — user-controlled
  // input (see the stored-XSS fix in renderDeviceRow) — so escape it first.
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function parseIsoDate(s) {
    const [y, m, d] = s.split("-").map(Number);
    return new Date(y, m - 1, d);
  }

  function parseHHMMToMinutes(s) {
    const [h, m] = s.split(":").map(Number);
    return h * 60 + m;
  }

  function formatShortDate(d) {
    return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  }

  function formatWeekday(d) {
    return d.toLocaleDateString("en-US", { weekday: "short" });
  }

  function startOfDay(d) {
    const r = new Date(d);
    r.setHours(0, 0, 0, 0);
    return r;
  }

  const today = startOfDay(new Date());

  function mondayOf(d) {
    const r = startOfDay(d);
    const wd = r.getDay(); // 0 Sun .. 6 Sat
    const diff = (wd === 0 ? -6 : 1 - wd);
    r.setDate(r.getDate() + diff);
    return r;
  }

  /* ---------- Safe localStorage wrapper ---------- */
  // localStorage can throw (private browsing, disabled storage, quota) — every
  // call site goes through here so a failure is a silent no-op / fallback
  // rather than an uncaught exception that would break the app.

  function safeGetItem(key) {
    try {
      return localStorage.getItem(key);
    } catch (err) {
      return null;
    }
  }
  function safeSetItem(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch (err) {
      // Ignore — persistence is a nice-to-have, not required for this session to work.
    }
  }
  function safeRemoveItem(key) {
    try {
      localStorage.removeItem(key);
    } catch (err) {
      // Ignore, see safeSetItem.
    }
  }

  /* ---------- State ---------- */

  const DEVICE_STORAGE_KEY = "wtk_selected_device";
  const CORE_HOURS_ONLY_STORAGE_KEY = "wtk_timeline_core_hours_only";
  const DAY_TYPE_STORAGE_KEY = "wtk_day_type";
  const WORK_TYPE_STORAGE_KEY = "wtk_work_type";
  const COMPARE_STORAGE_KEY = "wtk_compare_period";
  const AI_OVERLAY_STORAGE_KEY = "wtk_ai_overlay";
  const AI_ONLY_STORAGE_KEY = "wtk_ai_only";
  const PROJECT_STORAGE_KEY = "wtk_project";

  const state = {
    periodMode: "week",  // "week" | "month"
    displayMode: "totals", // "totals" | "timeline" — timeline is week-only
    weekOffset: 0,        // 0 = current week (Mon-Sun), -1 = previous week, etc.
    monthOffset: 0,       // 0 = current calendar month, -1 = previous month, etc.
    coreHoursStartMinutes: 9 * 60,  // refreshed from settings; used by the timeline chart
    coreHoursEndMinutes: 18 * 60,
    deviceStaleThresholdHours: 24,  // refreshed from settings; used by the device health banner
    weeklyTargetHours: 40,          // refreshed from settings; used by the weekly target/balance card
    balanceWindowWeeks: 8,          // refreshed from settings; how many complete past weeks "carried balance" sums over
    balanceStartDate: null,         // Date or null; refreshed from settings; days before it don't count toward the balance
    selectedDeviceId: safeGetItem(DEVICE_STORAGE_KEY) || "", // "" = all devices combined
    timelineCoreHoursOnly: safeGetItem(CORE_HOURS_ONLY_STORAGE_KEY) === "1", // crop the timeline y-axis to core hours ± 1h
    dayType: safeGetItem(DAY_TYPE_STORAGE_KEY) || "all", // "all" | "weekday" | "weekend"
    workType: safeGetItem(WORK_TYPE_STORAGE_KEY) || "all", // "all" | "work" | "leisure"
    // The rhythm card is about when you start and stop working, so it is
    // always work time (leisure would skew the read) and ignores the period.
    rhythmWorkType: "work",
    compareEnabled: safeGetItem(COMPARE_STORAGE_KEY) === "1", // ghost bars for the previous period on the weekly overview chart
    aiOverlay: safeGetItem(AI_OVERLAY_STORAGE_KEY) === "1", // show AI-tool time as an overlay (v1.38)
    aiOnly: safeGetItem(AI_ONLY_STORAGE_KEY) === "1",       // count only time spent in AI tools
    // Project filter (v1.51): "" = all, "none" = work time without a project,
    // otherwise a project id. Project time is always work time.
    project: safeGetItem(PROJECT_STORAGE_KEY) || "",
    // One calendar period (day, week or month, stepped back with an offset)
    // drives everything below the filter bar.
    periodUnit: ["day", "week", "month"].includes(safeGetItem("wtk_period_unit")) ? safeGetItem("wtk_period_unit") : "week",
    periodOffset: 0, // 0 = the current day/week/month, -1 = the one before, ...
  };

  // Start (inclusive) and end (exclusive) of the selected period. A period
  // that is still running ends today, so totals and averages never count
  // days that haven't happened yet.
  function periodBounds() {
    const u = state.periodUnit, o = state.periodOffset;
    let start, fullEnd;
    if (u === "day") { start = addDaysToToday(o); fullEnd = new Date(start); fullEnd.setDate(fullEnd.getDate() + 1); }
    else if (u === "week") { start = new Date(mondayOf(today)); start.setDate(start.getDate() + 7 * o); fullEnd = new Date(start); fullEnd.setDate(fullEnd.getDate() + 7); }
    else { start = new Date(today.getFullYear(), today.getMonth() + o, 1); fullEnd = new Date(start.getFullYear(), start.getMonth() + 1, 1); }
    const tomorrow = addDaysToToday(1);
    const end = fullEnd > tomorrow ? tomorrow : fullEnd;
    const days = Math.max(1, Math.round((end - start) / 86400000));
    return { start, end, fullEnd, days };
  }

  function periodLabel() {
    const { start, fullEnd } = periodBounds();
    const u = state.periodUnit, o = state.periodOffset;
    const last = new Date(fullEnd); last.setDate(last.getDate() - 1);
    if (u === "day") {
      const name = o === 0 ? "Today" : o === -1 ? "Yesterday" : start.toLocaleDateString("en-US", { weekday: "long" });
      return { name, dates: start.toLocaleDateString("en-US", { month: "short", day: "numeric" }) };
    }
    if (u === "week") {
      const name = o === 0 ? "This week" : o === -1 ? "Last week" : "Week of " + formatShortDate(start);
      return { name, dates: formatShortDate(start) + " – " + formatShortDate(last) };
    }
    const name = o === 0 ? "This month" : o === -1 ? "Last month" : start.toLocaleDateString("en-US", { month: "long" });
    return { name, dates: start.toLocaleDateString("en-US", { month: "long", year: "numeric" }) };
  }

  // The overview chart shows the selected week or month; a single day shows
  // its week, so the day stays in context.
  function syncOverviewFromPeriod() {
    const { start } = periodBounds();
    if (state.periodUnit === "month") {
      state.periodMode = "month";
      state.monthOffset = (start.getFullYear() - today.getFullYear()) * 12 + start.getMonth() - today.getMonth();
    } else {
      state.periodMode = "week";
      state.weekOffset = Math.round((mondayOf(start) - mondayOf(today)) / (7 * 86400000));
    }
  }

  function setProject(project) {
    state.project = project || "";
    if (state.project) safeSetItem(PROJECT_STORAGE_KEY, state.project);
    else safeRemoveItem(PROJECT_STORAGE_KEY);
  }

  function setAiOverlay(on) {
    state.aiOverlay = !!on;
    safeSetItem(AI_OVERLAY_STORAGE_KEY, state.aiOverlay ? "1" : "0");
  }

  function setAiOnly(on) {
    state.aiOnly = !!on;
    safeSetItem(AI_ONLY_STORAGE_KEY, state.aiOnly ? "1" : "0");
  }

  function setSelectedDeviceId(deviceId) {
    state.selectedDeviceId = deviceId || "";
    if (deviceId) {
      safeSetItem(DEVICE_STORAGE_KEY, deviceId);
    } else {
      safeRemoveItem(DEVICE_STORAGE_KEY);
    }
  }

  function setDayType(dayType) {
    state.dayType = dayType || "all";
    safeSetItem(DAY_TYPE_STORAGE_KEY, state.dayType);
  }

  function setWorkType(workType) {
    state.workType = workType || "all";
    safeSetItem(WORK_TYPE_STORAGE_KEY, state.workType);
  }

  // Reflects the current filter state into the URL (via replaceState, so
  // filter clicks don't pollute browser history) so the dashboard's state can
  // be bookmarked or shared as a link.
  function updateUrlFromState() {
    const params = new URLSearchParams(location.search);
    if (state.workType !== "all") params.set("workType", state.workType);
    else params.delete("workType");

    params.delete("range");
    params.set("period", state.periodUnit);
    if (state.periodOffset) params.set("offset", String(state.periodOffset)); else params.delete("offset");

    if (state.dayType !== "all") params.set("dayType", state.dayType);
    else params.delete("dayType");

    if (state.aiOverlay) params.set("aiOverlay", "true"); else params.delete("aiOverlay");
    if (state.aiOnly) params.set("aiOnly", "true"); else params.delete("aiOnly");
    if (state.project) params.set("project", state.project); else params.delete("project");

    const query = params.toString();
    history.replaceState(null, "", query ? "?" + query : location.pathname);
  }

  const VALID_WORK_TYPES = ["all", "work", "leisure"];
  const VALID_DAY_TYPES = ["all", "weekday", "weekend"];

  // Applies workType/range/dayType from the URL query string (if present and
  // valid) on top of whatever setDayType/setWorkType already loaded from
  // localStorage above — a shared/bookmarked link is meant to override the
  // viewer's own last-used filters, not just seed a default. Invalid or
  // unrecognized values are ignored, falling back to the localStorage value,
  // so a malformed query string can't put the dashboard in a broken state.
  function bootstrapStateFromUrl() {
    const params = new URLSearchParams(location.search);

    const workType = params.get("workType");
    if (VALID_WORK_TYPES.includes(workType)) setWorkType(workType);

    const dayType = params.get("dayType");
    if (VALID_DAY_TYPES.includes(dayType)) setDayType(dayType);

    const unit = params.get("period");
    if (["day", "week", "month"].includes(unit)) state.periodUnit = unit;
    const off = parseInt(params.get("offset") || "0", 10);
    if (Number.isFinite(off) && off <= 0) state.periodOffset = off;

    const aiOverlay = params.get("aiOverlay");
    if (aiOverlay === "true" || aiOverlay === "false") setAiOverlay(aiOverlay === "true");
    const aiOnly = params.get("aiOnly");
    if (aiOnly === "true" || aiOnly === "false") setAiOnly(aiOnly === "true");

    // Only a project the dashboard knows (loaded before this runs), so a
    // stale link can't make every stats request fail with 404.
    const project = params.get("project");
    if (project === "none" || projectsCache.some(p => p.id === project)) {
      setProject(project);
      projectFilterSelect.value = state.project;
    }
  }

  // Re-syncs the segmented-button aria-pressed state after
  // bootstrapStateFromUrl() may have changed state without going through a
  // click handler.
  function syncFilterButtonsFromState() {
    document.getElementById("dayTypeGroup").querySelectorAll(".segmented-btn").forEach(btn => {
      btn.setAttribute("aria-pressed", btn.getAttribute("data-day-type") === state.dayType ? "true" : "false");
    });

    document.getElementById("workTypeGroup").querySelectorAll(".segmented-btn").forEach(btn => {
      btn.setAttribute("aria-pressed", btn.getAttribute("data-work-type") === state.workType ? "true" : "false");
    });

    document.getElementById("aiOverlayToggle").checked = state.aiOverlay;
    document.getElementById("aiOnlyToggle").checked = state.aiOnly;
  }

  function withDeviceParam(params) {
    if (state.selectedDeviceId) params.set("deviceId", state.selectedDeviceId);
    return params;
  }

  // Every stats endpoint that supports day-of-week scoping shares this —
  // "live" and "first-activity" deliberately don't call it (see their fetch
  // functions below).
  function withStatsParams(params) {
    withDeviceParam(params);
    if (state.dayType !== "all") params.set("dayType", state.dayType);
    if (state.workType !== "all") params.set("workType", state.workType);
    if (state.aiOnly) params.set("aiOnly", "true");
    if (state.aiOverlay) params.set("aiOverlay", "true");
    if (state.project) params.set("project", state.project);
    return params;
  }

  /* ---------- Formatting ---------- */

  function fmtHours(h) {
    let hrs = Math.floor(h);
    let mins = Math.round((h - hrs) * 60);
    if (mins === 60) { hrs += 1; mins = 0; }
    return hrs + "h " + String(mins).padStart(2, "0") + "m";
  }

  function fmtMinutes(m) {
    const hrs = Math.floor(m / 60);
    const mins = Math.round(m % 60);
    return hrs > 0 ? hrs + "h " + String(mins).padStart(2, "0") + "m" : mins + "m";
  }

  function deltaHtml(current, previous, higherIsGood) {
    if (previous === 0 && current === 0) return "";
    const diff = current - previous;
    const pct = previous === 0 ? 100 : Math.round((diff / previous) * 100);
    const dir = diff >= 0 ? "up" : "down";
    const good = (diff >= 0) === higherIsGood;
    const arrow = diff >= 0 ? "↑" : "↓";
    return '<span class="delta ' + dir + ' ' + (good ? "good" : "bad") + '">' + arrow + " " + Math.abs(pct) + "% vs prior period</span>";
  }

  function sparklinePath(values, w, h) {
    if (!values.length) return { line: "", lastX: 0, lastY: h / 2 };
    const max = Math.max.apply(null, values.concat([0.001]));
    const stepX = w / (values.length - 1 || 1);
    const pts = values.map((v, i) => [i * stepX, h - (v / max) * h]);
    const d = pts.map((p, i) => (i === 0 ? "M" : "L") + p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ");
    const last = pts[pts.length - 1];
    return { line: d, lastX: last[0], lastY: last[1] };
  }

  /* ---------- Tooltip helper ---------- */

  const tooltip = document.getElementById("tooltip");
  const ttLabel = document.getElementById("ttLabel");
  const ttValue = document.getElementById("ttValue");

  function showTooltip(x, y, label, value) {
    tooltip.style.left = x + "px";
    tooltip.style.top = (y - 10) + "px";
    ttLabel.textContent = label;
    ttValue.textContent = value;
    tooltip.classList.add("visible");
  }
  function hideTooltip() { tooltip.classList.remove("visible"); }

  /* ---------- Data fetching ---------- */

  async function fetchSummary(rangeDays, endDate) {
    const params = withStatsParams(new URLSearchParams({ days: String(rangeDays) }));
    if (endDate) params.set("end", isoDate(endDate));
    return fetchJson("/api/stats/summary?" + params.toString());
  }

  async function fetchWeek(mondayDate) {
    const params = withStatsParams(new URLSearchParams({ start: isoDate(mondayDate) }));
    return fetchJson("/api/stats/week?" + params.toString());
  }

  async function fetchWeekTimeline(mondayDate) {
    const params = withStatsParams(new URLSearchParams({ start: isoDate(mondayDate) }));
    return fetchJson("/api/stats/week-timeline?" + params.toString());
  }

  async function fetchMonth(anyDateInMonth) {
    const params = withStatsParams(new URLSearchParams({ month: isoDate(anyDateInMonth) }));
    return fetchJson("/api/stats/month?" + params.toString());
  }


  async function fetchSessions(rangeDays, endDate) {
    const params = withStatsParams(new URLSearchParams({ days: String(rangeDays) }));
    if (endDate) params.set("end", isoDate(endDate));
    return fetchJson("/api/stats/sessions?" + params.toString());
  }

  async function fetchSettings() {
    return fetchJson("/api/settings");
  }

  async function saveSettings(dto) {
    return fetchJson("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(dto),
    });
  }

  // Weekly target/balance always measures *work* time against the target,
  // regardless of the global "work/leisure" filter chip — deliberately not
  // routed through withStatsParams (which would apply state.workType and
  // state.dayType), same reasoning as the other unfiltered fetches. Device
  // filtering still applies, since "is this device's balance on track" is a
  // legitimate question.
  //
  // Batched (one request for all balanceWindowWeeks + 1 weeks, not one per
  // week) since renderTargetBalance() needs this on every refresh — see
  // docs/IMPLEMENTATION_NOTES.md ("Dashboard polling exceeded Neon's
  // free-tier network transfer allowance").
  async function fetchWeeksForBalance(firstMondayDate, count) {
    const params = withDeviceParam(
      new URLSearchParams({ start: isoDate(firstMondayDate), count: String(count), workType: "work" }),
    );
    const data = await fetchJson("/api/stats/weeks?" + params.toString());
    return data.weeks;
  }

  // The daily-rhythm chart wants the real first-to-last-activity span of a
  // day, so — like fetchWeeksForBalance above — it deliberately bypasses the
  // global dayType/workType filter chips (only the device filter still
  // applies), but has its own work/leisure/both control (state.rhythmWorkType).
  async function fetchWeekTimelineForRhythm(mondayDate) {
    const params = withDeviceParam(new URLSearchParams({ start: isoDate(mondayDate) }));
    if (state.rhythmWorkType !== "all") params.set("workType", state.rhythmWorkType);
    return fetchJson("/api/stats/week-timeline?" + params.toString());
  }

  /* ---------- Stat tiles ---------- */

  async function renderStatTiles() {
    const rangeDays = effectiveRangeDays();
    const rangeEnd = effectiveRangeEnd();
    // Previous-period comparison always covers the same number of days
    // immediately before the current window.
    const pStart = periodBounds().start;
    const prevStart = state.periodUnit === "month"
      ? new Date(pStart.getFullYear(), pStart.getMonth() - 1, 1)
      : new Date(pStart.getFullYear(), pStart.getMonth(), pStart.getDate() - (state.periodUnit === "week" ? 7 : 1));
    const previousEnd = new Date(prevStart.getFullYear(), prevStart.getMonth(), prevStart.getDate() + rangeDays);
    const [current, previous, trendSummary] = await Promise.all([
      fetchSummary(rangeDays, rangeEnd),
      fetchSummary(rangeDays, previousEnd),
      fetchSummary(12),
    ]);

    const sparkValues = trendSummary.daily.map(d => d.hours);
    const spark = sparklinePath(sparkValues, 96, 28);

    const tiles = [
      {
        label: "Total hours",
        value: fmtHours(current.totalHours),
        deltaHtml: deltaHtml(current.totalHours, previous.totalHours, true),
        spark: true,
      },
      {
        label: "Avg hours / active day",
        value: fmtHours(current.averageHoursPerActiveDay),
        deltaHtml: deltaHtml(current.averageHoursPerActiveDay, previous.averageHoursPerActiveDay, true),
        spark: false,
      },
      {
        label: "Longest session",
        value: fmtMinutes(current.longestSessionMinutes),
        deltaHtml: deltaHtml(current.longestSessionMinutes, previous.longestSessionMinutes, true),
        spark: false,
      },
    ];

    if (typeof current.aiHours === "number") {
      const share = current.totalHours > 0 ? Math.round((current.aiHours / current.totalHours) * 100) : 0;
      tiles.splice(1, 0, {
        label: "Time in AI tools",
        value: fmtHours(current.aiHours),
        deltaHtml: '<span class="delta">' + share + "% of tracked time</span>",
        spark: false,
      });
    }
    renderAiToolsCard(current);

    const grid = document.getElementById("statGrid");
    grid.innerHTML = "";
    tiles.forEach(t => {
      const tile = document.createElement("div");
      tile.className = "stat-tile";
      const sparkSvg = t.spark
        ? '<svg class="spark" width="96" height="28" viewBox="0 0 96 28"><path d="' + spark.line + '" fill="none" stroke="var(--text-muted)" stroke-width="1.5"/><circle cx="' + spark.lastX.toFixed(1) + '" cy="' + spark.lastY.toFixed(1) + '" r="2.5" fill="var(--series-1)"/></svg>'
        : "";
      const label = document.createElement("div");
      label.className = "label";
      label.textContent = t.label;
      tile.appendChild(label);

      const valueRow = document.createElement("div");
      valueRow.className = "value-row";
      const value = document.createElement("span");
      value.className = "value";
      value.textContent = t.value;
      valueRow.appendChild(value);
      tile.appendChild(valueRow);

      const deltaWrap = document.createElement("div");
      deltaWrap.innerHTML = t.deltaHtml || "";
      if (!t.deltaHtml) deltaWrap.style.height = "16px";
      tile.appendChild(deltaWrap);

      if (sparkSvg) {
        const sparkWrap = document.createElement("div");
        sparkWrap.innerHTML = sparkSvg;
        tile.appendChild(sparkWrap.firstChild);
      }

      grid.appendChild(tile);
    });
  }

  // "AI time by tool" card: only with the overlay on; a short hint otherwise
  // so the card doesn't silently vanish when only "AI time only" is set.
  function renderAiToolsCard(summary) {
    const card = document.getElementById("aiToolsCard");
    card.style.display = state.aiOverlay || state.aiOnly ? "" : "none";
    const body = document.getElementById("aiToolsBody");
    const caption = document.getElementById("aiToolsCaption");
    if (!state.aiOverlay) {
      caption.textContent = "";
      body.innerHTML = '<div class="ai-placeholder">Turn on “AI overlay” to see the split by tool.</div>';
      return;
    }
    const tools = (summary.aiByTool || []).slice().sort((a, b) => b.hours - a.hours);
    caption.textContent = "Selected range · a subset of tracked time";
    if (tools.length === 0) {
      body.innerHTML = '<div class="ai-placeholder">No AI-tool time in this range.</div>';
      return;
    }
    const max = Math.max.apply(null, tools.map(t => t.hours));
    body.innerHTML = tools.map(t =>
      '<div class="ai-tool-row"><span>' + escapeHtml(t.tool) + '</span><span class="ai-tool-track"><span class="ai-tool-fill" style="display:block;width:' +
      Math.max(2, (t.hours / max) * 100).toFixed(1) + '%"></span></span><span class="num">' + fmtHours(t.hours) + "</span></div>"
    ).join("");
  }

  // Day count of the selected period (a running period ends today).
  function effectiveRangeDays() {
    return periodBounds().days;
  }

  // Exclusive end date of the selected period, passed as `?end=` to the stats endpoints.
  function effectiveRangeEnd() {
    return periodBounds().end;
  }

  function addDaysToToday(offset) {
    const d = new Date(today);
    d.setDate(d.getDate() + offset);
    return d;
  }

  // Daily overview: the selected day as a rising curve of accumulated work time
  // toward the 8h target, with leisure as marks on the baseline. A running day
  // shows "now" and, while under target, a dotted forecast at the current pace.
  async function renderDayChart() {
    const day0 = periodBounds().start;
    const data = await fetchWeekTimeline(mondayOf(day0));
    const dayData = data.days.find(d => startOfDay(parseIsoDate(d.date)).getTime() === day0.getTime());
    const segments = dayData ? dayData.segments : [];
    // "Both" counts everything, like the ring and the other overview figures;
    // the leisure stretches are then drawn in the leisure color on the curve.
    const counted = segments.filter(sg => state.workType === "all" || (state.workType === "leisure" ? sg.workType === "leisure" : sg.workType !== "leisure"))
      .sort((a, b) => a.startMinutes - b.startMinutes);
    const total = counted.reduce((sum, sg) => sum + (sg.endMinutes - sg.startMinutes), 0);
    const isToday = day0.getTime() === today.getTime();
    const nowMin = isToday ? new Date().getHours() * 60 + new Date().getMinutes() : null;
    const showTarget = state.workType !== "leisure" && !state.project;
    const target = 8 * 60;

    document.getElementById("periodTitle").textContent = "Daily overview";
    document.getElementById("weeklyCaption").textContent = (state.workType === "leisure" ? "Leisure" : state.workType === "work" ? "Work" : "Tracked") + " time accumulated through the day";
    const label = periodLabel();
    document.getElementById("weeklySummaryLine").textContent = label.name + " · " + label.dates + " · " + fmtMinutes(total) +
      (showTarget ? (total >= target ? " · target reached" : " · " + fmtMinutes(target - total) + " to the 8h target") : "");

    const W = 1040, H = 300, padL = 40, padR = 14, padT = 26, padB = 30;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const allMins = segments.flatMap(sg => [sg.startMinutes, sg.endMinutes]);
    const h0 = Math.max(0, Math.min(6, allMins.length ? Math.floor(Math.min.apply(null, allMins) / 60) : 6));
    const h1 = Math.min(24, Math.max(22, allMins.length ? Math.ceil(Math.max.apply(null, allMins) / 60) : 22));
    const xOf = m => padL + ((m / 60 - h0) / (h1 - h0)) * plotW;
    const yMax = Math.max(showTarget ? target : 0, total, 60) * 1.08;
    const yOf = m => padT + plotH - (m / yMax) * plotH;
    const svg = document.getElementById("dayCurveSvg");
    const parts = [];

    const step = yMax > 600 ? 120 : yMax > 300 ? 60 : 30;
    for (let m = 0; m <= yMax; m += step) {
      const y = yOf(m);
      parts.push('<line class="' + (m === 0 ? "baseline" : "gridline") + '" x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '"></line>');
      parts.push('<text class="axis-label" x="' + (padL - 8) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">' + Math.round(m / 60) + 'h</text>');
    }
    for (let h = h0; h <= h1; h += (h1 - h0) > 12 ? 2 : 1) {
      const x = xOf(h * 60);
      parts.push('<line class="gridline" x1="' + x.toFixed(1) + '" y1="' + padT + '" x2="' + x.toFixed(1) + '" y2="' + (padT + plotH) + '"></line>');
      parts.push('<text class="axis-label" x="' + x.toFixed(1) + '" y="' + (H - 10) + '" text-anchor="middle">' + String(h).padStart(2, "0") + '</text>');
    }
    if (showTarget) {
      const ty = yOf(target);
      parts.push('<line class="target-line" x1="' + padL + '" y1="' + ty.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + ty.toFixed(1) + '"></line>');
      parts.push('<text class="target-label" x="' + (W - padR) + '" y="' + (ty - 5).toFixed(1) + '" text-anchor="end">8h work target</text>');
    }

    // Accumulated curve: flat between sessions, rising during them.
    const pts = [[xOf(h0 * 60), yOf(0)]];
    let acc = 0;
    const leisureRuns = [];
    counted.forEach(sg => {
      pts.push([xOf(sg.startMinutes), yOf(acc)]);
      const before = acc;
      acc += sg.endMinutes - sg.startMinutes;
      pts.push([xOf(sg.endMinutes), yOf(acc)]);
      if (sg.workType === "leisure" && state.workType === "all") leisureRuns.push([xOf(sg.startMinutes), yOf(before), xOf(sg.endMinutes), yOf(acc)]);
    });
    const endX = isToday ? xOf(Math.max(nowMin, counted.length ? counted[counted.length - 1].endMinutes : 0)) : xOf(h1 * 60);
    pts.push([endX, yOf(acc)]);
    const d = pts.map((q, i) => (i ? "L" : "M") + q[0].toFixed(1) + " " + q[1].toFixed(1)).join(" ");
    if (total > 0) {
      parts.push('<path d="' + d + " L" + endX.toFixed(1) + " " + yOf(0).toFixed(1) + " L" + pts[0][0].toFixed(1) + " " + yOf(0).toFixed(1) + ' Z" fill="var(--series-1)" fill-opacity="0.18"></path>');
      parts.push('<path d="' + d + '" fill="none" stroke="var(--series-1)" stroke-width="2.5" stroke-linejoin="round"></path>');
    }
    leisureRuns.forEach(r => {
      parts.push('<line x1="' + r[0].toFixed(1) + '" y1="' + r[1].toFixed(1) + '" x2="' + r[2].toFixed(1) + '" y2="' + r[3].toFixed(1) + '" stroke="var(--leisure)" stroke-width="2.5" stroke-linecap="round"></line>');
    });
    if (isToday && total > 0 && showTarget && total < target) {
      const pace = Math.min(nowMin + (target - total), h1 * 60);
      const fy = yOf(Math.min(target, total + (pace - nowMin)));
      parts.push('<line x1="' + endX.toFixed(1) + '" y1="' + yOf(total).toFixed(1) + '" x2="' + xOf(pace).toFixed(1) + '" y2="' + fy.toFixed(1) + '" stroke="var(--series-1)" stroke-width="1.75" stroke-dasharray="2 5" stroke-linecap="round"></line>');
    }
    if (isToday && total > 0) {
      const nx = endX, ny = yOf(total);
      parts.push('<circle cx="' + nx.toFixed(1) + '" cy="' + ny.toFixed(1) + '" r="5.5" fill="var(--surface-1)" stroke="var(--text-primary)" stroke-width="2.5"></circle>');
      const left = nx > W - 130;
      parts.push('<text class="target-label" x="' + (nx + (left ? -11 : 11)).toFixed(1) + '" y="' + (ny - 11).toFixed(1) + '" text-anchor="' + (left ? "end" : "start") + '" style="fill:var(--text-primary);font-weight:600">now ' + formatMinutesAsClock(nowMin) + " · " + fmtMinutes(total) + '</text>');
    } else if (total > 0) {
      parts.push('<text class="target-label" x="' + (endX - 6).toFixed(1) + '" y="' + (yOf(total) - 8).toFixed(1) + '" text-anchor="end" style="fill:var(--text-primary);font-weight:600">' + fmtMinutes(total) + '</text>');
    }
    if (total === 0) {
      parts.push('<text class="axis-label" x="' + (W / 2) + '" y="' + (padT + plotH / 2) + '" text-anchor="middle">Nothing tracked on this day</text>');
    }
    // Hover areas per session (tab-focusable like the other charts).
    segments.forEach(sg => {
      parts.push('<rect class="hit-col" tabindex="0" x="' + xOf(sg.startMinutes).toFixed(1) + '" y="' + padT + '" width="' + Math.max(4, xOf(sg.endMinutes) - xOf(sg.startMinutes)).toFixed(1) + '" height="' + plotH + '" data-start="' + sg.startMinutes + '" data-end="' + sg.endMinutes + '" data-type="' + sg.workType + '"></rect>');
    });
    svg.innerHTML = parts.join("");
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Time accumulated over the day, " + fmtMinutes(total) + " in total.");
    svg.querySelectorAll(".hit-col").forEach(r => {
      const tip = (x, y) => showTooltip(x, y, WORK_TYPE_LABELS[r.dataset.type] || "Session",
        formatMinutesAsClock(+r.dataset.start) + "–" + formatMinutesAsClock(+r.dataset.end) + " (" + fmtMinutes(r.dataset.end - r.dataset.start) + ")");
      r.addEventListener("pointermove", evt => tip(evt.clientX, evt.clientY));
      r.addEventListener("pointerleave", hideTooltip);
      r.addEventListener("focus", () => { const b = r.getBoundingClientRect(); tip(b.left + b.width / 2, b.top); });
      r.addEventListener("blur", hideTooltip);
    });

    renderWorkTypeLegend(new Set(segments.map(sg => sg.workType)), false);
    renderTimelineTable([{ date: day0, segments }]);
  }

  /* ---------- Weekly / monthly bar chart ---------- */

  async function renderWeeklyChart() {
    const isDay = state.periodUnit === "day";
    document.getElementById("displayModeGroup").style.display = isDay ? "none" : "";
    document.getElementById("dayCurveSvg").style.display = isDay ? "" : "none";
    if (isDay) {
      document.getElementById("weeklySvg").style.display = "none";
      document.getElementById("timelineSvg").style.display = "none";
      document.getElementById("coreHoursOnlyLabel").style.display = "none";
      document.getElementById("comparePeriodLabel").style.display = "none";
      return renderDayChart();
    }
    document.getElementById("weeklyCaption").textContent = "Hours worked per day";
    const isMonth = state.periodMode === "month";
    document.getElementById("periodTitle").textContent = isMonth ? "Monthly overview" : "Weekly overview";

    // Timeline mode is week-only; disable it (falling back to totals) once in month mode.
    document.getElementById("displayModeGroup").classList.toggle("segmented-disabled", isMonth);
    document.querySelectorAll('#displayModeGroup .segmented-btn').forEach(btn => { btn.disabled = isMonth; });
    if (isMonth && state.displayMode === "timeline") {
      state.displayMode = "totals";
      document.querySelectorAll('#displayModeGroup .segmented-btn').forEach(b =>
        b.setAttribute("aria-pressed", b.getAttribute("data-display") === "totals" ? "true" : "false"));
    }

    const totalsSvg = document.getElementById("weeklySvg");
    const timelineSvg = document.getElementById("timelineSvg");
    const showTimeline = !isMonth && state.displayMode === "timeline";
    totalsSvg.style.display = showTimeline ? "none" : "";
    timelineSvg.style.display = showTimeline ? "" : "none";
    document.getElementById("coreHoursOnlyLabel").style.display = showTimeline ? "" : "none";
    // Comparison is a totals-chart feature only — a "previous period" ghost
    // timeline would double the segment density and isn't legible.
    document.getElementById("comparePeriodLabel").style.display = showTimeline ? "none" : "";

    let days, rangeLabel, compareAnchor;
    if (isMonth) {
      const anchor = new Date(today.getFullYear(), today.getMonth() + state.monthOffset, 1);
      const monthData = await fetchMonth(anchor);
      days = monthData.days.map(toOverviewDay);
      rangeLabel = anchor.toLocaleDateString("en-US", { month: "long", year: "numeric" });
      compareAnchor = new Date(anchor.getFullYear(), anchor.getMonth() - 1, 1);
    } else {
      const baseMonday = mondayOf(today);
      const monday = new Date(baseMonday);
      monday.setDate(monday.getDate() + state.weekOffset * 7);
      const weekData = await fetchWeek(monday);
      days = weekData.days.map(toOverviewDay);
      const sunday = new Date(monday); sunday.setDate(sunday.getDate() + 6);
      rangeLabel = formatShortDate(monday) + " – " + formatShortDate(sunday);
      compareAnchor = new Date(monday);
      compareAnchor.setDate(compareAnchor.getDate() - 7);
    }

    const periodTotalHours = days.reduce((sum, d) => sum + d.hours, 0);
    const activeDayCount = days.filter(d => d.hours > 0).length;
    const periodAvgHours = activeDayCount > 0 ? periodTotalHours / activeDayCount : 0;
    const periodTypeHours = {};
    WORK_TYPE_ORDER.forEach(t => { periodTypeHours[t + "Hours"] = days.reduce((sum, d) => sum + d[t + "Hours"], 0); });
    const periodTypes = WORK_TYPE_ORDER.filter(t => periodTypeHours[t + "Hours"] > 0);
    document.getElementById("weeklySummaryLine").textContent =
      "Total " + fmtHours(periodTotalHours) + " · Avg " + fmtHours(periodAvgHours) + "/day" +
      (periodTypes.length > 1 ? " · " + workTypeBreakdownLabel(periodTypeHours) : "");

    const compareLegend = document.getElementById("compareLegend");
    if (showTimeline) {
      compareLegend.style.display = "none";
      await renderTimelineChart();
      return;
    }

    // Previous-period comparison: same query as `days`, one period earlier,
    // aligned by array index (day-of-week for a week, day-of-month for a
    // month) — see the `compareDays[i]` guard below for what happens when a
    // shorter previous month runs out of days to align against.
    const compareOn = state.compareEnabled;
    let compareDays = null;
    if (compareOn) {
      const compareData = isMonth ? await fetchMonth(compareAnchor) : await fetchWeek(compareAnchor);
      compareDays = compareData.days.map(toOverviewDay);
    }
    // The current bars are colored by work type (keyed by the work-type
    // legend); the ghost bars show the previous period's total only.
    renderWorkTypeLegend(new Set(periodTypes), state.aiOverlay && days.some(d => d.aiHours > 0));
    if (compareOn) {
      compareLegend.style.display = "";
      compareLegend.innerHTML =
        '<span class="legend-item"><span class="swatch" style="background:none;border:1.5px dashed var(--baseline);"></span>Previous ' + (isMonth ? "month" : "week") + ' (total)</span>';
    } else {
      compareLegend.style.display = "none";
    }

    const W = 1040, H = 260;
    const padL = 36, padR = 12, padT = 24, padB = 30;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const compareMaxHours = compareDays ? Math.max.apply(null, compareDays.map(d => d.hours)) : 0;
    const maxHours = Math.max(9, Math.ceil(Math.max(Math.max.apply(null, days.map(d => d.hours)), compareMaxHours)));
    const targetHours = 8;

    const slotW = plotW / days.length;
    // Bars get thinner as more days share the same width (up to 24px for a week,
    // narrower for a 28-31 day month) — always leaving visible air between bars.
    // Narrower still when a ghost bar for the previous period shares the slot.
    // The AI lane (if any) sits right of the current bar, on the chart surface.
    const aiLane = state.aiOverlay && days.some(d => d.aiHours > 0);
    const aiW = isMonth ? 4 : 8;
    const aiSpace = aiLane ? aiW + 2 : 0;
    const barW = Math.min(24, slotW * (compareOn ? 0.5 : 0.65),
      aiLane ? (slotW - aiSpace - (compareOn ? 8 : 4)) / (compareOn ? 2 : 1) : Infinity);

    function yFor(h) { return padT + plotH - (h / maxHours) * plotH; }

    const svg = document.getElementById("weeklySvg");
    const parts = [mixedPatternDef("mixed-pattern-weekly")];

    const steps = [0, maxHours / 2, maxHours];
    steps.forEach(v => {
      const y = yFor(v);
      parts.push('<line class="gridline" x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '"></line>');
      parts.push('<text class="axis-label" x="' + (padL - 8) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">' + Math.round(v) + 'h</text>');
    });

    // A daily *work* target: meaningless against leisure-only bars or a
    // single project's share of the day, so it's
    // hidden under the leisure filter.
    if (targetHours <= maxHours && state.workType !== "leisure" && !state.project) {
      const ty = yFor(targetHours);
      parts.push('<line class="target-line" x1="' + padL + '" y1="' + ty.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + ty.toFixed(1) + '"></line>');
      parts.push('<text class="target-label" x="' + (W - padR) + '" y="' + (ty - 5).toFixed(1) + '" text-anchor="end">8h work target</text>');
    }

    const baseY = yFor(0);
    parts.push('<line class="baseline" x1="' + padL + '" y1="' + baseY.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + baseY.toFixed(1) + '"></line>');

    // Values are shown on hover only (see the tooltip wiring below) — inline labels
    // above every bar would collide once a month's 28-31 bars share this width.
    const labelEvery = isMonth ? Math.max(1, Math.round(days.length / 10)) : 1;

    // With comparison on, the current-period bar shifts right and the
    // previous-period ghost bar sits just left of it in the same slot.
    const compareOffset = compareOn ? barW / 2 + 2 : 0;

    days.forEach((d, i) => {
      const cx = padL + slotW * i + slotW / 2;
      const x = cx - barW / 2 + compareOffset - aiSpace / 2;
      const h = (d.hours / maxHours) * plotH;
      const y = baseY - h;
      const r = Math.min(4, h);
      const todayFlag = startOfDay(d.date).getTime() === today.getTime();
      const cmp = compareOn && compareDays ? compareDays[i] : null;

      if (cmp && cmp.hours > 0) {
        const ch = (cmp.hours / maxHours) * plotH;
        const cy = baseY - ch;
        const gx = cx - barW / 2 - compareOffset - aiSpace / 2;
        parts.push('<rect class="bar-compare" x="' + gx.toFixed(1) + '" y="' + cy.toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(ch, 1).toFixed(1) + '" rx="3"></rect>');
      }

      // Stacked by work type, bottom → top: work, mixed, leisure. Parts are
      // separated by a 2px gap; only the topmost part gets the rounded end.
      if (h > 0.5) {
        const stack = WORK_TYPE_ORDER.filter(t => d[t + "Hours"] > 0);
        let partBottom = baseY;
        stack.forEach((t, pi) => {
          const partH = (d[t + "Hours"] / maxHours) * plotH;
          const partTop = partBottom - partH;
          const drawBottom = partBottom - (pi > 0 ? 2 : 0);
          const drawH = drawBottom - partTop;
          const fill = workTypeFill(t, "mixed-pattern-weekly");
          if (drawH > 0.5) {
            if (pi === stack.length - 1) {
              const pr = Math.min(4, drawH);
              parts.push(
                '<path class="bar-seg" data-idx="' + i + '" style="fill:' + fill + '" d="M' + x.toFixed(1) + ',' + (partTop + pr).toFixed(1) +
                ' a' + pr + ',' + pr + ' 0 0 1 ' + pr + ',-' + pr +
                ' h' + (barW - 2 * pr).toFixed(1) +
                ' a' + pr + ',' + pr + ' 0 0 1 ' + pr + ',' + pr +
                ' v' + (drawH - pr).toFixed(1) +
                ' h-' + barW.toFixed(1) + ' z"></path>'
              );
            } else {
              parts.push('<rect class="bar-seg" data-idx="' + i + '" style="fill:' + fill + '" x="' + x.toFixed(1) + '" y="' + partTop.toFixed(1) +
                '" width="' + barW.toFixed(1) + '" height="' + drawH.toFixed(1) + '"></rect>');
            }
          }
          partBottom = partTop;
        });
      }

      // AI overlay: its own lane beside the bar, from the baseline, always a subset
      // of the day's tracked time (the server clips it to sessions). Not drawn on
      // the bar: no color contrasts with both work-type fills in both themes.
      if (aiLane && d.aiHours > 0) {
        const ah = Math.min(h, (d.aiHours / maxHours) * plotH);
        parts.push('<rect class="ai-bar" x="' + (x + barW + 2).toFixed(1) + '" y="' + (baseY - ah).toFixed(1) +
          '" width="' + aiW.toFixed(1) + '" height="' + Math.max(ah, 1).toFixed(1) + '" rx="2"></rect>');
      }

      // In month mode, only label every `labelEvery`-th day (same downsampling
      // as the axis labels below) — a full month of daily deltas overlap into
      // an unreadable smear otherwise. The exact value is always available on
      // hover regardless.
      if (cmp && (d.hours > 0 || cmp.hours > 0) && (i % labelEvery === 0 || i === days.length - 1)) {
        const diff = d.hours - cmp.hours;
        const cmpTopY = cmp.hours > 0 ? baseY - (cmp.hours / maxHours) * plotH : baseY;
        const topY = Math.min(y, cmpTopY) - 8;
        const sign = diff >= 0 ? "+" : "−";
        parts.push('<text class="compare-delta ' + (diff >= 0 ? "good" : "bad") + '" x="' + cx.toFixed(1) + '" y="' + topY.toFixed(1) + '">' + sign + fmtHours(Math.abs(diff)) + '</text>');
      }

      const axisLabel = isMonth ? String(d.date.getDate()) : formatWeekday(d.date);
      if (i % labelEvery === 0 || i === days.length - 1) {
        parts.push('<text class="axis-label" x="' + cx.toFixed(1) + '" y="' + (baseY + 18).toFixed(1) + '" text-anchor="middle"' +
          (todayFlag ? ' font-weight="600" fill="var(--text-primary)"' : '') + '>' + axisLabel + '</text>');
      }

      parts.push('<rect class="hit-col" tabindex="0" data-idx="' + i + '" x="' + (padL + slotW * i).toFixed(1) + '" y="' + padT + '" width="' + slotW.toFixed(1) + '" height="' + plotH + '"></rect>');
    });

    svg.innerHTML = parts.join("");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label",
      (isMonth ? "Monthly" : "Weekly") + " hours bar chart, " + rangeLabel + ", totaling " + fmtHours(periodTotalHours) + ".");

    function showBarTooltip(idx, clientY) {
      const d = days[idx];
      const svgRect = svg.getBoundingClientRect();
      const scaleX = svgRect.width / W;
      const cx = padL + slotW * idx + slotW / 2;
      const label = isMonth
        ? d.date.toLocaleDateString("en-US", { month: "short", day: "numeric" })
        : formatWeekday(d.date) + ", " + formatShortDate(d.date);
      const cmp = compareOn && compareDays ? compareDays[idx] : null;
      const value = (d.hours > 0 ? fmtHours(d.hours) + " · " + workTypeBreakdownLabel(d) : "No activity") +
        (state.aiOverlay && d.aiHours > 0 ? " · AI " + fmtHours(d.aiHours) : "") +
        (cmp ? " (previous: " + (cmp.hours > 0 ? fmtHours(cmp.hours) : "no activity") + ")" : "");
      showTooltip(svgRect.left + cx * scaleX, clientY, label, value);
      svg.querySelectorAll(".bar-seg").forEach(b => b.classList.toggle("active", b.getAttribute("data-idx") === String(idx)));
      svg.classList.add("bars-dimmed");
    }
    function hideBarTooltip() {
      hideTooltip();
      svg.classList.remove("bars-dimmed");
      svg.querySelectorAll(".bar-seg").forEach(b => b.classList.remove("active"));
    }

    // pointermove/pointerleave cover hover; focus/blur (via the hit-col rects'
    // tabindex="0") give keyboard users the same per-bar tooltip on Tab.
    svg.querySelectorAll(".hit-col").forEach(rect => {
      const idx = +rect.getAttribute("data-idx");
      rect.addEventListener("pointermove", evt => showBarTooltip(idx, evt.clientY));
      rect.addEventListener("pointerleave", hideBarTooltip);
      rect.addEventListener("focus", () => showBarTooltip(idx, rect.getBoundingClientRect().top));
      rect.addEventListener("blur", hideBarTooltip);
    });

    renderWeeklyTable(days);
  }

  function renderWeeklyTable(days) {
    const isMonth = state.periodMode === "month";
    const cell = h => '<td class="num">' + (h > 0 ? fmtHours(h) : "—") + "</td>";
    const rows = days.map(d =>
      "<tr><td>" + (isMonth ? d.date.toLocaleDateString("en-US", { month: "short", day: "numeric", weekday: "short" }) : formatWeekday(d.date) + ", " + formatShortDate(d.date)) +
      "</td>" + WORK_TYPE_ORDER.map(t => cell(d[t + "Hours"])).join("") + cell(d.hours) + "</tr>"
    ).join("");
    const typeHeaders = WORK_TYPE_ORDER.map(t => '<th class="num">' + WORK_TYPE_LABELS[t] + "</th>").join("");
    document.getElementById("weeklyTableWrap").innerHTML =
      '<table class="data-table"><thead><tr><th>Day</th>' + typeHeaders + '<th class="num">Total</th></tr></thead><tbody>' + rows + "</tbody></table>";
  }

  /* ---------- Weekly target & flex-time balance ---------- */

  function buildMiniStatTile(grid, label, value, deltaText, deltaGood) {
    const tile = document.createElement("div");
    tile.className = "stat-tile";
    const l = document.createElement("div");
    l.className = "label";
    l.textContent = label;
    tile.appendChild(l);
    const row = document.createElement("div");
    row.className = "value-row";
    const v = document.createElement("span");
    v.className = "value";
    v.textContent = value;
    row.appendChild(v);
    if (deltaText) {
      const d = document.createElement("span");
      d.className = "delta " + (deltaGood ? "up good" : "down bad");
      d.textContent = deltaText;
      row.appendChild(d);
    }
    tile.appendChild(row);
    grid.appendChild(tile);
  }

  function fmtSignedHours(h) {
    return (h >= 0 ? "+" : "−") + fmtHours(Math.abs(h));
  }

  async function renderTargetBalance() {
    const currentMonday = mondayOf(today);
    // Optional lower bound (Settings → "Flex-balance start date"): days before
    // it count neither hours nor target, so setting it to today resets the
    // balance to zero. It only narrows the rolling window, never extends it.
    const balanceStart = state.balanceStartDate;
    const countsTowardBalance = d => !balanceStart || d >= balanceStart;

    // mondays[0..n-2] are complete past weeks, oldest first — at most
    // balanceWindowWeeks of them, minus any that end before balanceStart; the
    // last entry is the current (partial) week — same order as the
    // `weekTotals`/`deltas` arrays built from it below.
    const mondays = [];
    for (let w = state.balanceWindowWeeks; w >= 1; w--) {
      const m = new Date(currentMonday);
      m.setDate(m.getDate() - 7 * w);
      const weekSunday = new Date(m);
      weekSunday.setDate(weekSunday.getDate() + 6);
      if (countsTowardBalance(weekSunday)) mondays.push(m);
    }
    mondays.push(currentMonday);
    const pastWeekCount = mondays.length - 1;

    const weeks = await fetchWeeksForBalance(mondays[0], mondays.length);
    const weekTotals = weeks.map(w => w.days
      .filter(d => countsTowardBalance(parseIsoDate(d.date)))
      .reduce((sum, d) => sum + d.hours, 0));
    const currentWeekHours = weekTotals[weekTotals.length - 1];
    const pastWeekTotals = weekTotals.slice(0, -1);

    const target = state.weeklyTargetHours;
    const dailyTarget = target / 5;
    // Target for the counted weekdays (Mon–Fri) of the week starting at
    // `monday`, up to and including `lastDay`.
    function targetFor(monday, lastDay) {
      let weekdays = 0;
      for (let offset = 0; offset < 7; offset++) {
        const d = new Date(monday);
        d.setDate(d.getDate() + offset);
        if (d > lastDay) break;
        if (d.getDay() >= 1 && d.getDay() <= 5 && countsTowardBalance(d)) weekdays++;
      }
      return dailyTarget * weekdays;
    }
    const pastWeekTargets = mondays.slice(0, -1).map(m => {
      const weekSunday = new Date(m);
      weekSunday.setDate(weekSunday.getDate() + 6);
      return targetFor(m, weekSunday);
    });
    const targetByNow = targetFor(currentMonday, today);
    const weekBalance = currentWeekHours - targetByNow;
    const carriedBalance = pastWeekTotals.reduce((sum, h, i) => sum + (h - pastWeekTargets[i]), 0);

    const sunday = new Date(currentMonday);
    sunday.setDate(sunday.getDate() + 6);
    document.getElementById("targetCaption").textContent =
      formatShortDate(currentMonday) + " – " + formatShortDate(sunday) + " · target " + fmtHours(target) + "/week";
    document.getElementById("balanceCaption").textContent =
      (pastWeekCount === 0 ? "This week so far" : "Last " + pastWeekCount + " complete week" + (pastWeekCount === 1 ? "" : "s") + ", plus this week so far") +
      (balanceStart ? ", counting from " + formatShortDate(balanceStart) : "") +
      " — the line is the running total";

    const grid = document.getElementById("targetStatGrid");
    grid.innerHTML = "";
    buildMiniStatTile(grid, "Worked", fmtHours(currentWeekHours));
    buildMiniStatTile(grid, "Target by now", fmtHours(targetByNow));
    buildMiniStatTile(grid, "Balance", fmtSignedHours(weekBalance), weekBalance >= 0 ? "on track" : "behind", weekBalance >= 0);
    buildMiniStatTile(grid, "Carried from " + pastWeekCount + " weeks", fmtSignedHours(carriedBalance), null, carriedBalance >= 0);

    // ---- progress bar (this week vs. target-by-now) ----
    const progressSvg = document.getElementById("targetProgressSvg");
    const PW = 1040, PY = 8, PH = 28;
    const currentWeekSunday = new Date(currentMonday);
    currentWeekSunday.setDate(currentWeekSunday.getDate() + 6);
    const currentWeekTarget = targetFor(currentMonday, currentWeekSunday);
    const domain = Math.max(currentWeekTarget, currentWeekHours, 1) * 1.05;
    const fillWidth = Math.min(PW, (currentWeekHours / domain) * PW);
    const markerX = Math.min(PW, (targetByNow / domain) * PW);
    progressSvg.innerHTML =
      '<rect class="target-progress-track" x="0" y="' + PY + '" width="' + PW + '" height="' + PH + '" rx="6"></rect>' +
      '<rect class="target-progress-fill" x="0" y="' + PY + '" width="' + fillWidth.toFixed(1) + '" height="' + PH + '" rx="6"></rect>' +
      '<line class="target-progress-marker" x1="' + markerX.toFixed(1) + '" y1="0" x2="' + markerX.toFixed(1) + '" y2="' + (PY + PH + 6) + '"></line>' +
      '<text class="target-progress-marker-label" x="' + markerX.toFixed(1) + '" y="' + (PY + PH + 18) + '" text-anchor="' + (markerX > PW - 150 ? "end" : "middle") + '">target by now ' + fmtHours(targetByNow) + '</text>';
    progressSvg.setAttribute("viewBox", "0 0 " + PW + " 56");
    progressSvg.setAttribute("role", "img");
    progressSvg.setAttribute("aria-label", "This week's progress: " + fmtHours(currentWeekHours) + " of a " + fmtHours(currentWeekTarget) + " target.");
    const progressHtml = document.getElementById("targetProgressHtml");
    if (progressHtml) {
      const pct = v => Math.max(0, Math.min(100, v / domain * 100)).toFixed(1);
      progressHtml.innerHTML =
        '<div class="wb-track" role="img" aria-label="' + fmtHours(currentWeekHours) + ' of ' + fmtHours(currentWeekTarget) + ', target by now ' + fmtHours(targetByNow) + '">' +
        '<div class="wb-fill" style="width:' + pct(currentWeekHours) + '%"></div>' +
        '<div class="wb-mark" style="left:' + pct(targetByNow) + '%"></div></div>' +
        '<div class="wb-legend"><span>' + fmtHours(currentWeekHours) + ' of ' + fmtHours(currentWeekTarget) + '</span><span>Target by now ' + fmtHours(targetByNow) + '</span></div>';
    }

    // ---- balance bar + running-total line chart ----
    const deltas = pastWeekTotals.map((h, i) => h - pastWeekTargets[i]).concat([weekBalance]);
    let runningSoFar = 0;
    const runningTotals = deltas.map(d => { runningSoFar += d; return runningSoFar; });

    const bsvg = document.getElementById("balanceSvg");
    const BW = 1040, BX0 = 54, BX1 = 1020, BY0 = 16, BY1 = 170;
    const maxAbs = Math.max(60, Math.max.apply(null, deltas.concat(runningTotals).map(v => Math.abs(v))) * 1.2);
    function byOf(v) { return (BY0 + BY1) / 2 - (v / maxAbs) * ((BY1 - BY0) / 2); }

    const bparts = [];
    [-maxAbs, -maxAbs / 2, 0, maxAbs / 2, maxAbs].forEach(v => {
      const y = byOf(v);
      bparts.push('<line class="' + (v === 0 ? "baseline" : "gridline") + '" x1="' + BX0 + '" y1="' + y.toFixed(1) + '" x2="' + BX1 + '" y2="' + y.toFixed(1) + '"></line>');
      bparts.push('<text class="axis-label" x="' + (BX0 - 8) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">' + (v === 0 ? "0" : fmtSignedHours(v)) + '</text>');
    });

    const band = (BX1 - BX0) / deltas.length;
    const barW = Math.min(46, band * 0.5);
    deltas.forEach((d, i) => {
      const cx = BX0 + band * (i + 0.5);
      const y0 = byOf(0), y1 = byOf(d);
      const isCurrent = i === deltas.length - 1;
      bparts.push('<rect class="balance-bar ' + (d >= 0 ? "good" : "bad") + (isCurrent ? " current" : "") + '" data-idx="' + i + '" x="' + (cx - barW / 2).toFixed(1) + '" y="' + Math.min(y0, y1).toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(Math.abs(y1 - y0), 2).toFixed(1) + '" rx="3"></rect>');
      bparts.push('<text class="axis-label" x="' + cx.toFixed(1) + '" y="' + (BY1 + 18) + '" text-anchor="middle">' + (isCurrent ? "this week" : formatShortDate(mondays[i])) + '</text>');
    });

    const pts = deltas.map((d, i) => [BX0 + band * (i + 0.5), byOf(runningTotals[i])]);
    bparts.push('<path class="balance-total-line" d="' + pts.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ") + '"></path>');
    pts.forEach((p, i) => {
      bparts.push('<circle class="balance-total-dot" data-idx="' + i + '" cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="4"></circle>');
    });

    bsvg.innerHTML = bparts.join("");
    bsvg.setAttribute("viewBox", "0 0 " + BW + " 220");
    bsvg.setAttribute("role", "img");
    bsvg.setAttribute("aria-label", "Flex-time balance over the last " + pastWeekCount + " weeks plus this week, running total " + fmtSignedHours(runningTotals[runningTotals.length - 1]) + ".");

    bsvg.querySelectorAll("[data-idx]").forEach(node => {
      const idx = +node.getAttribute("data-idx");
      const isCurrent = idx === deltas.length - 1;
      const label = isCurrent ? "This week" : "Week of " + formatShortDate(mondays[idx]);
      const value = fmtSignedHours(deltas[idx]) + " · running total " + fmtSignedHours(runningTotals[idx]);
      node.addEventListener("pointermove", evt => showTooltip(evt.clientX, evt.clientY, label, value));
      node.addEventListener("pointerleave", hideTooltip);
    });
  }

  /* ---------- Daily rhythm (first-to-last-activity span) chart ---------- */

  function median(values) {
    if (!values.length) return null;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  }

  async function renderRhythm() {
    const currentMonday = mondayOf(today);
    const prevMonday = new Date(currentMonday);
    prevMonday.setDate(prevMonday.getDate() - 7);

    const [prevWeek, curWeek] = await Promise.all([
      fetchWeekTimelineForRhythm(prevMonday),
      fetchWeekTimelineForRhythm(currentMonday),
    ]);

    // Trailing 7 calendar days that actually have recorded activity — spans
    // two fetched weeks so a Monday/Tuesday "today" still has a full week of
    // history to show, without needing a dedicated backend endpoint (see D6
    // in docs/IMPLEMENTATION_NOTES.md).
    const candidates = prevWeek.days.concat(curWeek.days)
      .map(d => ({ date: parseIsoDate(d.date), segments: d.segments }))
      .filter(d => d.date <= today && d.segments.length > 0);
    const rows = candidates.slice(-7).map(d => ({
      date: d.date,
      first: Math.min.apply(null, d.segments.map(s => s.startMinutes)),
      last: Math.max.apply(null, d.segments.map(s => s.endMinutes)),
      worked: d.segments.reduce((sum, s) => sum + (s.endMinutes - s.startMinutes), 0),
    }));

    const scopeLabel = state.rhythmWorkType === "work" ? "work" : state.rhythmWorkType === "leisure" ? "leisure" : "work or leisure";
    document.getElementById("rhythmCaption").textContent = rows.length
      ? "First to last activity (" + scopeLabel + ") · last " + rows.length + " day" + (rows.length === 1 ? "" : "s") + " with recorded activity"
      : "No " + scopeLabel + " activity recorded yet";

    const svg = document.getElementById("rhythmSvg");
    if (!rows.length) {
      svg.innerHTML = "";
      return;
    }

    const medStart = median(rows.map(r => r.first));
    const medEnd = median(rows.map(r => r.last));

    const W = 1040, H = 220, X0 = 54, X1 = 1020, Y0 = 16, Y1 = 176;
    const LO = 6 * 60, HI = 22 * 60;
    function yOf(min) { return Y0 + ((Math.min(Math.max(min, LO), HI) - LO) / (HI - LO)) * (Y1 - Y0); }

    const parts = [];
    [6, 10, 14, 18, 22].forEach(h => {
      const y = yOf(h * 60);
      parts.push('<line class="gridline" x1="' + X0 + '" y1="' + y.toFixed(1) + '" x2="' + X1 + '" y2="' + y.toFixed(1) + '"></line>');
      parts.push('<text class="axis-label" x="' + (X0 - 8) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">' + formatMinutesAsClock(h * 60) + '</text>');
    });

    const band = (X1 - X0) / rows.length;
    rows.forEach((r, i) => {
      const cx = X0 + band * (i + 0.5);
      const yS = yOf(r.first), yE = yOf(r.last);
      const isToday = startOfDay(r.date).getTime() === today.getTime();
      parts.push('<rect class="rhythm-span' + (isToday ? " is-today" : "") + '" x="' + (cx - 6).toFixed(1) + '" y="' + yS.toFixed(1) + '" width="12" height="' + Math.max(yE - yS, 3).toFixed(1) + '" rx="6"></rect>');
      parts.push('<circle class="rhythm-dot' + (isToday ? " is-today" : "") + '" cx="' + cx.toFixed(1) + '" cy="' + yS.toFixed(1) + '" r="4"></circle>');
      parts.push('<circle class="rhythm-dot' + (isToday ? " is-today" : "") + '" cx="' + cx.toFixed(1) + '" cy="' + yE.toFixed(1) + '" r="4"></circle>');
      parts.push('<text class="axis-label" x="' + cx.toFixed(1) + '" y="' + (Y1 + 18) + '" text-anchor="middle">' + formatWeekday(r.date) + ' ' + formatShortDate(r.date) + '</text>');
      parts.push('<rect class="hit-col" tabindex="0" data-idx="' + i + '" x="' + (X0 + band * i).toFixed(1) + '" y="' + Y0 + '" width="' + band.toFixed(1) + '" height="' + (Y1 - Y0) + '"></rect>');
    });

    if (medStart != null) {
      const y = yOf(medStart);
      parts.push('<line class="rhythm-median-line" x1="' + X0 + '" y1="' + y.toFixed(1) + '" x2="' + X1 + '" y2="' + y.toFixed(1) + '"></line>');
      parts.push('<text class="axis-label" x="' + X1 + '" y="' + (y - 6).toFixed(1) + '" text-anchor="end">median start ' + formatMinutesAsClock(medStart) + '</text>');
    }
    if (medEnd != null) {
      const y = yOf(medEnd);
      parts.push('<line class="rhythm-median-line" x1="' + X0 + '" y1="' + y.toFixed(1) + '" x2="' + X1 + '" y2="' + y.toFixed(1) + '"></line>');
      parts.push('<text class="axis-label" x="' + X1 + '" y="' + (y - 6).toFixed(1) + '" text-anchor="end">median end ' + formatMinutesAsClock(medEnd) + '</text>');
    }

    svg.innerHTML = parts.join("");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Daily rhythm chart: first to last activity for the last " + rows.length + " days with recorded activity.");

    svg.querySelectorAll(".hit-col").forEach(rect => {
      const idx = +rect.getAttribute("data-idx");
      const r = rows[idx];
      function show(clientY) {
        const svgRect = svg.getBoundingClientRect();
        const scaleX = svgRect.width / W;
        const cx = X0 + band * idx + band / 2;
        const label = state.rhythmWorkType === "work" ? "worked" : state.rhythmWorkType === "leisure" ? "leisure" : "tracked";
        showTooltip(svgRect.left + cx * scaleX, clientY,
          formatWeekday(r.date) + ", " + formatShortDate(r.date),
          formatMinutesAsClock(r.first) + " – " + formatMinutesAsClock(r.last) + " · " + fmtHours(r.worked / 60) + " " + label);
      }
      rect.addEventListener("pointermove", evt => show(evt.clientY));
      rect.addEventListener("pointerleave", hideTooltip);
      rect.addEventListener("focus", () => show(rect.getBoundingClientRect().top));
      rect.addEventListener("blur", hideTooltip);
    });
  }

  /* ---------- Weekly timeline (24h-per-day) chart ---------- */

  function formatMinutesAsClock(totalMinutes) {
    const m = Math.round(totalMinutes);
    const hrs = Math.floor(m / 60);
    const mins = m % 60;
    return String(hrs).padStart(2, "0") + ":" + String(mins).padStart(2, "0");
  }

  async function renderTimelineChart() {
    const baseMonday = mondayOf(today);
    const monday = new Date(baseMonday);
    monday.setDate(monday.getDate() + state.weekOffset * 7);

    const timelineData = await fetchWeekTimeline(monday);
    const days = timelineData.days.map(d => ({
      date: parseIsoDate(d.date),
      segments: d.segments,
      aiSegments: d.aiSegments || [],
    }));

    const W = 1040, H = 320;
    const padL = 36, padR = 12, padT = 12, padB = 26;
    const plotW = W - padL - padR, plotH = H - padT - padB;

    const slotW = plotW / 7;
    const trackW = Math.min(48, slotW * 0.55);
    const aiLane = state.aiOverlay && days.some(d => d.aiSegments.length > 0);
    const aiW = 10, aiGap = 3;

    // "Core hours only" crops the y-axis to [coreHoursStart - 1h, coreHoursEnd + 1h]
    // instead of the full day, clamped to the day's own [0, 24h] bounds. Activity
    // outside that window is simply not drawn (clipped below), not auto-expanded —
    // this is a zoom into the usual work window, not a data filter.
    const rangeStart = state.timelineCoreHoursOnly ? Math.max(0, state.coreHoursStartMinutes - 60) : 0;
    const rangeEnd = state.timelineCoreHoursOnly ? Math.min(1440, state.coreHoursEndMinutes + 60) : 1440;
    const rangeSpan = Math.max(1, rangeEnd - rangeStart);

    function yForMinute(minute) { return padT + ((minute - rangeStart) / rangeSpan) * plotH; }

    const svg = document.getElementById("timelineSvg");
    const parts = [mixedPatternDef("mixed-pattern-timeline")];

    // Core-hours band spans the full chart width, behind the day tracks, so the
    // configured core hours (e.g. 09:00–18:00) read as a highlighted reference zone.
    const coreY = yForMinute(state.coreHoursStartMinutes);
    const coreH = yForMinute(state.coreHoursEndMinutes) - coreY;
    if (coreH > 0) {
      parts.push('<rect class="timeline-core-hours" x="' + padL + '" y="' + coreY.toFixed(1) + '" width="' + plotW.toFixed(1) + '" height="' + coreH.toFixed(1) + '"></rect>');
      parts.push('<text class="timeline-core-hours-label" x="' + (W - padR) + '" y="' + (coreY + 11).toFixed(1) + '" text-anchor="end">Core hours</text>');
    }

    // Hour reference lines, recessive like the bar charts' gridlines. Step adapts
    // to how much of the day is visible, so a cropped (core-hours-only) range
    // still gets a handful of gridlines instead of just one or two.
    const hourStep = rangeSpan <= 6 * 60 ? 1 : rangeSpan <= 14 * 60 ? 2 : 4;
    for (let hour = 0; hour <= 24; hour += hourStep) {
      const minute = hour * 60;
      if (minute < rangeStart || minute > rangeEnd) continue;
      const y = yForMinute(minute);
      parts.push('<line class="timeline-hour-line" x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '"></line>');
      parts.push('<text class="axis-label" x="' + (padL - 8) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">' + String(hour).padStart(2, "0") + '</text>');
    }

    days.forEach((d, i) => {
      const cx = padL + slotW * i + slotW / 2;
      const x = cx - trackW / 2 - (aiLane ? (aiW + aiGap) / 2 : 0);
      const todayFlag = startOfDay(d.date).getTime() === today.getTime();

      // The visible-range track (idle time), with work segments layered on top.
      const trackR = Math.min(6, trackW / 2);
      parts.push('<rect class="timeline-track" x="' + x.toFixed(1) + '" y="' + padT + '" width="' + trackW.toFixed(1) + '" height="' + plotH.toFixed(1) + '" rx="' + trackR + '"></rect>');

      d.segments.forEach((seg, segIdx) => {
        // Clip to the visible range rather than the segment's own true extent —
        // segments (partially) outside a cropped "core hours only" window are
        // shortened or skipped, but the tooltip below still reports true times.
        const visStart = Math.max(seg.startMinutes, rangeStart);
        const visEnd = Math.min(seg.endMinutes, rangeEnd);
        if (visEnd <= visStart) return;
        const segY = yForMinute(visStart);
        const segH = yForMinute(visEnd) - segY;
        if (segH <= 0) return;
        // Per-segment fill by work type (work / leisure / mixed stripes);
        // .timeline-segment's CSS fill is only the fallback.
        const fill = workTypeFill(seg.workType, "mixed-pattern-timeline");
        parts.push(
          '<rect class="timeline-segment" tabindex="0" data-day-idx="' + i + '" data-seg-idx="' + segIdx + '" x="' + x.toFixed(1) +
          '" y="' + segY.toFixed(1) + '" width="' + trackW.toFixed(1) + '" height="' + segH.toFixed(1) + '" style="fill:' + fill + '"></rect>'
        );
      });

      // AI lane: right of the day track, so it never sits on a work-type color.
      if (aiLane) {
        d.aiSegments.forEach((seg, aiIdx) => {
          const visStart = Math.max(seg.startMinutes, rangeStart);
          const visEnd = Math.min(seg.endMinutes, rangeEnd);
          if (visEnd <= visStart) return;
          const aiY = yForMinute(visStart);
          const aiH = yForMinute(visEnd) - aiY;
          if (aiH <= 0) return;
          parts.push('<rect class="timeline-ai" tabindex="0" data-day-idx="' + i + '" data-ai-idx="' + aiIdx + '" x="' + (x + trackW + aiGap).toFixed(1) +
            '" y="' + aiY.toFixed(1) + '" width="' + aiW.toFixed(1) + '" height="' + Math.max(aiH, 2).toFixed(1) + '" rx="2"></rect>');
        });
      }

      parts.push('<text class="axis-label" x="' + cx.toFixed(1) + '" y="' + (H - 8).toFixed(1) + '" text-anchor="middle"' +
        (todayFlag ? ' font-weight="600" fill="var(--text-primary)"' : '') + '>' + formatWeekday(d.date) + '</text>');
    });

    svg.innerHTML = parts.join("");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label",
      "Timeline chart of daily work periods, " + formatShortDate(monday) + " – " + formatShortDate(sunday) + ".");

    function showSegmentTooltip(rect, dayIdx, segIdx, clientY) {
      const d = days[dayIdx];
      const seg = d.segments[segIdx];
      const svgRect = svg.getBoundingClientRect();
      const scaleX = svgRect.width / W;
      const cx = padL + slotW * dayIdx + slotW / 2;
      const durationLabel = fmtMinutes(seg.endMinutes - seg.startMinutes);
      const timeLabel = formatMinutesAsClock(seg.startMinutes) + "–" + formatMinutesAsClock(seg.endMinutes);
      // The work type in text is the accessibility-primary channel — the color
      // is a shortcut layered on top of it. Device name(s) are secondary
      // context (e.g. why a period is "Mixed").
      const typeLabel = WORK_TYPE_LABELS[seg.workType] || "";
      const deviceLabel = (seg.deviceIds || []).map(deviceNameById).join(" + ");
      const valueLabel = timeLabel + " (" + durationLabel + ")" + (typeLabel ? " · " + typeLabel : "") +
        (deviceLabel ? " · " + deviceLabel : "");
      showTooltip(svgRect.left + cx * scaleX, clientY,
        formatWeekday(d.date) + ", " + formatShortDate(d.date), valueLabel);
      rect.classList.add("active");
    }
    function hideSegmentTooltip(rect) {
      hideTooltip();
      rect.classList.remove("active");
    }

    // pointermove/pointerleave cover hover; focus/blur (via tabindex="0" on each
    // segment rect) give keyboard users the same per-segment tooltip on Tab.
    svg.querySelectorAll(".timeline-segment").forEach(rect => {
      const dayIdx = +rect.getAttribute("data-day-idx");
      const segIdx = +rect.getAttribute("data-seg-idx");
      rect.addEventListener("pointermove", evt => showSegmentTooltip(rect, dayIdx, segIdx, evt.clientY));
      rect.addEventListener("pointerleave", () => hideSegmentTooltip(rect));
      rect.addEventListener("focus", () => showSegmentTooltip(rect, dayIdx, segIdx, rect.getBoundingClientRect().top));
      rect.addEventListener("blur", () => hideSegmentTooltip(rect));
    });

    function showAiTooltip(rect, dayIdx, aiIdx, clientY) {
      const d = days[dayIdx];
      const seg = d.aiSegments[aiIdx];
      const svgRect = svg.getBoundingClientRect();
      const cx = padL + slotW * dayIdx + slotW / 2;
      showTooltip(svgRect.left + cx * (svgRect.width / W), clientY,
        formatWeekday(d.date) + ", " + formatShortDate(d.date),
        (seg.tools || []).join(" + ") + " · " + formatMinutesAsClock(seg.startMinutes) + "–" + formatMinutesAsClock(seg.endMinutes) +
        " (" + fmtMinutes(seg.endMinutes - seg.startMinutes) + ")");
    }
    svg.querySelectorAll(".timeline-ai").forEach(rect => {
      const dayIdx = +rect.getAttribute("data-day-idx");
      const aiIdx = +rect.getAttribute("data-ai-idx");
      rect.addEventListener("pointermove", evt => showAiTooltip(rect, dayIdx, aiIdx, evt.clientY));
      rect.addEventListener("pointerleave", hideTooltip);
      rect.addEventListener("focus", () => showAiTooltip(rect, dayIdx, aiIdx, rect.getBoundingClientRect().top));
      rect.addEventListener("blur", hideTooltip);
    });

    renderWorkTypeLegend(new Set(days.flatMap(d => d.segments.map(seg => seg.workType))),
      state.aiOverlay && days.some(d => d.aiSegments.length > 0));
    renderTimelineTable(days);
  }

  function renderTimelineTable(days) {
    const showDeviceColumn = state.selectedDeviceId === "";
    const rows = days.map(d => {
      const segmentsLabel = d.segments.length
        ? d.segments.map(s => formatMinutesAsClock(s.startMinutes) + "–" + formatMinutesAsClock(s.endMinutes) +
            (WORK_TYPE_LABELS[s.workType] ? " (" + WORK_TYPE_LABELS[s.workType] + ")" : "")).join(", ")
        : "—";
      const deviceCell = showDeviceColumn
        ? "<td>" + (d.segments.length ? d.segments.map(s => escapeHtml(segmentDeviceLabel(s))).join(", ") : "—") + "</td>"
        : "";
      return "<tr><td>" + formatWeekday(d.date) + ", " + formatShortDate(d.date) + "</td><td>" + segmentsLabel + "</td>" + deviceCell + "</tr>";
    }).join("");
    const deviceHeader = showDeviceColumn ? "<th>Device</th>" : "";
    document.getElementById("weeklyTableWrap").innerHTML =
      '<table class="data-table"><thead><tr><th>Day</th><th>Worked periods</th>' + deviceHeader + '</tr></thead><tbody>' + rows + "</tbody></table>";
  }

  /* ---------- Trend line chart ---------- */

  async function renderTrendChart() {
    const rangeDays = effectiveRangeDays();
    const trendDays = Math.max(rangeDays, 14);
    const summary = await fetchSummary(trendDays, effectiveRangeEnd());
    const series = summary.daily.map(d => ({ date: parseIsoDate(d.date), hours: d.hours }));

    document.getElementById("trendCaption").textContent =
      "Last " + trendDays + " days" + (trendDays > rangeDays ? " (extended for readability)" : "");

    const W = 1040, H = 260;
    const padL = 36, padR = 12, padT = 24, padB = 30;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const maxHours = Math.max(9, Math.ceil(Math.max.apply(null, series.map(d => d.hours))));

    function xFor(i) { return padL + (i / (series.length - 1 || 1)) * plotW; }
    function yFor(h) { return padT + plotH - (h / maxHours) * plotH; }

    const svg = document.getElementById("trendSvg");
    const parts = [];

    const steps = [0, maxHours / 2, maxHours];
    steps.forEach(v => {
      const y = yFor(v);
      parts.push('<line class="gridline" x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '"></line>');
      parts.push('<text class="axis-label" x="' + (padL - 8) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">' + Math.round(v) + 'h</text>');
    });

    const baseY = yFor(0);
    parts.push('<line class="baseline" x1="' + padL + '" y1="' + baseY.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + baseY.toFixed(1) + '"></line>');

    const linePts = series.map((d, i) => [xFor(i), yFor(d.hours)]);
    const lineD = linePts.map((p, i) => (i === 0 ? "M" : "L") + p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ");
    const areaD = series.length
      ? lineD + " L" + linePts[linePts.length - 1][0].toFixed(1) + "," + baseY.toFixed(1) + " L" + linePts[0][0].toFixed(1) + "," + baseY.toFixed(1) + " Z"
      : "";

    if (series.length) {
      parts.push('<path class="trend-area" d="' + areaD + '"></path>');
      parts.push('<path class="trend-line" d="' + lineD + '"></path>');
    }

    const labelEvery = Math.max(1, Math.round(series.length / 6));
    series.forEach((d, i) => {
      if (i % labelEvery === 0 || i === series.length - 1) {
        parts.push('<text class="axis-label" x="' + xFor(i).toFixed(1) + '" y="' + (baseY + 18).toFixed(1) + '" text-anchor="middle">' + formatShortDate(d.date) + '</text>');
      }
    });

    if (series.length) {
      const last = linePts[linePts.length - 1];
      parts.push('<circle class="trend-dot" cx="' + last[0].toFixed(1) + '" cy="' + last[1].toFixed(1) + '" r="4"></circle>');
      parts.push('<text class="bar-label" x="' + last[0].toFixed(1) + '" y="' + (last[1] - 10).toFixed(1) + '" text-anchor="end">' + fmtHours(series[series.length - 1].hours) + '</text>');
    }

    parts.push('<line class="crosshair" id="trendCrosshair" x1="0" y1="' + padT + '" x2="0" y2="' + (padT + plotH) + '"></line>');

    const slotW = plotW / (series.length || 1);
    series.forEach((d, i) => {
      parts.push('<rect class="hit-col" tabindex="0" data-idx="' + i + '" x="' + (padL + slotW * i).toFixed(1) + '" y="' + padT + '" width="' + slotW.toFixed(1) + '" height="' + plotH + '"></rect>');
    });

    svg.innerHTML = parts.join("");
    svg.setAttribute("viewBox", "0 0 " + W + " " + H);
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", "Line chart of daily hours worked over the last " + trendDays + " days.");

    const crosshair = svg.querySelector("#trendCrosshair");

    function showTrendTooltip(idx, clientY) {
      const d = series[idx];
      const x = xFor(idx);
      crosshair.setAttribute("x1", x); crosshair.setAttribute("x2", x);
      crosshair.style.opacity = 1;
      const svgRect = svg.getBoundingClientRect();
      const scaleX = svgRect.width / W;
      showTooltip(svgRect.left + x * scaleX, clientY,
        formatWeekday(d.date) + ", " + formatShortDate(d.date), d.hours > 0 ? fmtHours(d.hours) : "No activity");
    }
    function hideTrendTooltip() {
      crosshair.style.opacity = 0;
      hideTooltip();
    }

    // pointermove/pointerleave cover hover; focus/blur (via tabindex="0" on each
    // hit-col rect) give keyboard users the same per-point tooltip on Tab.
    svg.querySelectorAll(".hit-col").forEach(rect => {
      const idx = +rect.getAttribute("data-idx");
      rect.addEventListener("pointermove", evt => showTrendTooltip(idx, evt.clientY));
      rect.addEventListener("pointerleave", hideTrendTooltip);
      rect.addEventListener("focus", () => showTrendTooltip(idx, rect.getBoundingClientRect().top));
      rect.addEventListener("blur", hideTrendTooltip);
    });

    renderTrendTable(series);
  }

  function renderTrendTable(series) {
    const rows = series.map(d =>
      "<tr><td>" + formatWeekday(d.date) + ", " + formatShortDate(d.date) + '</td><td class="num">' + (d.hours > 0 ? fmtHours(d.hours) : "—") + "</td></tr>"
    ).join("");
    document.getElementById("trendTableWrap").innerHTML =
      '<table class="data-table"><thead><tr><th>Day</th><th class="num">Hours</th></tr></thead><tbody>' + rows + "</tbody></table>";
  }

  /* ---------- Session log table ---------- */

  async function renderSessionTable() {
    const sessions = await fetchSessions(effectiveRangeDays(), effectiveRangeEnd());

    const CAP = 30;
    const shown = sessions.slice(0, CAP);

    document.getElementById("sessionCaption").textContent =
      sessions.length > CAP
        ? "Showing latest " + CAP + " of " + sessions.length + " sessions in range"
        : sessions.length + " session" + (sessions.length === 1 ? "" : "s") + " in range";

    if (shown.length === 0) {
      document.getElementById("sessionTableWrap").innerHTML =
        '<div class="empty-state">No tracked sessions in this range.</div>';
      return;
    }

    const showAi = shown.some(s => typeof s.aiMinutes === "number");
    const rows = shown.map(s => {
      const date = parseIsoDate(s.date);
      const deviceLabel = segmentDeviceLabel(s) || "—";
      return "<tr><td>" + formatWeekday(date) + ", " + formatShortDate(date) + "</td><td>" +
        s.start + " – " + s.end + '</td><td class="num">' + fmtMinutes(s.durationMinutes) +
        (showAi ? '</td><td class="num">' + (s.aiMinutes > 0 ? fmtMinutes(s.aiMinutes) : "—") : "") +
        "</td><td>" + escapeHtml(deviceLabel) + "</td></tr>";
    }).join("");

    document.getElementById("sessionTableWrap").innerHTML =
      '<table class="data-table"><thead><tr><th>Day</th><th>Time</th><th class="num">Duration</th>' +
      (showAi ? '<th class="num">In AI tools</th>' : "") + '<th>Device</th></tr></thead><tbody>' + rows + "</tbody></table>";
  }

  /* ---------- Render all ---------- */

  async function renderAll() {
    syncOverviewFromPeriod();
    renderFilterBar();
    await Promise.all([
      renderStatTiles(),
      renderWeeklyChart(),
      renderTargetBalance(),
      renderRhythm(),
      renderTrendChart(),
      renderSessionTable(),
    ]);
  }

  /* ---------- Filter bar ---------- */

  const unitGroup = document.getElementById("unitGroup");
  const moreBtn = document.getElementById("moreBtn");
  const morePanel = document.getElementById("morePanel");
  const activeChips = document.getElementById("activeChips");

  function rerender() {
    updateUrlFromState();
    renderAll().catch(err => { console.error(err); showToast("Could not load dashboard data", true); });
  }

  // Everything that narrows the numbers beyond period and type, as removable chips.
  function activeExtras() {
    const list = [];
    if (state.project) {
      const name = state.project === "none" ? "No project" : ((projectsCache.find(p => p.id === state.project) || {}).name || "Project");
      list.push({ key: "project", text: "Project: " + name, clear: () => { setProject(""); document.getElementById("projectFilter").value = ""; } });
    }
    if (state.dayType !== "all") list.push({ key: "days", text: state.dayType === "weekday" ? "Weekdays only" : "Weekend only", clear: () => setDayType("all") });
    if (state.aiOnly) list.push({ key: "aiOnly", text: "Only AI time", clear: () => setAiOnly(false) });
    if (state.aiOverlay) list.push({ key: "aiOverlay", text: "AI time shown", clear: () => setAiOverlay(false) });
    return list;
  }

  function renderFilterBar() {
    unitGroup.querySelectorAll(".segmented-btn").forEach(b => b.setAttribute("aria-pressed", String(b.getAttribute("data-unit") === state.periodUnit)));
    const lbl = periodLabel();
    document.getElementById("periodLabel").innerHTML = "<b>" + escapeHtml(lbl.name) + "</b> <span>" + escapeHtml(lbl.dates) + "</span>";
    document.getElementById("stepNext").disabled = state.periodOffset >= 0;
    document.getElementById("stepNow").hidden = state.periodOffset === 0;
    document.getElementById("rangeSectionLabel").textContent = lbl.name + " · " + lbl.dates;
    syncFilterButtonsFromState();
    const extras = activeExtras();
    const count = document.getElementById("moreCount");
    count.hidden = extras.length === 0; count.textContent = String(extras.length);
    moreBtn.setAttribute("aria-label", extras.length ? "Filters, " + extras.length + " active" : "Filters");
    activeChips.hidden = extras.length === 0;
    activeChips.innerHTML = extras.map(e =>
      '<button class="fchip" data-key="' + e.key + '" aria-label="Remove filter ' + escapeHtml(e.text) + '">' + escapeHtml(e.text) +
      ' <svg viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>'
    ).join("") + (extras.length > 1 ? '<button class="fbar-link" data-key="all">Clear all</button>' : "");
    document.getElementById("projectField").hidden = document.getElementById("projectFilter").hidden;
  }

  activeChips.addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    const key = b.getAttribute("data-key");
    activeExtras().forEach(x => { if (key === "all" || x.key === key) x.clear(); });
    rerender();
  });

  unitGroup.querySelectorAll(".segmented-btn").forEach(btn => btn.addEventListener("click", () => {
    const unit = btn.getAttribute("data-unit");
    if (unit === state.periodUnit) return;
    // Keep the moment in view: switching unit jumps to the period that
    // contains the start of the one you were looking at.
    const anchor = periodBounds().start;
    state.periodUnit = unit; safeSetItem("wtk_period_unit", unit);
    if (unit === "day") state.periodOffset = state.periodOffset === 0 ? 0 : Math.round((anchor - today) / 86400000);
    else if (unit === "week") state.periodOffset = Math.round((mondayOf(anchor) - mondayOf(today)) / (7 * 86400000));
    else state.periodOffset = (anchor.getFullYear() - today.getFullYear()) * 12 + anchor.getMonth() - today.getMonth();
    rerender();
  }));
  document.getElementById("stepPrev").addEventListener("click", () => { state.periodOffset -= 1; rerender(); });
  document.getElementById("stepNext").addEventListener("click", () => { if (state.periodOffset < 0) { state.periodOffset += 1; rerender(); } });
  document.getElementById("stepNow").addEventListener("click", () => { state.periodOffset = 0; rerender(); });

  function openMore(open) {
    morePanel.hidden = !open;
    moreBtn.setAttribute("aria-expanded", String(open));
    if (open) (morePanel.querySelector("select:not([hidden]), button") || morePanel).focus();
  }
  moreBtn.addEventListener("click", () => openMore(morePanel.hidden));
  document.getElementById("moreDone").addEventListener("click", () => { openMore(false); moreBtn.focus(); });
  document.getElementById("resetAll").addEventListener("click", () => { activeExtras().forEach(x => x.clear()); rerender(); });
  document.addEventListener("keydown", e => { if (e.key === "Escape" && !morePanel.hidden) { openMore(false); moreBtn.focus(); } });
  document.addEventListener("pointerdown", e => { if (!morePanel.hidden && !e.target.closest(".fpop-wrap")) openMore(false); });
  // Controls inside the panel already re-render through their own handlers; refresh the chips after them.
  morePanel.addEventListener("change", () => setTimeout(renderFilterBar, 0));
  morePanel.addEventListener("click", e => { if (e.target.closest(".segmented-btn")) setTimeout(renderFilterBar, 0); });

  /* ---------- Collapsible boxes ---------- */

  // Every titled box can be folded down to its header. Which ones are folded
  // is remembered per browser (localStorage, same guarded wrapper as the
  // other view state); boxes never touched keep their default (the session
  // log starts folded, everything else open). Folding is purely visual: the
  // charts inside keep rendering, so unfolding is instant.
  const COLLAPSED_STORAGE_KEY = "wtk_collapsed_boxes";
  function loadCollapsed() {
    try {
      const parsed = JSON.parse(safeGetItem(COLLAPSED_STORAGE_KEY) || "{}");
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (err) {
      return {};
    }
  }
  const collapsedState = loadCollapsed();
  const CHEVRON = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"></path></svg>';

  document.querySelectorAll("[data-collapsible]").forEach(box => {
    const key = box.getAttribute("data-collapsible");
    const header = box.querySelector(":scope > .card-header, :scope > .week-card-head");
    const titles = header.querySelector(".titles");
    const heading = header.querySelector("h2");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "collapse-btn";
    btn.innerHTML = CHEVRON;
    header.insertBefore(btn, header.firstChild);

    function apply(collapsed) {
      box.classList.toggle("is-collapsed", collapsed);
      btn.setAttribute("aria-expanded", collapsed ? "false" : "true");
      btn.setAttribute("aria-label", (collapsed ? "Expand " : "Collapse ") + heading.textContent.trim());
    }
    function toggle() {
      const collapsed = !box.classList.contains("is-collapsed");
      apply(collapsed);
      collapsedState[key] = collapsed;
      safeSetItem(COLLAPSED_STORAGE_KEY, JSON.stringify(collapsedState));
    }
    apply(key in collapsedState ? !!collapsedState[key] : box.getAttribute("data-collapsed-default") === "true");
    btn.addEventListener("click", toggle);
    titles.addEventListener("click", toggle);
  });

  /* ---------- Wiring: filters ---------- */

  const dayTypeGroup = document.getElementById("dayTypeGroup");
  dayTypeGroup.querySelectorAll(".segmented-btn").forEach(btn => {
    if (btn.getAttribute("data-day-type") === state.dayType) {
      dayTypeGroup.querySelectorAll(".segmented-btn").forEach(b => b.setAttribute("aria-pressed", "false"));
      btn.setAttribute("aria-pressed", "true");
    }
    btn.addEventListener("click", () => {
      dayTypeGroup.querySelectorAll(".segmented-btn").forEach(b => b.setAttribute("aria-pressed", "false"));
      btn.setAttribute("aria-pressed", "true");
      setDayType(btn.getAttribute("data-day-type"));
      updateUrlFromState();
      renderAll();
    });
  });

  const workTypeGroup = document.getElementById("workTypeGroup");
  workTypeGroup.querySelectorAll(".segmented-btn").forEach(btn => {
    if (btn.getAttribute("data-work-type") === state.workType) {
      workTypeGroup.querySelectorAll(".segmented-btn").forEach(b => b.setAttribute("aria-pressed", "false"));
      btn.setAttribute("aria-pressed", "true");
    }
    btn.addEventListener("click", () => {
      workTypeGroup.querySelectorAll(".segmented-btn").forEach(b => b.setAttribute("aria-pressed", "false"));
      btn.setAttribute("aria-pressed", "true");
      setWorkType(btn.getAttribute("data-work-type"));
      updateUrlFromState();
      renderAll();
    });
  });

  const aiOverlayToggle = document.getElementById("aiOverlayToggle");
  aiOverlayToggle.checked = state.aiOverlay;
  aiOverlayToggle.addEventListener("change", () => {
    setAiOverlay(aiOverlayToggle.checked);
    updateUrlFromState();
    renderAll();
  });
  const aiOnlyToggle = document.getElementById("aiOnlyToggle");
  aiOnlyToggle.checked = state.aiOnly;
  aiOnlyToggle.addEventListener("change", () => {
    setAiOnly(aiOnlyToggle.checked);
    updateUrlFromState();
    renderAll();
  });

  /* ---------- Wiring: overview chart display ---------- */

  const displayModeGroup = document.getElementById("displayModeGroup");
  document.querySelectorAll('#displayModeGroup .segmented-btn').forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll('#displayModeGroup .segmented-btn').forEach(b => b.setAttribute("aria-pressed", "false"));
      btn.setAttribute("aria-pressed", "true");
      state.displayMode = btn.getAttribute("data-display");
      renderWeeklyChart();
    });
  });

  const coreHoursOnlyToggle = document.getElementById("coreHoursOnlyToggle");
  coreHoursOnlyToggle.checked = state.timelineCoreHoursOnly;
  coreHoursOnlyToggle.addEventListener("change", () => {
    state.timelineCoreHoursOnly = coreHoursOnlyToggle.checked;
    safeSetItem(CORE_HOURS_ONLY_STORAGE_KEY, state.timelineCoreHoursOnly ? "1" : "0");
    renderWeeklyChart();
  });

  const comparePeriodToggle = document.getElementById("comparePeriodToggle");
  comparePeriodToggle.checked = state.compareEnabled;
  comparePeriodToggle.addEventListener("change", () => {
    state.compareEnabled = comparePeriodToggle.checked;
    safeSetItem(COMPARE_STORAGE_KEY, state.compareEnabled ? "1" : "0");
    renderWeeklyChart();
  });

  /* ---------- Wiring: table view toggles ---------- */

  // Screen-reader users navigating by button lose the "weekly" vs. "trend"
  // distinction if both buttons just say "View as table" — the aria-label
  // carries the chart name explicitly and is kept in sync with the toggle state.
  const CHART_NAMES_BY_TARGET = { weekly: "weekly overview", trend: "daily hours trend" };

  document.querySelectorAll(".table-toggle").forEach(btn => {
    btn.addEventListener("click", () => {
      const target = btn.getAttribute("data-target");
      const chartName = CHART_NAMES_BY_TARGET[target] || "chart";
      const wrap = document.getElementById(target + "ChartWrap");
      const isTable = wrap.getAttribute("data-view") === "table";
      const willBeTable = !isTable;
      wrap.setAttribute("data-view", willBeTable ? "table" : "chart");
      btn.textContent = willBeTable ? "View as chart" : "View as table";
      btn.setAttribute("aria-label", "View " + chartName + (willBeTable ? " as chart" : " as table"));
    });
  });

  /* ---------- Wiring: theme toggle ---------- */

  const sunPath = '<circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"></path>';
  const moonPath = '<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"></path>';

  const THEME_STORAGE_KEY = "worktracker-theme";

  function loadStoredTheme() {
    const stored = safeGetItem(THEME_STORAGE_KEY);
    return stored === "dark" || stored === "light" ? stored : null;
  }

  function storeTheme(theme) {
    safeSetItem(THEME_STORAGE_KEY, theme);
  }

  // No system-preference fallback here on purpose — this dashboard defaults
  // to dark mode until the user explicitly picks a theme via the toggle.
  let currentTheme = loadStoredTheme() ?? "dark";
  document.documentElement.setAttribute("data-theme", currentTheme);

  function updateThemeIcon() {
    document.getElementById("themeIcon").innerHTML = currentTheme === "dark" ? sunPath : moonPath;
  }
  updateThemeIcon();

  document.getElementById("themeToggle").addEventListener("click", () => {
    currentTheme = currentTheme === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", currentTheme);
    storeTheme(currentTheme);
    updateThemeIcon();
    renderAll();
  });

  /* ---------- Modal helpers: focus trap + focus restore ---------- */
  // Lightweight, dependency-free focus management shared by every
  // .modal-overlay: move focus into the dialog on open, keep Tab/Shift+Tab
  // cycling inside it while open, and return focus to whatever opened it
  // on close — the accessibility baseline for a modal dialog.

  function getFocusableElements(container) {
    return Array.from(container.querySelectorAll(
      'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter(el => el.offsetParent !== null);
  }

  function trapFocus(overlay, evt) {
    if (evt.key !== "Tab") return;
    const modal = overlay.querySelector(".modal");
    const focusables = getFocusableElements(modal);
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (evt.shiftKey && document.activeElement === first) {
      evt.preventDefault();
      last.focus();
    } else if (!evt.shiftKey && document.activeElement === last) {
      evt.preventDefault();
      first.focus();
    }
  }

  function setupModalFocusTrap(overlay) {
    overlay.addEventListener("keydown", evt => trapFocus(overlay, evt));
  }

  function openModal(overlay) {
    overlay._returnFocusTo = document.activeElement;
    overlay.classList.add("open");
    const modal = overlay.querySelector(".modal");
    const focusables = getFocusableElements(modal);
    (focusables[0] || modal).focus();
  }

  function closeModal(overlay) {
    overlay.classList.remove("open");
    const returnTo = overlay._returnFocusTo;
    overlay._returnFocusTo = null;
    if (returnTo && typeof returnTo.focus === "function") {
      returnTo.focus();
    }
  }

  ["settingsOverlay", "devicesOverlay", "loginOverlay", "connectionErrorOverlay"].forEach(id => {
    setupModalFocusTrap(document.getElementById(id));
  });

  /* ---------- Wiring: settings modal (dashboard-global: core hours only) ---------- */

  const overlay = document.getElementById("settingsOverlay");
  const coreHoursStartInput = document.getElementById("coreHoursStart");
  const coreHoursEndInput = document.getElementById("coreHoursEnd");
  const deviceStaleThresholdHoursInput = document.getElementById("deviceStaleThresholdHours");
  const weeklyTargetHoursInput = document.getElementById("weeklyTargetHours");
  const balanceWindowWeeksInput = document.getElementById("balanceWindowWeeks");
  const balanceStartDateInput = document.getElementById("balanceStartDate");
  document.getElementById("balanceStartToday").addEventListener("click", () => { balanceStartDateInput.value = isoDate(new Date()); });
  document.getElementById("balanceStartClear").addEventListener("click", () => { balanceStartDateInput.value = ""; });
  const toast = document.getElementById("toast");

  function showToast(message, isError) {
    toast.textContent = message;
    toast.classList.toggle("error", !!isError);
    toast.classList.add("visible");
    setTimeout(() => toast.classList.remove("visible"), 1800);
  }

  document.getElementById("settingsToggle").addEventListener("click", async () => {
    try {
      const settings = await fetchSettings();
      coreHoursStartInput.value = settings.coreHoursStart;
      coreHoursEndInput.value = settings.coreHoursEnd;
      deviceStaleThresholdHoursInput.value = settings.deviceStaleThresholdHours;
      weeklyTargetHoursInput.value = settings.weeklyTargetHours;
      balanceWindowWeeksInput.value = settings.balanceWindowWeeks;
      balanceStartDateInput.value = settings.balanceStartDate || "";
      openModal(overlay);
    } catch (err) {
      showToast("Could not load settings", true);
    }
  });

  document.getElementById("settingsCancel").addEventListener("click", () => closeModal(overlay));
  overlay.addEventListener("click", e => { if (e.target === overlay) closeModal(overlay); });

  document.getElementById("settingsSave").addEventListener("click", async () => {
    if (!coreHoursStartInput.value || !coreHoursEndInput.value || coreHoursEndInput.value <= coreHoursStartInput.value) {
      showToast("Core hours end must be after start", true);
      return;
    }
    const staleThresholdHours = Number(deviceStaleThresholdHoursInput.value);
    if (!Number.isFinite(staleThresholdHours) || staleThresholdHours <= 0) {
      showToast("Device stale warning must be a positive number of hours", true);
      return;
    }
    const weeklyTargetHours = Number(weeklyTargetHoursInput.value);
    if (!Number.isFinite(weeklyTargetHours) || weeklyTargetHours <= 0 || weeklyTargetHours > 168) {
      showToast("Weekly work target must be a positive number of hours, up to 168", true);
      return;
    }
    const balanceWindowWeeks = Number(balanceWindowWeeksInput.value);
    if (!Number.isInteger(balanceWindowWeeks) || balanceWindowWeeks <= 0 || balanceWindowWeeks > 52) {
      showToast("Flex-balance window must be a whole number of weeks, up to 52", true);
      return;
    }

    try {
      const saved = await saveSettings({
        coreHoursStart: coreHoursStartInput.value,
        coreHoursEnd: coreHoursEndInput.value,
        deviceStaleThresholdHours: staleThresholdHours,
        weeklyTargetHours: weeklyTargetHours,
        balanceWindowWeeks: balanceWindowWeeks,
        balanceStartDate: balanceStartDateInput.value || null,
      });
      state.coreHoursStartMinutes = parseHHMMToMinutes(saved.coreHoursStart);
      state.coreHoursEndMinutes = parseHHMMToMinutes(saved.coreHoursEnd);
      state.deviceStaleThresholdHours = saved.deviceStaleThresholdHours;
      state.weeklyTargetHours = saved.weeklyTargetHours;
      state.balanceWindowWeeks = saved.balanceWindowWeeks;
      state.balanceStartDate = saved.balanceStartDate ? parseIsoDate(saved.balanceStartDate) : null;
      closeModal(overlay);
      showToast("Settings saved");
      renderAll();
      updateDeviceHealthBanner(devicesCache);
    } catch (err) {
      showToast("Could not save settings", true);
    }
  });

  /* ---------- Wiring: AI tools modal (server-side list, GET/PUT /api/settings/ai-tracking) ---------- */

  const aiToolsOverlay = document.getElementById("aiToolsOverlay");
  setupModalFocusTrap(aiToolsOverlay);
  let aiConfigDraft = null;

  function renderAiConfigDraft() {
    const cfg = aiConfigDraft;
    document.getElementById("aiTrackingEnabled").checked = cfg.enabled;
    document.getElementById("aiClaudeCodeEnabled").checked = cfg.claudeCode.enabled;
    document.getElementById("aiFreshnessSeconds").value = cfg.claudeCode.freshnessSeconds;

    const chip = (text, mono, removeAttrs) =>
      '<span class="chip' + (mono ? " mono" : "") + '">' + escapeHtml(text) +
      '<button type="button" aria-label="Remove ' + escapeHtml(text) + '" ' + removeAttrs + ">×</button></span>";
    document.getElementById("aiAppsList").innerHTML = cfg.apps.length === 0
      ? '<div class="ai-placeholder">No apps listed.</div>'
      : cfg.apps.map((app, ai) =>
          '<div class="ai-app-row"><strong>' + escapeHtml(app.name) + "</strong><span>" +
          app.bundleIds.map((id, bi) => chip(id, true, 'data-app="' + ai + '" data-bundle="' + bi + '"')).join("") +
          '</span><button type="button" class="icon-btn" aria-label="Remove ' + escapeHtml(app.name) + '" data-remove-app="' + ai + '">×</button></div>'
        ).join("");
    document.getElementById("aiHostList").innerHTML =
      cfg.claudeCode.hostBundleIds.map((id, hi) => chip(id, true, 'data-host="' + hi + '"')).join("");
  }

  document.getElementById("aiAppsList").addEventListener("click", evt => {
    const btn = evt.target.closest("button");
    if (!btn) return;
    if (btn.hasAttribute("data-remove-app")) {
      aiConfigDraft.apps.splice(+btn.getAttribute("data-remove-app"), 1);
    } else if (btn.hasAttribute("data-app")) {
      const app = aiConfigDraft.apps[+btn.getAttribute("data-app")];
      app.bundleIds.splice(+btn.getAttribute("data-bundle"), 1);
      if (app.bundleIds.length === 0) aiConfigDraft.apps.splice(aiConfigDraft.apps.indexOf(app), 1);
    } else return;
    renderAiConfigDraft();
  });

  document.getElementById("aiHostList").addEventListener("click", evt => {
    const btn = evt.target.closest("button[data-host]");
    if (!btn) return;
    aiConfigDraft.claudeCode.hostBundleIds.splice(+btn.getAttribute("data-host"), 1);
    renderAiConfigDraft();
  });

  document.getElementById("aiAddAppBtn").addEventListener("click", () => {
    const nameInput = document.getElementById("aiNewAppName");
    const bundleInput = document.getElementById("aiNewAppBundle");
    const name = nameInput.value.trim();
    const bundleId = bundleInput.value.trim();
    if (!name || !bundleId) { showToast("Enter a name and a bundle id", true); return; }
    const existing = aiConfigDraft.apps.find(a => a.name.toLowerCase() === name.toLowerCase());
    if (existing) { if (!existing.bundleIds.includes(bundleId)) existing.bundleIds.push(bundleId); }
    else aiConfigDraft.apps.push({ name, bundleIds: [bundleId] });
    nameInput.value = ""; bundleInput.value = "";
    renderAiConfigDraft();
  });

  document.getElementById("aiAddHostBtn").addEventListener("click", () => {
    const input = document.getElementById("aiNewHost");
    const id = input.value.trim();
    if (!id) return;
    if (!aiConfigDraft.claudeCode.hostBundleIds.includes(id)) aiConfigDraft.claudeCode.hostBundleIds.push(id);
    input.value = "";
    renderAiConfigDraft();
  });

  document.getElementById("aiToolsToggle").addEventListener("click", async () => {
    try {
      aiConfigDraft = await fetchJson("/api/settings/ai-tracking");
      document.getElementById("aiNewAppName").value = "";
      document.getElementById("aiNewAppBundle").value = "";
      renderAiConfigDraft();
      openModal(aiToolsOverlay);
    } catch (err) {
      showToast("Could not load AI tools", true);
    }
  });

  document.getElementById("aiToolsCancel").addEventListener("click", () => closeModal(aiToolsOverlay));
  aiToolsOverlay.addEventListener("click", e => { if (e.target === aiToolsOverlay) closeModal(aiToolsOverlay); });

  document.getElementById("aiToolsSave").addEventListener("click", async () => {
    aiConfigDraft.enabled = document.getElementById("aiTrackingEnabled").checked;
    aiConfigDraft.claudeCode.enabled = document.getElementById("aiClaudeCodeEnabled").checked;
    aiConfigDraft.claudeCode.freshnessSeconds = Number(document.getElementById("aiFreshnessSeconds").value);
    try {
      await fetchJson("/api/settings/ai-tracking", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(aiConfigDraft),
      });
      closeModal(aiToolsOverlay);
      showToast("AI tools saved");
    } catch (err) {
      showToast(err && err.status === 400 ? "The list was rejected: check names, bundle ids and seconds" : "Could not save AI tools", true);
    }
  });

  /* ---------- Wiring: devices modal (per-device idle threshold / poll interval) ---------- */

  // Cached here (creation-order sorted, as returned by the API) so the
  // Timeline chart's per-device coloring can reuse whichever device list was
  // last fetched (by the device filter dropdown or the devices modal)
  // instead of adding a redundant fetch on every renderAll(). Updated on
  // every successful fetchDevices() call, from any call site.
  let devicesCache = [];

  async function fetchDevices() {
    const devices = await fetchJson("/api/devices");
    devicesCache = devices;
    return devices;
  }

  // The overview chart (Totals and Timeline) is colored by work / leisure
  // classification, not by device — which device tracked the time is only
  // shown as text (tooltips, tables). "mixed" = work and leisure at the same
  // time on two devices; it's drawn as stripes of both colors (an SVG
  // <pattern> per chart, see mixedPatternDef) rather than a third hue.
  const WORK_TYPE_LABELS = { work: "Work", mixed: "Mixed", leisure: "Leisure" };
  const WORK_TYPE_ORDER = ["work", "mixed", "leisure"]; // stack order, bottom → top

  function mixedPatternDef(id) {
    return '<defs><pattern id="' + id + '" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
      '<rect width="3" height="6" style="fill:var(--work)"></rect>' +
      '<rect x="3" width="3" height="6" style="fill:var(--leisure)"></rect></pattern></defs>';
  }

  function workTypeFill(workType, mixedPatternId) {
    if (workType === "leisure") return "var(--leisure)";
    if (workType === "mixed") return "url(#" + mixedPatternId + ")";
    return "var(--work)";
  }

  // Legend above the overview chart: one swatch per work type that actually
  // occurs in the shown period, so a work-only week shows just "Work".
  function renderWorkTypeLegend(presentTypes, showAi) {
    const legendEl = document.getElementById("workTypeLegend");
    const types = WORK_TYPE_ORDER.filter(t => presentTypes.has(t));
    const aiItem = showAi ? '<span class="legend-item"><span class="swatch swatch-ai"></span>AI tools</span>' : "";
    if (types.length === 0 && !aiItem) {
      legendEl.style.display = "none";
      legendEl.innerHTML = "";
      return;
    }
    legendEl.innerHTML = types.map(t =>
      '<span class="legend-item"><span class="swatch swatch-' + t + '"></span>' + WORK_TYPE_LABELS[t] + "</span>"
    ).join("") + aiItem;
    legendEl.style.display = "flex";
  }

  // A /week or /month day, with the per-type split. Servers before v1.26 only
  // sent `hours`; count that as work so the chart still renders.
  function toOverviewDay(d) {
    const hasBreakdown = typeof d.workHours === "number";
    return {
      date: parseIsoDate(d.date),
      hours: d.hours,
      workHours: hasBreakdown ? d.workHours : d.hours,
      mixedHours: hasBreakdown ? d.mixedHours : 0,
      leisureHours: hasBreakdown ? d.leisureHours : 0,
      aiHours: typeof d.aiHours === "number" ? d.aiHours : 0,
    };
  }

  function workTypeBreakdownLabel(d) {
    const present = WORK_TYPE_ORDER.filter(t => d[t + "Hours"] > 0);
    if (present.length === 1) return WORK_TYPE_LABELS[present[0]];
    return present.map(t => WORK_TYPE_LABELS[t] + " " + fmtHours(d[t + "Hours"])).join(" · ");
  }

  function deviceNameById(id) {
    const device = devicesCache.find(d => d.id === id);
    return device ? device.name : "Unknown device";
  }

  function segmentDeviceLabel(seg) {
    if (!seg.deviceIds || seg.deviceIds.length === 0) return "";
    if (seg.deviceIds.length === 1) return deviceNameById(seg.deviceIds[0]);
    return "Multiple devices";
  }

  async function createDevice(name, platform) {
    return fetchJson("/api/devices", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, platform }),
    });
  }

  async function updateDeviceSettings(id, patch) {
    return fetchJson("/api/devices/" + encodeURIComponent(id), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
  }

  async function revokeDevice(id) {
    const response = await fetch("/api/devices/" + encodeURIComponent(id), { method: "DELETE" });
    if (!response.ok) throw new Error("Failed to revoke device (" + response.status + ")");
  }

  async function deleteDevicePermanently(id) {
    const response = await fetch("/api/devices/" + encodeURIComponent(id) + "?permanent=true", { method: "DELETE" });
    if (!response.ok) throw new Error("Failed to permanently delete device (" + response.status + ")");
  }

  async function restoreDevice(id) {
    const response = await fetch("/api/devices/" + encodeURIComponent(id) + "/restore", { method: "POST" });
    if (!response.ok) throw new Error("Failed to restore device (" + response.status + ")");
  }

  const devicesOverlay = document.getElementById("devicesOverlay");
  const devicesList = document.getElementById("devicesList");
  const newApiKeyBox = document.getElementById("newApiKeyBox");

  function renderDeviceRow(device) {
    const row = document.createElement("div");
    row.className = "device-row";

    // Built via DOM APIs (not innerHTML string concatenation) because device.name
    // is arbitrary user input (POST /api/devices) with no HTML-escaping anywhere
    // in the pipeline — concatenating it into innerHTML would be a stored XSS hole.
    const nameDiv = document.createElement("div");
    nameDiv.className = "device-row-name";
    nameDiv.appendChild(document.createTextNode(device.name + " (" + device.platform + ")"));
    if (device.revoked) {
      const revokedSpan = document.createElement("span");
      revokedSpan.className = "hint";
      revokedSpan.textContent = " revoked";
      nameDiv.appendChild(revokedSpan);
    }
    row.appendChild(nameDiv);

    const fieldRow = document.createElement("div");
    fieldRow.className = "field-row";

    const idleLabel = document.createElement("label");
    idleLabel.appendChild(document.createTextNode("Idle (min) "));
    const idleInput = document.createElement("input");
    idleInput.type = "number";
    idleInput.min = "1";
    idleInput.className = "device-idle";
    idleInput.value = device.idleThresholdMinutes;
    idleInput.disabled = !!device.revoked;
    idleLabel.appendChild(idleInput);
    fieldRow.appendChild(idleLabel);

    const pollLabel = document.createElement("label");
    pollLabel.appendChild(document.createTextNode("Poll (s) "));
    const pollInput = document.createElement("input");
    pollInput.type = "number";
    pollInput.min = "1";
    pollInput.className = "device-poll";
    pollInput.value = device.pollIntervalSeconds;
    pollInput.disabled = !!device.revoked;
    pollLabel.appendChild(pollInput);
    fieldRow.appendChild(pollLabel);

    let saveBtn = null;
    let revokeBtn = null;
    if (!device.revoked) {
      saveBtn = document.createElement("button");
      saveBtn.className = "btn device-save";
      saveBtn.textContent = "Save";
      fieldRow.appendChild(saveBtn);

      revokeBtn = document.createElement("button");
      revokeBtn.className = "btn device-revoke";
      revokeBtn.textContent = "Revoke";
      fieldRow.appendChild(revokeBtn);
    }

    row.appendChild(fieldRow);

    // Work/leisure tracking-mode override (dimension 2 — independent of the
    // idle/poll settings above, so it's its own field-row and its own PATCH
    // on click rather than bundled into the "Save" button).
    const modeRow = document.createElement("div");
    modeRow.className = "field-row";
    const modeLabel = document.createElement("label");
    modeLabel.appendChild(document.createTextNode("Tracking "));
    const modeGroup = document.createElement("span");
    modeGroup.className = "tracking-mode-group";
    modeGroup.setAttribute("role", "group");
    modeGroup.setAttribute("aria-label", "Tracking mode");
    const MODE_LABELS = { auto: "Auto", alwaysWork: "Work", alwaysLeisure: "Leisure" };
    const modeButtons = Object.keys(MODE_LABELS).map(mode => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "tracking-mode-btn";
      btn.textContent = MODE_LABELS[mode];
      btn.setAttribute("aria-pressed", mode === device.trackingMode ? "true" : "false");
      btn.disabled = !!device.revoked;
      btn.addEventListener("click", async () => {
        try {
          await updateDeviceSettings(device.id, { trackingMode: mode });
          modeButtons.forEach(b => b.setAttribute("aria-pressed", "false"));
          btn.setAttribute("aria-pressed", "true");
          showToast("Tracking mode saved — applies from now on");
        } catch (err) {
          showToast("Could not save tracking mode", true);
        }
      });
      modeGroup.appendChild(btn);
      return btn;
    });
    modeLabel.appendChild(modeGroup);
    modeRow.appendChild(modeLabel);
    row.appendChild(modeRow);
    // Classification uses the mode in effect when the time was tracked, so a
    // change here never reclassifies the past (it can also be switched from
    // the tracker's own menu).
    const modeHint = document.createElement("div");
    modeHint.className = "hint";
    modeHint.textContent = "Applies from now on; time already tracked keeps its classification.";
    row.appendChild(modeHint);

    // Permanent deletion is only offered once a device is already revoked —
    // a safety gate against removing a device that's still actively
    // sending data, and a natural fit for the UI: a revoked row otherwise
    // has no actions of its own at all.
    let deleteBtn = null;
    let restoreBtn = null;
    if (device.revoked) {
      const revokedActionsRow = document.createElement("div");
      revokedActionsRow.className = "field-row";

      // Revoking is reversible (it only sets revoked_at; the API key hash is
      // untouched, so the device's existing key works again immediately).
      // Offered first, so the recoverable action reads before the permanent one.
      restoreBtn = document.createElement("button");
      restoreBtn.className = "btn device-restore";
      restoreBtn.textContent = "Restore";
      revokedActionsRow.appendChild(restoreBtn);

      deleteBtn = document.createElement("button");
      deleteBtn.className = "btn device-delete-permanently";
      deleteBtn.textContent = "Delete permanently";
      revokedActionsRow.appendChild(deleteBtn);

      row.appendChild(revokedActionsRow);
    }

    if (saveBtn) {
      saveBtn.addEventListener("click", async () => {
        try {
          await updateDeviceSettings(device.id, {
            idleThresholdMinutes: Number(idleInput.value),
            pollIntervalSeconds: Number(pollInput.value),
          });
          showToast("Device settings saved");
        } catch (err) {
          showToast("Could not save device settings", true);
        }
      });
    }
    if (revokeBtn) {
      revokeBtn.addEventListener("click", async () => {
        try {
          await revokeDevice(device.id);
          await refreshDevicesList();
          showToast("Device revoked");
        } catch (err) {
          showToast("Could not revoke device", true);
        }
      });
    }
    if (restoreBtn) {
      restoreBtn.addEventListener("click", async () => {
        try {
          await restoreDevice(device.id);
          await refreshDevicesList();
          await refreshDeviceFilterDropdown();
          showToast("Device restored");
        } catch (err) {
          showToast("Could not restore device", true);
        }
      });
    }
    if (deleteBtn) {
      deleteBtn.addEventListener("click", async () => {
        const confirmed = confirm(
          "Permanently delete \"" + device.name + "\"? This cannot be undone. " +
          "Its historical hours stay in your totals, but without a device name attached.",
        );
        if (!confirmed) return;
        try {
          await deleteDevicePermanently(device.id);
          await refreshDevicesList();
          showToast("Device permanently deleted");
        } catch (err) {
          showToast("Could not delete device", true);
        }
      });
    }

    return row;
  }

  async function refreshDevicesList() {
    devicesList.innerHTML = "";
    try {
      const devices = await fetchDevices();
      if (devices.length === 0) {
        devicesList.innerHTML = '<div class="hint">No devices yet — add one below.</div>';
        return;
      }
      devices.forEach(d => devicesList.appendChild(renderDeviceRow(d)));
    } catch (err) {
      devicesList.innerHTML = '<div class="hint">Could not load devices.</div>';
    }
  }

  document.getElementById("devicesToggle").addEventListener("click", async () => {
    newApiKeyBox.style.display = "none";
    // Chrome deliberately ignores autocomplete="off" on inputs its heuristics
    // classify as contact fields, so the attribute alone doesn't stop it from
    // autofilling an email address into the device-name box (verified: the
    // attribute is present and :-webkit-autofill still matched). Clearing the
    // value on open is heuristic-independent and always wins.
    document.getElementById("newDeviceName").value = "";
    await refreshDevicesList();
    openModal(devicesOverlay);
  });

  document.getElementById("devicesClose").addEventListener("click", () => {
    closeModal(devicesOverlay);
    refreshDeviceFilterDropdown().catch(err => console.error(err)); // pick up any add/revoke made while the panel was open
  });
  devicesOverlay.addEventListener("click", e => { if (e.target === devicesOverlay) closeModal(devicesOverlay); });

  document.getElementById("addDeviceBtn").addEventListener("click", async () => {
    const nameInput = document.getElementById("newDeviceName");
    const platformSelect = document.getElementById("newDevicePlatform");
    if (!nameInput.value.trim()) {
      showToast("Device name is required", true);
      return;
    }
    try {
      const created = await createDevice(nameInput.value.trim(), platformSelect.value);
      nameInput.value = "";
      newApiKeyBox.style.display = "block";
      newApiKeyBox.textContent = "API key for \"" + created.name + "\" (shown once): " + created.apiKey;
      await refreshDevicesList();
    } catch (err) {
      showToast("Could not create device", true);
    }
  });

  /* ---------- Device health banner ---------- */

  // A device that's gone this quiet almost certainly isn't just idle — idle
  // gaps close within the idle threshold (minutes), not hours. The default
  // 24h (configurable in Dashboard settings, state.deviceStaleThresholdHours)
  // is deliberately generous so a normal evening/weekend away from the
  // computer never triggers it; the goal is catching real breakage (dead
  // server URL, revoked key, crashed tracker process) within the same day,
  // not flagging every quiet night.

  const DEVICE_HEALTH_SNOOZE_STORAGE_KEY = "wtk_device_health_snoozed_until";

  // Per-device snooze, keyed by device id -> epoch ms the snooze expires.
  // Deliberately per-device (not one mute for the whole banner) so silencing
  // a known-offline device doesn't also hide a genuinely new problem on
  // another device. Browser-local by design — same tradeoff as the device
  // filter / timeline toggle: no server round-trip, but doesn't follow you
  // to a different browser.
  function getDeviceHealthSnoozeMap() {
    try {
      return JSON.parse(safeGetItem(DEVICE_HEALTH_SNOOZE_STORAGE_KEY) || "{}");
    } catch (err) {
      return {};
    }
  }

  function isDeviceHealthSnoozed(deviceId) {
    const until = getDeviceHealthSnoozeMap()[deviceId];
    return typeof until === "number" && until > Date.now();
  }

  function snoozeDeviceHealthWarning(deviceId, days) {
    const map = getDeviceHealthSnoozeMap();
    map[deviceId] = Date.now() + days * 24 * 60 * 60 * 1000;
    safeSetItem(DEVICE_HEALTH_SNOOZE_STORAGE_KEY, JSON.stringify(map));
  }

  function formatRelativeTime(ms) {
    const minutes = Math.floor(ms / 60000);
    if (minutes < 60) return minutes + "m";
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return hours + "h";
    return Math.floor(hours / 24) + "d";
  }

  function buildDeviceHealthRow(device, message) {
    const row = document.createElement("div");
    row.className = "device-health-row";

    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    icon.setAttribute("class", "icon");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("fill", "none");
    icon.setAttribute("stroke", "currentColor");
    icon.setAttribute("stroke-width", "2");
    icon.setAttribute("stroke-linecap", "round");
    icon.setAttribute("stroke-linejoin", "round");
    icon.innerHTML =
      '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z"></path><path d="M12 9v4M12 17h.01"></path>';
    row.appendChild(icon);

    // device.name is arbitrary user input — via textContent, not innerHTML,
    // same XSS-avoidance rule as the devices panel's rows.
    const textEl = document.createElement("div");
    textEl.className = "device-health-row-text";
    textEl.textContent = message;
    row.appendChild(textEl);

    const actions = document.createElement("div");
    actions.className = "device-health-row-actions";
    [
      { label: "Snooze 1 day", days: 1 },
      { label: "Snooze 5 days", days: 5 },
    ].forEach(({ label, days }) => {
      const btn = document.createElement("button");
      btn.className = "btn device-health-snooze";
      btn.textContent = label;
      btn.addEventListener("click", () => {
        snoozeDeviceHealthWarning(device.id, days);
        updateDeviceHealthBanner(devicesCache);
      });
      actions.appendChild(btn);
    });
    row.appendChild(actions);

    return row;
  }

  function updateDeviceHealthBanner(devices) {
    const banner = document.getElementById("deviceHealthBanner");
    const list = document.getElementById("deviceHealthBannerList");
    const now = Date.now();
    const thresholdMs = state.deviceStaleThresholdHours * 60 * 60 * 1000;

    const warnings = devices
      .filter(d => !d.revoked && !isDeviceHealthSnoozed(d.id))
      .map(d => {
        if (!d.lastSeenAt) {
          return { device: d, message: d.name + " has never sent data — check its server URL and API key." };
        }
        const elapsed = now - new Date(d.lastSeenAt).getTime();
        if (elapsed > thresholdMs) {
          return { device: d, message: d.name + " hasn't checked in for " + formatRelativeTime(elapsed) + "." };
        }
        return null;
      })
      .filter(Boolean);

    list.innerHTML = "";
    if (warnings.length === 0) {
      banner.classList.remove("visible");
      return;
    }

    warnings.forEach(({ device, message }) => list.appendChild(buildDeviceHealthRow(device, message)));
    banner.classList.add("visible");
  }

  /* ---------- Projects: filter dropdown (header) and editor modal ---------- */
  //
  // docs/PLAN_PROJECT_TRACKING.md. The list (archived ones included) is
  // cached for the filter, the URL bootstrap and the modal.

  const PROJECT_COLORS = [
    { name: "Teal", value: "#2bb3a3" },
    { name: "Amber", value: "#e0a030" },
    { name: "Violet", value: "#9b7be0" },
    { name: "Rose", value: "#e5677d" },
    { name: "Green", value: "#4caf50" },
    { name: "Sky", value: "#3b9ae1" },
    { name: "Orange", value: "#e07b39" },
    { name: "Slate", value: "#8d939c" },
  ];

  let projectsCache = [];
  let defaultProjectId = null;

  async function fetchProjects() {
    const data = await fetchJson("/api/projects?includeArchived=true");
    projectsCache = data.projects;
    defaultProjectId = data.defaultProjectId;
    return data;
  }

  const projectFilterSelect = document.getElementById("projectFilter");

  async function refreshProjectFilterDropdown() {
    try {
      await fetchProjects();
    } catch (err) {
      console.error(err);
      return;
    }
    // A project deleted meanwhile (e.g. in another tab): fall back to all
    // projects rather than let every stats request 404.
    if (state.project && state.project !== "none" && !projectsCache.some(p => p.id === state.project)) {
      setProject("");
      updateUrlFromState();
    }

    projectFilterSelect.innerHTML = "";
    const addOption = (parent, value, label) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      parent.appendChild(option);
    };
    addOption(projectFilterSelect, "", "All projects");
    projectsCache.filter(p => !p.archived).forEach(p => addOption(projectFilterSelect, p.id, p.name + (p.isDefault ? " (default)" : "")));
    addOption(projectFilterSelect, "none", "No project");
    const archived = projectsCache.filter(p => p.archived);
    if (archived.length > 0) {
      const group = document.createElement("optgroup");
      group.label = "Archived";
      archived.forEach(p => addOption(group, p.id, p.name));
      projectFilterSelect.appendChild(group);
    }
    projectFilterSelect.value = state.project;
    // Nothing to filter by until a project exists (a filter that's still set stays visible, so it can be cleared).
    projectFilterSelect.hidden = projectsCache.length === 0 && !state.project;
  }

  projectFilterSelect.addEventListener("change", () => {
    setProject(projectFilterSelect.value);
    updateUrlFromState();
    renderAll().catch(err => {
      console.error(err);
      showToast("Could not load dashboard data", true);
    });
  });

  const projectsOverlay = document.getElementById("projectsOverlay");
  setupModalFocusTrap(projectsOverlay);

  function colorOptionsHtml(selected) {
    const known = PROJECT_COLORS.some(c => c.value === selected);
    return (known ? "" : '<option value="' + escapeHtml(selected) + '" selected>Custom</option>') +
      PROJECT_COLORS.map(c =>
        '<option value="' + c.value + '"' + (c.value === selected ? " selected" : "") + ">" + c.name + "</option>"
      ).join("");
  }

  function renderProjectsModal() {
    const active = projectsCache.filter(p => !p.archived);
    const archived = projectsCache.filter(p => p.archived);

    const defaultSelect = document.getElementById("projectDefaultSelect");
    defaultSelect.innerHTML = '<option value="">No default project</option>' +
      active.map(p => '<option value="' + p.id + '">' + escapeHtml(p.name) + "</option>").join("");
    defaultSelect.value = defaultProjectId || "";

    document.getElementById("projectsList").innerHTML = active.length === 0
      ? '<div class="ai-placeholder">No projects yet.</div>'
      : active.map((p, i) =>
          '<div class="project-row" data-id="' + p.id + '">' +
            '<span class="project-dot" style="background:' + escapeHtml(p.color) + '"></span>' +
            '<input type="text" value="' + escapeHtml(p.name) + '" maxlength="40" aria-label="Name of ' + escapeHtml(p.name) + '" data-action="rename" autocomplete="off" data-form-type="other">' +
            '<select class="device-filter-select" aria-label="Color of ' + escapeHtml(p.name) + '" data-action="color">' + colorOptionsHtml(p.color) + "</select>" +
            '<span class="project-actions">' +
              '<button type="button" class="icon-btn" data-action="up" aria-label="Move ' + escapeHtml(p.name) + ' up"' + (i === 0 ? " disabled" : "") + ">↑</button>" +
              '<button type="button" class="icon-btn" data-action="down" aria-label="Move ' + escapeHtml(p.name) + ' down"' + (i === active.length - 1 ? " disabled" : "") + ">↓</button>" +
              '<button type="button" class="btn" data-action="archive">Archive</button>' +
            "</span>" +
          "</div>"
        ).join("");

    document.getElementById("projectsArchivedField").hidden = archived.length === 0;
    document.getElementById("projectsArchivedList").innerHTML = archived.map(p =>
      '<div class="project-row archived" data-id="' + p.id + '">' +
        '<span class="project-dot" style="background:' + escapeHtml(p.color) + '"></span>' +
        "<span>" + escapeHtml(p.name) + "</span>" +
        '<span class="project-actions">' +
          '<button type="button" class="btn" data-action="unarchive">Restore</button>' +
          '<button type="button" class="btn" data-action="delete">Delete…</button>' +
        "</span>" +
      "</div>"
    ).join("");

    const newColor = document.getElementById("projectNewColor");
    if (!newColor.value || newColor.options.length === 0) {
      // Suggest the first palette color no active project uses yet.
      const used = new Set(active.map(p => p.color));
      const suggestion = (PROJECT_COLORS.find(c => !used.has(c.value)) || PROJECT_COLORS[0]).value;
      newColor.innerHTML = colorOptionsHtml(suggestion);
    }
  }

  /** Runs one project change, then refreshes the modal, the filter and (if it can change numbers) the charts. */
  async function applyProjectChange(request, okMessage, affectsNumbers) {
    try {
      await request();
      if (okMessage) showToast(okMessage);
    } catch (err) {
      showToast(err && err.status === 409 ? "A project with that name already exists" :
        err && err.status === 400 ? "Not accepted: check the name (1–40 characters)" : "Could not save the project", true);
    }
    await refreshProjectFilterDropdown();
    renderProjectsModal();
    if (affectsNumbers) renderAll().catch(err => console.error(err));
  }

  // Like fetchJson, but also for answers without a body (DELETE → 204).
  const projectRequest = (path, method, body) => async () => {
    const response = await fetch(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!response.ok) {
      const err = new Error("Request to " + path + " failed (" + response.status + ")");
      err.status = response.status;
      throw err;
    }
  };

  document.getElementById("projectsToggle").addEventListener("click", async () => {
    try {
      await fetchProjects();
      document.getElementById("projectNewName").value = "";
      document.getElementById("projectNewColor").innerHTML = "";
      renderProjectsModal();
      openModal(projectsOverlay);
    } catch (err) {
      showToast("Could not load projects", true);
    }
  });

  document.getElementById("projectsClose").addEventListener("click", () => closeModal(projectsOverlay));
  projectsOverlay.addEventListener("click", e => { if (e.target === projectsOverlay) closeModal(projectsOverlay); });

  document.getElementById("projectDefaultSelect").addEventListener("change", evt => {
    applyProjectChange(projectRequest("/api/projects/default", "PUT", { projectId: evt.target.value || null }), "Default project saved", false);
  });

  document.getElementById("projectAddBtn").addEventListener("click", () => {
    const nameInput = document.getElementById("projectNewName");
    const name = nameInput.value.trim();
    if (!name) { showToast("Enter a project name", true); return; }
    const color = document.getElementById("projectNewColor").value;
    nameInput.value = "";
    document.getElementById("projectNewColor").innerHTML = "";
    applyProjectChange(projectRequest("/api/projects", "POST", { name, color }), "Project added", false);
  });
  document.getElementById("projectNewName").addEventListener("keydown", evt => {
    if (evt.key === "Enter") document.getElementById("projectAddBtn").click();
  });

  function projectRowTarget(evt) {
    const row = evt.target.closest(".project-row");
    return row ? { id: row.getAttribute("data-id"), action: evt.target.getAttribute("data-action") } : null;
  }

  // Rename and recolor save on change (blur/Enter, or picking a color).
  document.getElementById("projectsList").addEventListener("change", evt => {
    const target = projectRowTarget(evt);
    if (!target) return;
    if (target.action === "rename") {
      const name = evt.target.value.trim();
      const current = projectsCache.find(p => p.id === target.id);
      if (!name || (current && current.name === name)) { renderProjectsModal(); return; }
      applyProjectChange(projectRequest("/api/projects/" + target.id, "PATCH", { name }), "Project renamed", false);
    } else if (target.action === "color") {
      applyProjectChange(projectRequest("/api/projects/" + target.id, "PATCH", { color: evt.target.value }), null, false);
    }
  });
  document.getElementById("projectsList").addEventListener("keydown", evt => {
    if (evt.key === "Enter" && evt.target.getAttribute("data-action") === "rename") evt.target.blur();
  });

  document.getElementById("projectsList").addEventListener("click", evt => {
    const target = projectRowTarget(evt);
    if (!target || evt.target.tagName !== "BUTTON") return;
    if (target.action === "archive") {
      applyProjectChange(projectRequest("/api/projects/" + target.id, "PATCH", { archived: true }), "Project archived", false);
    } else if (target.action === "up" || target.action === "down") {
      // Rewrites the whole active order as 0..n-1, which also repairs ties.
      const active = projectsCache.filter(p => !p.archived);
      const i = active.findIndex(p => p.id === target.id);
      const j = target.action === "up" ? i - 1 : i + 1;
      if (i < 0 || j < 0 || j >= active.length) return;
      [active[i], active[j]] = [active[j], active[i]];
      applyProjectChange(async () => {
        await Promise.all(active.map((p, order) =>
          p.sortOrder === order ? null : projectRequest("/api/projects/" + p.id, "PATCH", { sortOrder: order })()
        ));
      }, null, false);
    }
  });

  document.getElementById("projectsArchivedList").addEventListener("click", evt => {
    const target = projectRowTarget(evt);
    if (!target || evt.target.tagName !== "BUTTON") return;
    const project = projectsCache.find(p => p.id === target.id);
    if (target.action === "unarchive") {
      applyProjectChange(projectRequest("/api/projects/" + target.id, "PATCH", { archived: false }), "Project restored", false);
    } else if (target.action === "delete" && project) {
      const confirmed = confirm(
        "Permanently delete \"" + project.name + "\"? This cannot be undone. " +
        "Its tracked time stays in your totals, but counts as \"no project\".",
      );
      if (!confirmed) return;
      applyProjectChange(projectRequest("/api/projects/" + target.id, "DELETE"), "Project deleted", true);
    }
  });

  /* ---------- Wiring: device filter dropdown (header) ---------- */

  const deviceFilterSelect = document.getElementById("deviceFilter");

  async function refreshDeviceFilterDropdown() {
    let devices;
    try {
      devices = await fetchDevices();
    } catch (err) {
      console.error(err);
      return;
    }

    updateDeviceHealthBanner(devices);

    const stillExists = devices.some(d => d.id === state.selectedDeviceId);
    if (state.selectedDeviceId && !stillExists) {
      // The previously selected device was removed/revoked since we last saw
      // it (e.g. from another session) — fall back to the combined view
      // rather than keep filtering by a device that's no longer listed.
      setSelectedDeviceId("");
    }

    deviceFilterSelect.innerHTML = "";
    const allOption = document.createElement("option");
    allOption.value = "";
    allOption.textContent = "All devices";
    deviceFilterSelect.appendChild(allOption);

    devices.forEach(d => {
      const option = document.createElement("option");
      option.value = d.id;
      option.textContent = d.name + (d.revoked ? " (revoked)" : "");
      deviceFilterSelect.appendChild(option);
    });

    deviceFilterSelect.value = state.selectedDeviceId;
  }

  deviceFilterSelect.addEventListener("change", () => {
    setSelectedDeviceId(deviceFilterSelect.value);
    syncLive();
    function retry() {
      return renderAll().catch(err => {
        console.error(err);
        if (err && err.status === 401) {
          handleAuthFailureAndRetry(retry);
        } else {
          showToast("Could not load dashboard data", true);
        }
      });
    }
    retry();
  });

  /* ---------- Live timer (today worked + current session) ---------- */

  async function fetchLive() {
    const params = withDeviceParam(new URLSearchParams({ aiOverlay: "true" }));
    const query = params.toString();
    return fetchJson("/api/stats/live" + (query ? "?" + query : ""));
  }

  function formatClock(totalSeconds) {
    const s = Math.max(0, Math.round(totalSeconds));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    return String(hrs).padStart(2, "0") + ":" + String(mins).padStart(2, "0") + ":" + String(secs).padStart(2, "0");
  }

  const DAILY_GOAL_SECONDS = 8 * 3600;
  const RING_CIRCUMFERENCE = 2 * Math.PI * 78;

  const liveBar = document.getElementById("liveBar");
  const liveRingProgress = document.getElementById("liveRingProgress");
  const liveTodayValue = document.getElementById("liveTodayValue");
  const liveSessionValue = document.getElementById("liveSessionValue");
  const liveSessionLabel = document.getElementById("liveSessionLabel");
  const liveSessionHint = document.getElementById("liveSessionHint");

  // Local seconds counters, advanced every second by the tick timer. Resynced
  // with the server periodically so drift, idle transitions, and activity from
  // the tracker are reflected without needing a full page reload.
  const live = {
    isActive: false,
    todaySeconds: 0,
    currentSessionSeconds: 0,
    sessionStartedAt: null,
    activeDeviceIds: [],
    aiTool: null,
  };

  function renderLive() {
    liveBar.setAttribute("data-active", live.isActive ? "true" : "false");
    liveTodayValue.textContent = formatClock(live.todaySeconds);
    liveSessionValue.textContent = live.isActive ? formatClock(live.currentSessionSeconds) : "00:00:00";
    liveSessionLabel.textContent = live.isActive ? "Current session" : "Idle since last session";

    let hint = "";
    if (live.isActive && live.sessionStartedAt) {
      hint = "Started at " + live.sessionStartedAt.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit" });
      // Only worth naming the device(s) in the "all devices" view — with a
      // single-device filter active, the hint would just repeat what the
      // filter dropdown already says.
      if (state.selectedDeviceId === "" && live.activeDeviceIds.length > 0) {
        const names = live.activeDeviceIds.map(deviceNameById);
        hint += " · " + names.join(" + ");
      }
    }
    if (live.isActive && live.aiTool) hint += (hint ? " · " : "") + "in " + live.aiTool;
    liveSessionHint.textContent = hint;

    const pct = Math.min(1, live.todaySeconds / DAILY_GOAL_SECONDS);
    liveRingProgress.setAttribute("stroke-dasharray", RING_CIRCUMFERENCE.toFixed(1));
    liveRingProgress.setAttribute("stroke-dashoffset", (RING_CIRCUMFERENCE * (1 - pct)).toFixed(1));
  }

  async function syncLive() {
    // Skip while backgrounded — a forgotten hidden tab shouldn't keep polling
    // the server at full rate. visibilitychange (below) catches it back up
    // immediately once it's visible again.
    if (document.visibilityState !== "visible") return;
    try {
      const data = await fetchLive();
      live.isActive = data.isActive;
      live.todaySeconds = data.todaySeconds;
      live.currentSessionSeconds = data.currentSessionSeconds;
      live.sessionStartedAt = data.isActive
        ? new Date(Date.now() - data.currentSessionSeconds * 1000)
        : null;
      live.activeDeviceIds = data.activeDeviceIds || [];
      live.aiTool = data.aiTool || null;
      renderLive();
    } catch (err) {
      console.error(err);
      // The live poll runs every 30s while the tab is visible, so it's
      // the most likely place to first notice an expired session — route back to
      // login rather than silently failing this tile forever.
      if (err && err.status === 401) {
        handleAuthFailureAndRetry(syncLive);
      }
    }
  }

  function tickLive() {
    if (live.isActive) {
      live.todaySeconds += 1;
      live.currentSessionSeconds += 1;
      renderLive();
    }
  }

  /* ---------- Login gate ---------- */
  // The API requires a signed session cookie (see src/server/auth.ts); Vercel's
  // Hobby plan has no built-in way to password-protect a production domain, so
  // the dashboard gates itself. On first load we probe a cheap endpoint; a 401
  // shows the login overlay before any real data is fetched. A network failure
  // (server unreachable) is distinct from a 401 and gets its own "can't reach
  // the server" state with a Retry button, rather than either silently
  // proceeding as if authenticated or showing the login form as if the
  // password were wrong.

  function showLoginOverlay() {
    return new Promise(resolve => {
      const loginOverlay = document.getElementById("loginOverlay");
      const loginForm = document.getElementById("loginForm");
      const loginPassword = document.getElementById("loginPassword");
      const loginError = document.getElementById("loginError");
      openModal(loginOverlay);
      loginPassword.focus();
      loginPassword.value = "";

      // A real <form> submit (rather than a plain button click) is what lets
      // the browser's password manager recognize this as a login and offer
      // to save the password.
      async function onSubmit(e) {
        e.preventDefault();
        loginError.style.display = "none";
        try {
          const res = await fetch("/api/auth/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ password: loginPassword.value }),
          });
          if (res.ok) {
            loginForm.removeEventListener("submit", onSubmit);
            closeModal(loginOverlay);
            resolve();
          } else {
            loginError.style.display = "block";
          }
        } catch (err) {
          loginError.style.display = "block";
        }
      }

      loginForm.addEventListener("submit", onSubmit);
    });
  }

  function showConnectionErrorOverlay() {
    return new Promise(resolve => {
      const connectionErrorOverlay = document.getElementById("connectionErrorOverlay");
      const retryBtn = document.getElementById("connectionErrorRetry");
      openModal(connectionErrorOverlay);

      function onRetry() {
        retryBtn.removeEventListener("click", onRetry);
        closeModal(connectionErrorOverlay);
        resolve();
      }
      retryBtn.addEventListener("click", onRetry);
    });
  }

  // Guards against multiple overlapping login prompts if several in-flight
  // requests all 401 around the same time (e.g. the initial Promise.all in
  // renderAll()) — only the first one triggers the re-login flow.
  let handlingAuthFailure = false;

  async function handleAuthFailureAndRetry(retry) {
    if (handlingAuthFailure) return;
    handlingAuthFailure = true;
    try {
      await showLoginOverlay();
      await retry();
    } finally {
      handlingAuthFailure = false;
    }
  }

  async function ensureAuthenticated() {
    let res;
    try {
      res = await fetch("/api/stats/first-activity");
    } catch (err) {
      // Genuine network failure (fetch threw — server unreachable, offline, etc.),
      // not a 401. Show a dedicated "can't reach the server" state and let the
      // user retry, rather than treating it as either "authenticated" or
      // "wrong password".
      await showConnectionErrorOverlay();
      return ensureAuthenticated();
    }
    if (res.status === 401) {
      await showLoginOverlay();
    }
  }

  /* ---------- App version (shown in the header, no auth required) ---------- */

  fetch("/api/version")
    .then(res => res.ok ? res.json() : Promise.reject())
    .then(data => { document.getElementById("appVersion").textContent = "v" + data.version; })
    .catch(() => {}); // non-critical — leave the badge empty if this fails

  /* ---------- Initial render (after authentication) ---------- */

  ensureAuthenticated()
    // Clear a stale stored deviceId / project first, so later fetches don't 404 on them.
    .then(() => Promise.all([
      refreshDeviceFilterDropdown().catch(err => console.error(err)),
      refreshProjectFilterDropdown().catch(err => console.error(err)),
    ]))
    .then(() => {
      syncLive();
      setInterval(tickLive, 1000);
      setInterval(syncLive, 30000);
      // Staleness is purely time-based (no new data needed to detect it), so
      // this recomputes from the already-fetched device list rather than
      // polling the API again — refreshDeviceFilterDropdown()'s own periodic
      // (device-add/revoke-triggered) fetches keep devicesCache fresh enough.
      setInterval(() => updateDeviceHealthBanner(devicesCache), 5 * 60 * 1000);

      fetchSettings()
        .then(settings => {
          state.coreHoursStartMinutes = parseHHMMToMinutes(settings.coreHoursStart);
          state.coreHoursEndMinutes = parseHHMMToMinutes(settings.coreHoursEnd);
          state.deviceStaleThresholdHours = settings.deviceStaleThresholdHours;
          state.weeklyTargetHours = settings.weeklyTargetHours;
          state.balanceWindowWeeks = settings.balanceWindowWeeks;
          state.balanceStartDate = settings.balanceStartDate ? parseIsoDate(settings.balanceStartDate) : null;
          // The first renderAll() may already have drawn the balance card
          // with the built-in defaults — redraw it with the saved target,
          // window and start date instead of waiting for the next refresh.
          renderTargetBalance().catch(err => console.error(err));
          // The banner may already have rendered once using the built-in
          // default (24h) before this resolved — recompute now in case the
          // saved threshold differs.
          updateDeviceHealthBanner(devicesCache);
        })
        .catch(err => console.error(err));

      bootstrapStateFromUrl();
      syncFilterButtonsFromState();

      function renderAllWithAuthHandling() {
        // Skip while backgrounded — same reasoning as syncLive() above. The
        // visibilitychange handler below still catches this tab up
        // immediately once it becomes visible again.
        if (document.visibilityState !== "visible") return;
        renderAll().catch(err => {
          console.error(err);
          if (err && err.status === 401) {
            // The session cookie expired/was revoked after the initial check
            // (e.g. long-lived tab, or another session logged out) — route
            // back to the login screen instead of just toasting an error
            // that reappears on every subsequent poll.
            handleAuthFailureAndRetry(renderAllWithAuthHandling);
          } else {
            showToast("Could not load dashboard data", true);
          }
        });
      }
      renderAllWithAuthHandling();

      // Debounced, and ignores height-only changes: on mobile Safari/Chrome,
      // the address bar hiding/showing while scrolling fires `resize`
      // repeatedly (viewport height changes, width doesn't). Undebounced,
      // each firing re-ran the full renderAll() cascade (~10 backend
      // requests, each recomputing sessions from raw events) — a single
      // scroll gesture could trigger dozens of these. Charts are
      // width-driven (SVG viewBox), so a height-only resize needs no
      // re-render anyway.
      let resizeDebounceTimer;
      let lastRenderedWidth = window.innerWidth;
      window.addEventListener("resize", () => {
        clearTimeout(resizeDebounceTimer);
        resizeDebounceTimer = setTimeout(() => {
          if (window.innerWidth === lastRenderedWidth) return;
          lastRenderedWidth = window.innerWidth;
          renderAll().catch(() => {});
        }, 300);
      });

      // Keeps the charts/tiles from going stale on a long-lived open tab —
      // renderAll() is otherwise only triggered by user interaction. Paired
      // with a visibilitychange refresh so a tab that was backgrounded (or
      // the machine was asleep) catches up immediately on return instead of
      // waiting up to a minute.
      setInterval(renderAllWithAuthHandling, 300000);
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          renderAllWithAuthHandling();
        }
      });
    });
})();
