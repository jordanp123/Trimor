/*
 * ui.js -- the page controller. Reads the form, runs the engine (Monte Carlo in
 * a Worker), and renders results + charts. No frameworks, no innerHTML with
 * dynamic data (DOM is built with createElement), no eval. Shareable state is
 * encoded in the URL hash and strictly validated on the way back in.
 */
(function () {
  "use strict";
  const SWR = window.SWR;
  const DATA = window.SWR_DATA;
  const CAPE = window.SWR_CAPE || null;
  const money = SWR.charts.fmtMoney;
  const $ = (id) => document.getElementById(id);

  const PERSIST = [
    "initialValue", "years", "feeRate", "currentAge", "sex",
    "allocStocks", "allocBonds", "allocGold", "allocCash", "allocCorp", "allocReit", "allocSmallcap",
    "strategy", "initialSpend", "spendPercent", "withdrawFreqVal", "vpwReturn", "capeA", "capeB", "gkGuard", "gkAdjust",
    "spendFloor", "spendCeiling", "inflationMode", "fixedInflation", "taxRate",
    "adjStocks", "adjBonds", "adjGold", "adjCash", "adjCorp", "adjReit", "adjSmallcap",
    "ssCutOn", "ssCutPct", "ssCutYear", "planYear", "partnerOn", "partnerAge", "partnerSex", "longevity",
    "runMonteCarlo", "mcMethod", "mcTrials", "mcBlock", "mcBlockMin", "mcBlockMax", "mcSeed", "targetSuccess",
    "gsolveTarget",
  ];
  // The values each choice field may hold. A share link can put anything in a
  // field, and a value a dropdown doesn't offer used to leave it blank while the
  // run quietly used a fallback: strategy "x" showed no strategy, hid the
  // spending field, and ran constant-dollar on an amount nobody could see (the
  // live site headlined "100%"). applyState puts any other value back to the
  // field's default. tests/select_parity.py keeps these lists equal to the
  // <option>s in index.html. (withdrawFreqVal is the hidden input behind the
  // Annual/Monthly toggle; longevity has its own list below.)
  const SELECT_OPTIONS = {
    strategy: ["constant", "percent", "cape", "guyton", "vpw"],
    inflationMode: ["cpi", "fixed"],
    mcMethod: ["bootstrap", "varblock", "block", "parametric"],
    sex: ["male", "female", "blended"],
    partnerSex: ["female", "male", "blended"],
    withdrawFreqVal: ["annual", "monthly"],
  };
  // Return-adjustment inputs, mirroring ALLOC. Decimal offsets added to every
  // year's return for that asset class (see core.adjustReturns).
  const ADJ = {
    adjStocks: "stocks", adjBonds: "bonds", adjGold: "gold", adjCash: "cash",
    adjCorp: "corp", adjReit: "reit", adjSmallcap: "smallcap",
  };
  const ADJ_LABEL = {
    stocks: "stocks", bonds: "bonds", gold: "gold", cash: "cash",
    corp: "corporate bonds", reit: "real estate", smallcap: "small cap",
  };
  const MAX_ADJ = 5; // percentage points per year, either direction

  const ALLOC = {
    allocStocks: "stocks", allocBonds: "bonds", allocGold: "gold", allocCash: "cash",
    allocCorp: "corp", allocReit: "reit", allocSmallcap: "smallcap",
  };

  // The calendar year retirement starts is the only thing that maps the Social
  // Security cut (a calendar year) onto retirement years. It is a visible,
  // editable field (#planYear): defaulted to this year, carried in share links
  // so a link reproduces its plan, and flagged in the hint when it is earlier
  // than this year -- a stale start year lands the cut LATER than it should,
  // which is the optimistic direction, so it must never pass silently.
  const THIS_YEAR = new Date().getFullYear();
  const planYear = () => {
    const y = Math.round(num("planYear", THIS_YEAR));
    return Number.isInteger(y) && y >= 2000 && y <= 2200 ? y : THIS_YEAR;
  };
  const state = { historical: null, montecarlo: null, mode: "historical", dollar: "real", solveBasis: "historical", gsolveBasis: "historical", params: null, data: null, view: "main", loan: null, loanDone: false, compound: null, compoundDone: false, compTiming: "start" };
  let worker = null, workerOK = true;
  let owed = [];   // what the worker still has to answer, oldest first: each does that job here instead
  let mcRun = 0;   // the run that a Monte Carlo pass belongs to
  let solvePending = null, solveTimer = null;  // a Monte Carlo solver waiting for its answer
  let printPending = false, printTimer = null; // a Print click waiting on an in-flight Monte Carlo pass
  // If the Worker doesn't make progress on a solve within this window (e.g. a
  // stale cached worker without the 'solve' handler, or a worker error), run the
  // solve inline instead. Re-armed on every progress tick, so a healthy worker
  // never trips it.
  function armSolveTimer() {
    clearTimeout(solveTimer);
    solveTimer = setTimeout(() => { if (solvePending) workHere(); }, 3000);
  }

  // ---------- tiny DOM helper ----------
  function el(tag, attrs, kids) {
    const n = document.createElement(tag);
    if (attrs) for (const k in attrs) {
      if (k === "class") n.className = attrs[k];
      else if (k === "text") n.textContent = attrs[k];
      else if (k === "title") n.title = attrs[k];
      else if (k in n) n[k] = attrs[k];
      else n.setAttribute(k, attrs[k]);
    }
    if (kids) for (const c of kids) n.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    return n;
  }
  // Money inputs display thousands separators, so every numeric read strips
  // commas first. (They're type="text": a type="number" field can't show them.)
  const stripNum = (s) => String(s == null ? "" : s).replace(/,/g, "");
  const num = (id, d) => { const v = parseFloat(stripNum($(id).value)); return isFinite(v) ? v : d; };
  const clampNum = (id, d, lo, hi) => { let v = num(id, d); if (!isFinite(v)) v = d; return Math.min(hi, Math.max(lo, v)); };

  // ---------- live thousands separators for the $ inputs ----------
  const MONEY_IDS = ["initialValue", "initialSpend", "spendFloor", "spendCeiling",
                     "loanAmount", "loanExtra", "compPrincipal", "compAddition"];
  // Longest value worth putting commas into. The separator regex below backtracks
  // in proportion to the number of digits for EVERY position, so a long enough
  // string froze the page: 32,001 digits took 8.8 s per field, and a share link
  // restores four of these fields before anything is shown. Nothing this long is
  // a usable amount (validate() refuses anything over $10 trillion, 14 digits),
  // so it is left exactly as typed instead.
  const MAX_FORMAT_LEN = 40;
  function formatMoneyValue(s) {
    s = String(s == null ? "" : s);
    if (s.length > MAX_FORMAT_LEN) return s;
    if (/[eE]/.test(s)) return s; // scientific notation: leave as typed (parseFloat handles it)
    s = stripNum(s).replace(/[^0-9.]/g, "");
    if (!s) return "";
    const dot = s.indexOf(".");
    const frac = dot >= 0 ? "." + s.slice(dot + 1).replace(/\./g, "") : "";
    let int = (dot >= 0 ? s.slice(0, dot) : s).replace(/^0+(?=\d)/, "");
    int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return int + frac;
  }
  function formatMoneyInput(eln) {
    const before = eln.value;
    const after = formatMoneyValue(before);
    if (after === before) return;
    // While the user is typing, keep the caret anchored to the same DIGIT as
    // commas shuffle around it (count digits left of the caret, re-seek them).
    if (typeof eln.selectionStart === "number" && document.activeElement === eln) {
      const digitsLeft = stripNum(before.slice(0, eln.selectionStart)).replace(/[^0-9.]/g, "").length;
      eln.value = after;
      let pos = 0, seen = 0;
      while (pos < after.length && seen < digitsLeft) { if (after[pos] !== ",") seen++; pos++; }
      eln.setSelectionRange(pos, pos);
    } else {
      eln.value = after;
    }
  }
  const attachMoney = (eln) => eln.addEventListener("input", () => formatMoneyInput(eln));
  // Current CAPE the forward/Monte-Carlo path starts from: the shipped ERN "better
  // CAPE", refreshed daily by the server-side pipeline (no user input). Bounded.
  function currentCape() {
    const v = CAPE && CAPE.latest ? CAPE.latest.betterCape : 30;
    return Math.min(120, Math.max(1, v));
  }

  // ---------- reading inputs ----------
  function allocSum() {
    let s = 0;
    for (const id in ALLOC) s += num(id, 0);
    return s;
  }

  function readFlows(containerId, fixedKind) {
    const out = [];
    $(containerId).querySelectorAll(".flowrow").forEach((row) => {
      const amt = parseFloat(stripNum(row.querySelector(".f-amt").value));
      if (!isFinite(amt) || amt === 0) return;
      const start = Math.max(1, Math.round(parseFloat(row.querySelector(".f-start").value) || 1));
      const end = Math.max(start, Math.round(parseFloat(row.querySelector(".f-end").value) || start));
      const cola = row.querySelector(".f-cola").checked;
      const kindSel = row.querySelector(".f-kind");
      const kind = fixedKind || (kindSel ? kindSel.value : "expense");
      // A short user label ("SS", "roof"); read-side cap because maxlength only
      // guards typing, not programmatic/hash-restored values. Engine ignores it.
      const noteEl = row.querySelector(".f-note");
      const note = noteEl ? String(noteEl.value).slice(0, MAX_NOTE) : "";
      // Bounded like the portfolio itself: a hash-planted 1e308 income would
      // otherwise compound the balance to Infinity and render as "$InfinityB".
      // The engine knows only income/expense; tax-free income is income with
      // taxed:false, and plain adjustment Income is taxed.
      const row1 = { amount: Math.min(Math.abs(amt), MAX_PORTFOLIO), start, end, cola,
        kind: kind === "taxfree" ? "income" : kind, note };
      if (!fixedKind && kind !== "expense") { row1.taxed = kind === "income"; row1.adjKind = kind; }
      const srcSel = row.querySelector(".f-src");
      if (srcSel) {
        const src = INCOME_SOURCES.indexOf(srcSel.value) >= 0 ? srcSel.value : "ss";
        row1.src = src;
        row1.ss = src === "ss";
        row1.taxed = src !== "taxfree";
      }
      out.push(row1);
    });
    return out;
  }

  // What validate() says about the income and expense rows, or "" if they run
  // as shown. readFlows reads leniently -- it has to turn whatever is in a row
  // into something the engine can take -- and that leniency used to change what
  // a row MEANT without a word: a negative amount ran as its opposite (a
  // -$5,000 pension in a share link ran as +$5,000 of income every year), a
  // blank last year turned a recurring expense into a one-off (it ran in its
  // first year only), and a last year before the first ran just the first.
  // Those are refused here, like every other out-of-range input. A row with no
  // amount is an empty row and is ignored, as it always was; amounts beyond the
  // portfolio cap are still clamped by readFlows (only absurd values reach that).
  function flowRowsProblem() {
    const groups = [["incomeRows", "Income row ", false], ["adjustRows", "Extra expense/income row ", true]];
    for (let g = 0; g < groups.length; g++) {
      const rows = $(groups[g][0]).querySelectorAll(".flowrow");
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const raw = stripNum(row.querySelector(".f-amt").value).trim();
        if (raw === "") continue;
        const noteEl = row.querySelector(".f-note");
        const note = noteEl ? String(noteEl.value).slice(0, MAX_NOTE).trim() : "";
        const name = groups[g][1] + (i + 1) + (note ? " (" + note + ")" : "");
        const amt = parseFloat(raw);
        if (!isFinite(amt) || amt < 0)
          return name + ": the amount must be a dollar figure of 0 or more" +
            (groups[g][2] ? " (choose Expense or Income for its direction)." : ".");
        if (amt === 0) continue;
        const s = String(row.querySelector(".f-start").value).trim(), e = String(row.querySelector(".f-end").value).trim();
        const sv = Number(s), ev = Number(e);
        if (s === "" || e === "" || !Number.isInteger(sv) || !Number.isInteger(ev) || sv < 1 || ev < 1)
          return name + ": enter its first and last year as whole numbers, 1 or more.";
        if (ev < sv) return name + ": its last year (" + ev + ") is before its first (" + sv + ").";
      }
    }
    return "";
  }

  // Hardening: the URL hash is fully attacker-controlled (a crafted share link a
  // victim might open), so every value derived from it is bounded to keep memory
  // and CPU finite. There is no server, so these protect the visitor's browser.
  const MAX_FLOWS = 50;        // income/adjustment rows
  // Defined by the engine (js/montecarlo.js) and read back here, so the page,
  // the input's max attribute and the sampler cannot disagree about the limit.
  const MAX_TRIALS = SWR.mc.MAX_TRIALS;
  // Fewest trials a run may use. A share link carries both the trial count and
  // the seed, and at the old floor of 100 a link's author could try seeds until
  // a small sample happened to look good: a plan whose Monte Carlo rate is 80.4%
  // showed 93% that way. 2,000 keeps a run quick while bounding the luck that
  // can be shopped for, and the rate's margin is shown beside it (mcMargin).
  const MIN_TRIALS = 2000;
  const MAX_PORTFOLIO = 1e13;  // $10 trillion ceiling guards against overflow/Infinity
  const MAX_NOTE = 24;         // per-row note tag; also caps hash-planted strings

  // The strategies whose panel SHOWS the spending floor and ceiling. What was typed
  // there stays in its box when another strategy is chosen, and must then neither
  // steer the run (the engine would clamp Guyton's spending with it) nor be printed
  // as part of the plan.
  const hasBounds = (strategy) => ["percent", "vpw", "cape"].indexOf(strategy) >= 0;

  function buildParams() {
    const allocation = {};
    for (const id in ALLOC) allocation[ALLOC[id]] = num(id, 0) / 100;
    const strategy = $("strategy").value;
    const sp = {
      strategy,
      initial: clampNum("initialSpend", 0, 0, MAX_PORTFOLIO),
      percent: num("spendPercent", 4) / 100,
      vpwReturn: num("vpwReturn", 3.4) / 100,
      guard: num("gkGuard", 20) / 100,
      gkAdjust: num("gkAdjust", 10) / 100,
      capeA: clampNum("capeA", 1.75, 0, 50) / 100, // intercept a (decimal, ERN default 1.75%)
      capeB: clampNum("capeB", 0.5, 0, 10),         // slope b on the earnings yield
      cape0: currentCape(),                        // starting CAPE for forward mode (shipped)
    };
    if (hasBounds(strategy)) {
      const fl = parseFloat(stripNum($("spendFloor").value)); if (isFinite(fl)) sp.floor = fl;
      const cl = parseFloat(stripNum($("spendCeiling").value)); if (isFinite(cl)) sp.ceiling = cl;
    }
    // Monthly payout (T-bill cash bucket) is a percentage-strategy-only option.
    if (strategy === "percent" && $("withdrawFreqVal").value === "monthly") sp.monthly = true;
    return {
      initialValue: num("initialValue", 0),
      // Clamp to the dataset length so N can never blow up array allocations,
      // independent of validate() (defense in depth).
      years: Math.min(DATA.years.length, Math.max(1, Math.round(num("years", 30)) || 1)),
      allocation,
      feeRate: num("feeRate", 0) / 100,
      // Bounded: the engine grosses up by 1/(1-t), so t must stay well below 100%.
      taxRate: clampNum("taxRate", 0, 0, 90) / 100,
      spending: sp,
      incomes: readFlows("incomeRows", "income"),
      // Current law's automatic cut to the payable share once the retirement
      // trust fund is exhausted, mapped from a calendar year onto retirement
      // years via the plan's start year (a cut already in the past applies
      // from year 1).
      ssCut: $("ssCutOn").checked ? {
        fromYear: Math.max(1, Math.round(num("ssCutYear", 2032)) - planYear() + 1),
        factor: clampNum("ssCutPct", 78, 0, 100) / 100,
      } : null,
      adjustments: readFlows("adjustRows", null),
    };
  }

  // For fixed-inflation mode, swap in a flat CPI series (returns stay historical).
  // Non-zero return adjustments as {seriesKey: decimal}, or null if all are 0.
  // Read from the inputs every run, so a share link or a typed change applies
  // without any cached state.
  function returnAdjustments() {
    const out = {};
    let any = false;
    for (const id in ADJ) {
      const v = num(id, 0) / 100;
      if (isFinite(v) && v !== 0) { out[ADJ[id]] = v; any = true; }
    }
    return any ? out : null;
  }

  function effectiveData() {
    // Both overrides land here because every engine call site (run, the Monte
    // Carlo solve and the guardrail solve) takes its data from this function.
    const fixedInfl = $("inflationMode").value === "fixed";
    const adj = returnAdjustments();
    if (!fixedInfl && !adj) return DATA;
    let d = Object.assign({}, DATA);
    if (fixedInfl) {
      const rate = num("fixedInflation", 3) / 100;
      d.inflation = DATA.years.map(() => rate);
    }
    return SWR.core.adjustReturns(d, adj);
  }

  // A typed value that is not a number in [lo, hi]. Blank is not "out of
  // range": those fields fall back to their defaults, as they always have.
  const outOfRange = (id, lo, hi) => {
    const raw = stripNum($(id).value).trim();
    if (raw === "") return false;
    const v = parseFloat(raw);
    return !isFinite(v) || v < lo || v > hi;
  };
  // For the calculators, whose answer is only ever for the figures typed: a
  // cleared field, and a count that must be whole (years, compounding).
  const blankField = (id) => stripNum($(id).value).trim() === "";
  const wholeIn = (id, lo, hi) => {
    const raw = stripNum($(id).value).trim(), v = Number(raw);
    return raw !== "" && Number.isInteger(v) && v >= lo && v <= hi;
  };

  // withMc: check the Monte Carlo settings even if Monte Carlo is off. A solver that
  // searches with it uses them, and switches it on afterwards.
  function validate(withMc) {
    const usesMc = withMc || $("runMonteCarlo").checked;
    // RANGES. Every number here reaches the engine as typed, so one outside
    // its meaningful range is refused -- never run, never silently clamped. Run
    // as typed, a negative fee, a negative spending ceiling, a -10% withdrawal
    // rate or a 250% guardrail cut each scored "100%" on a plan that fails 4
    // cycles in 10, a 200%/-100% allocation ran as a leveraged portfolio, and
    // a tax rate outside 0-90% ran as something other than what was on screen.
    // A crafted share link can carry any of these, so this is not only typos.
    for (const id in ALLOC) {
      if (outOfRange(id, 0, 100)) return "Each asset allocation must be between 0% and 100%.";
    }
    const strat = $("strategy").value;
    // Never reached from a share link (applyState resets an unknown strategy to
    // the default), but a strategy the page has no panel for must not run.
    if (SELECT_OPTIONS.strategy.indexOf(strat) < 0) return "Choose a withdrawal strategy.";
    const RANGES = [
      // [input id, what the message calls it, min, max, unit, only checked when in use]
      ["feeRate", "Annual fees", 0, 100, "%", true],
      ["taxRate", "Tax rate", 0, 90, "%", true],
      ["spendPercent", "Total spending", 0, 100, "%", strat === "percent"],
      ["vpwReturn", "Assumed real return", -50, 50, "%", strat === "vpw"],
      ["capeA", "Base rate (a)", 0, 50, "%", strat === "cape"],
      ["capeB", "Earnings-yield weight (b)", 0, 10, "", strat === "cape"],
      ["gkGuard", "Guardrail band", 0, 100, "%", strat === "guyton"],
      ["gkAdjust", "Spending cut/raise", 0, 50, "%", strat === "guyton"],
      ["fixedInflation", "Fixed inflation", 0, 50, "%", $("inflationMode").value === "fixed"],
      ["mcBlock", "Block length", 1, MAX_STREAK, " years", usesMc && $("mcMethod").value === "block"],
    ];
    for (let k = 0; k < RANGES.length; k++) {
      const r = RANGES[k];
      if (r[5] && outOfRange(r[0], r[2], r[3]))
        return r[1] + " must be between " + r[2] + r[4] + " and " + r[3] + r[4] + ".";
    }
    // Spending amounts. A blank or unreadable spending figure used to run as
    // $0 a year -- which never fails -- so it is asked for instead.
    if (hasBounds(strat)) {
      if (outOfRange("spendFloor", 0, MAX_PORTFOLIO) || outOfRange("spendCeiling", 0, MAX_PORTFOLIO))
        return "Spending floor and ceiling must be dollar amounts of 0 or more.";
    } else {
      // Constant-dollar and Guyton-Klinger both spend this figure.
      const raw = stripNum($("initialSpend").value).trim(), v = parseFloat(raw);
      if (raw === "" || !isFinite(v) || v < 0) return "Enter your annual spending (a dollar amount, 0 or more).";
    }
    const s = allocSum();
    if (Math.abs(s - 100) > 0.5) return "Asset allocation must sum to 100% (currently " + s.toFixed(0) + "%).";
    const iv = num("initialValue", 0);
    if (!(iv > 0) || !isFinite(iv) || iv > MAX_PORTFOLIO) return "Enter a starting portfolio between $1 and $10 trillion.";
    const y = Math.round(num("years", 0));
    if (y < 1 || y > DATA.years.length) return "Retirement years must be between 1 and " + DATA.years.length + ".";
    // A floor above the ceiling is a contradiction: the engine applies the
    // floor first, so the ceiling would silently win every year and the floor
    // would never bind. Refuse to run rather than quietly invert the request.
    if (hasBounds(strat)) {
      const fl = parseFloat(stripNum($("spendFloor").value));
      const cl = parseFloat(stripNum($("spendCeiling").value));
      if (isFinite(fl) && isFinite(cl) && fl > cl)
        return "Spending floor (" + money(fl) + ") is above the ceiling (" + money(cl) + ") — swap them or clear one.";
    }
    // Same principle for the variable-block bounds: silently swapping them would
    // run a simulation the user did not ask for.
    if (usesMc && $("mcMethod").value === "varblock") {
      const lo = Math.round(num("mcBlockMin", 2)), hi = Math.round(num("mcBlockMax", 8));
      if (!(lo >= 1) || !(hi >= 1) || lo > MAX_STREAK || hi > MAX_STREAK)
        return "Streak lengths must be between 1 and " + MAX_STREAK + " years.";
      if (lo > hi)
        return "Shortest streak (" + lo + " yrs) is longer than the longest (" + hi + " yrs) — swap them.";
    }
    if ($("ssCutOn").checked) {
      const pct = parseFloat(stripNum($("ssCutPct").value)), yr = parseFloat(stripNum($("ssCutYear").value));
      if (!(pct >= 0 && pct <= 100)) return "Social Security benefits paid must be between 0% and 100% of scheduled.";
      if (!(Number.isInteger(yr) && yr >= 2000 && yr <= 2200)) return "The Social Security cut year must be a year between 2000 and 2200.";
      const py = parseFloat(stripNum($("planYear").value));
      if (!(Number.isInteger(py) && py >= 2000 && py <= 2200)) return "Retirement start must be a year between 2000 and 2200.";
    }
    // Return adjustments: refuse out-of-range rather than clamping silently,
    // so the run always matches what is on screen.
    for (const id in ADJ) {
      // stripNum first, exactly as num() does when the engine reads this
      // field: bare parseFloat("1,5") is 1 and passes validation, while
      // num() yields 15 and the run silently applied 3x the cap. The two
      // parsers have to agree or the guarantee above is not one.
      const raw = stripNum($(id).value).trim();
      if (raw === "") continue;
      const v = parseFloat(raw);
      if (!isFinite(v) || v < -MAX_ADJ || v > MAX_ADJ)
        return "Return adjustments must be between " + (-MAX_ADJ) + "% and +" + MAX_ADJ + "% per year.";
    }
    return flowRowsProblem();
  }

  // Human-readable summary of the active adjustments, e.g.
  // "stocks −0.25%/yr, bonds +0.25%/yr". Empty string when none are set.
  // One offset as text, e.g. "stocks −0.25%/yr". toFixed(2) alone would round
  // anything under 0.005 to "0.00" and the trailing-zero strip would print an
  // APPLIED haircut as "+0%/yr", so tiny offsets fall back to significant digits.
  function fmtAdj(k, v) {
    const pct = v * 100, mag = Math.abs(pct);
    const txt = mag >= 0.01 ? mag.toFixed(2).replace(/\.?0+$/, "")
      : parseFloat(mag.toPrecision(2)).toString();
    return ADJ_LABEL[k] + " " + (pct > 0 ? "+" : "−") + txt + "%/yr";
  }
  const allocOf = (k) => { for (const id in ALLOC) if (ALLOC[id] === k) return num(id, 0); return 0; };

  // Which offsets actually REACHED these results, and which did not.
  //
  // Conservative by design: an offset on an asset you hold none of changes
  // nothing, and announcing it as applied would let someone believe they had
  // stress-tested a plan they hadn't -- a pessimistic haircut on gold, say, on
  // a 75/25 stock/bond portfolio. Those are reported as having no effect.
  //
  // Cash is the one asset with a second path: the monthly withdrawal bucket is
  // held in the same 3-month T-bills, so a cash offset reaches the results
  // through the bucket even at 0% cash. That coupling is correct (it is the
  // same instrument), so it is kept -- but named, never silent.
  function adjParts() {
    const adj = returnAdjustments();
    const out = { effective: [], inert: [] };
    if (!adj) return out;
    const bucket = $("strategy").value === "percent" && $("withdrawFreqVal").value === "monthly";
    SWR.core.ASSETS.forEach((k) => {
      if (!adj[k]) return;
      const held = allocOf(k) > 0, viaBucket = k === "cash" && bucket, label = fmtAdj(k, adj[k]);
      if (held && viaBucket) out.effective.push(label + " (holdings and the monthly T-bill bucket)");
      else if (viaBucket) out.effective.push(label + " (through the monthly T-bill bucket)");
      else if (held) out.effective.push(label);
      else out.inert.push(label);
    });
    return out;
  }
  const adjAny = (a) => !!(a && (a.effective.length || a.inert.length));

  // Badge on the collapsed section + a note beside the results. An adjustment
  // changes every number on the page, so it must be visible without opening
  // the section and must survive a screenshot of the headline.
  function renderAdjNote() {
    // The snapshot from the last run -- see state.adj in run().
    const a = state.adj || { effective: [], inert: [] };
    const badge = $("adjBadge"), note = $("adjNote");
    badge.hidden = !adjAny(a);
    if (adjAny(a)) badge.textContent = "on";
    note.hidden = !adjAny(a);
    if (!adjAny(a)) return;
    let t = "";
    if (a.effective.length) {
      t = "Returns adjusted: " + a.effective.join(", ") +
        ". These results are not the historical record — they are history shifted by the offsets you set.";
    }
    if (a.inert.length) {
      const one = a.inert.length === 1;
      t += (t ? " " : "") + a.inert.join(", ") + (one ? " is" : " are") +
        " set, but this portfolio holds none of " + (one ? "it" : "them") + ", so " +
        (one ? "it has" : "they have") + " no effect" +
        (a.effective.length ? "." : " — these results are unadjusted history.");
    }
    note.textContent = t;
  }

  // ---------- dynamic income / adjustment rows ----------
  // Income row sources, in share-link code order (0, 1, 2). Never reorder:
  // links already in the wild store the index.
  const INCOME_SOURCES = ["ss", "pension", "taxfree"];

  function addFlowRow(container, kindSelectable, v) {
    v = v || {};
    const row = el("div", { class: "flowrow" });
    let first;
    if (kindSelectable) {
      // Income here is TAXED unless marked Tax-free. It used to be untaxed
      // regardless, while this section's own hint suggested "part-time work" --
      // taxable income, silently treated as tax-free, overstating success.
      // Tax-free stays one click away for the case that genuinely is (an
      // inheritance), and a new row still starts as Expense, so taxed income is
      // only ever chosen deliberately.
      first = el("select", { class: "f-kind", title: "Income is taxed at your effective rate · Tax-free: an inheritance, a gift, or an amount already after tax" }, [
        el("option", { value: "expense", text: "Expense" }),
        el("option", { value: "income", text: "Income" }),
        el("option", { value: "taxfree", text: "Tax-free" }),
      ]);
      first.value = ["income", "taxfree"].indexOf(v.kind) >= 0 ? v.kind : "expense";
    } else {
      // Source sets the tax treatment and whether the Social Security cut
      // applies. It replaces the old static "Inflow" label in the same column,
      // so the row gets no wider. Unknown or missing => Soc. Sec.: the
      // conservative default (taxed AND subject to the cut).
      first = el("select", { class: "f-src", title: "Soc. Sec.: taxed, and cut if the Social Security cut is on · Pension: taxed · Tax-free: Roth income or an amount already after tax" }, [
        el("option", { value: "ss", text: "Soc. Sec." }),
        el("option", { value: "pension", text: "Pension" }),
        el("option", { value: "taxfree", text: "Tax-free" }),
      ]);
      first.value = INCOME_SOURCES.indexOf(v.src) >= 0 ? v.src : "ss";
    }
    const amt = el("input", { class: "f-amt", type: "text", inputmode: "numeric", autocomplete: "off", placeholder: "$ / yr" });
    if (v.amount != null) amt.value = v.amount;
    attachMoney(amt);
    formatMoneyInput(amt);
    const start = el("input", { class: "f-start", type: "number", min: "1", step: "1", placeholder: "start yr" });
    start.value = v.start != null ? v.start : 1;
    const end = el("input", { class: "f-end", type: "number", min: "1", step: "1", placeholder: "end yr" });
    end.value = v.end != null ? v.end : $("years").value;
    const colaBox = el("input", { class: "f-cola", type: "checkbox" });
    colaBox.checked = v.cola !== false;
    const cola = el("label", { class: "col-cola", title: "Adjust for inflation" }, [colaBox]);
    const note = el("input", { class: "f-note", type: "text", autocomplete: "off", title: "Short label for this row (shows in the printed report)" });
    note.maxLength = MAX_NOTE;
    if (v.note) note.value = String(v.note).slice(0, MAX_NOTE);
    const rm = el("button", { class: "ghost rm", type: "button", text: "×", title: "Remove" });
    rm.addEventListener("click", () => {
      row.remove();
      if (!container.querySelector(".flowrow")) {
        const h = container.querySelector(".flowhead");
        if (h) h.remove();
      }
      syncSummaries(); // a removal fires no input event, and the fold's count must drop
    });
    [first, amt, start, end, cola, note, rm].forEach((c) => row.appendChild(c));
    ensureFlowHeader(container, kindSelectable);
    container.appendChild(row);
    return row;
  }
  // A one-time column header above the rows so "1" / "45" read as start/end year.
  function ensureFlowHeader(container, kindSelectable) {
    if (container.querySelector(".flowhead")) return;
    const labels = (kindSelectable ? ["Type"] : ["Source"]).concat(["$ / yr", "Start", "End", "COLA", "Note", ""]);
    const h = el("div", { class: "flowhead" });
    labels.forEach((t, i) => {
      const span = el("span", { class: "fh", text: t });
      if (i === 4) span.title = "Cost-of-living adjustment: grow this amount with inflation each year";
      h.appendChild(span);
    });
    container.insertBefore(h, container.firstChild);
  }
  const clearRows = (id) => { const c = $(id); while (c.firstChild) c.removeChild(c.firstChild); };

  // ---------- visibility toggles ----------
  // Read-only readout: the shipped (daily-refreshed) CAPE and the withdrawal rate
  // the current a, b imply this year -- clamped by the floor/ceiling so it never
  // disagrees with what a simulated year 1 at today's CAPE would actually spend.
  function updateCapeHint() {
    const cape = currentCape(), a = clampNum("capeA", 1.75, 0, 50), b = clampNum("capeB", 0.5, 0, 10);
    const wr = SWR.core.capeRate(a / 100, b, cape), iv = num("initialValue", 0);
    const asOf = CAPE && CAPE.latest ? CAPE.latest.date : "";
    // Provenance: the pipeline prefers ERN's own published CAPE.2 and falls back
    // to our computed ERN-method value -- say which one this build is serving.
    const src = CAPE && CAPE.latest && typeof CAPE.latest.source === "string" && CAPE.latest.source.indexOf("ERN") === 0
      ? " · from ERN’s published sheet"
      : " · computed estimate (ERN sheet unavailable)";
    let text = "Current CAPE " + cape.toFixed(1) + (asOf ? " · auto-updated, as of " + asOf : "") + src +
      " → this year’s rate ≈ " + (wr * 100).toFixed(2) + "% of balance";
    if (iv > 0) {
      let dollars = wr * iv, note = "";
      const cl = parseFloat(stripNum($("spendCeiling").value)), fl = parseFloat(stripNum($("spendFloor").value));
      if (isFinite(cl) && dollars > cl) { dollars = cl; note = " (your ceiling)"; }
      else if (isFinite(fl) && dollars < fl) { dollars = fl; note = " (your floor)"; }
      text += " ≈ " + money(Math.round(dollars)) + note;
    }
    $("capeRateNow").textContent = text;
  }

  function syncStrategy() {
    const st = $("strategy").value;
    document.querySelectorAll(".strat").forEach((e) => {
      e.classList.toggle("show", e.classList.contains("strat-" + st));
    });
    const iv = num("initialValue", 0), s = num("initialSpend", 0);
    $("spendRateHint").textContent =
      (st === "constant" || st === "guyton") && iv > 0 ? "Initial rate: " + (s / iv * 100).toFixed(2) + "% of portfolio" : "";
    updateCapeHint();
  }
  // The Social Security cut block: fields only while it's on, and a hint that
  // states the exact retirement year the cut lands in for THIS plan, so the
  // calendar-year input never hides an assumption.
  function syncSsCut() {
    const on = $("ssCutOn").checked;
    $("ssCutFields").hidden = !on;
    // Status and warnings only: the background (Trustees projection, who it
    // applies to) is static text behind the ssCutInfo toggle.
    if (!on) {
      $("ssCutHint").textContent = "Social Security rows are paid in full every year: the optimistic " +
        "choice, since current law cuts them once the retirement trust fund runs out (projected late " +
        "2032, then 78% of scheduled benefits).";
      return;
    }
    const pct = Math.round(num("ssCutPct", 78)), yr = Math.round(num("ssCutYear", 2032));
    const py = planYear(), ry = Math.max(1, yr - py + 1);
    $("ssCutHint").textContent = "This plan pays " + pct + "% of scheduled benefits from " + yr +
      " — retirement year " + ry + ", since it starts in " + py +
      " — on every Soc. Sec. row, including benefits claimed later." +
      (py < THIS_YEAR ? " Note: " + py + " is before this year, so the cut lands later in your retirement " +
        "than it would for a plan starting now — the optimistic direction. Change it to " + THIS_YEAR +
        " to plan from today." : "");
  }

  // Reflect the persisted withdrawFreqVal into the segmented buttons + hint (the
  // hidden input is the single source of truth so it round-trips in the hash).
  function syncFreq() {
    const v = $("withdrawFreqVal").value === "monthly" ? "monthly" : "annual";
    $("withdrawFreq").querySelectorAll("button").forEach((b) =>
      b.classList.toggle("seg-on", b.dataset.freq === v));
    $("withdrawFreqHint").textContent = v === "monthly"
      ? "Each January the year's withdrawal moves into a risk-free 3-month T-bill account and is drawn down monthly, earning a little interest along the way — no market risk on money you're about to spend."
      : "The whole year's withdrawal is taken up front each January.";
  }
  function updateAllocSum() {
    const s = allocSum(), e = $("allocSum");
    e.textContent = (Math.round(s * 10) / 10) + "%";
    e.classList.toggle("bad", Math.abs(s - 100) > 0.5);
  }
  const toggleFixed = () => {
    const off = $("inflationMode").value !== "fixed";
    $("fixedInflationWrap").hidden = off;
    $("fixedInflationHint").hidden = off; // the what-if caveat only applies in fixed mode
  };
  const toggleMcOptions = () => { $("mcOptions").hidden = !$("runMonteCarlo").checked; };
  const toggleMcBlock = () => {
    const m = $("mcMethod").value;
    $("mcBlockWrap").hidden = m !== "block";
    $("mcVarBlockWrap").hidden = m !== "varblock";
    // Its info toggle owns showing it; switching method may only put it away.
    if (m !== "varblock") { $("mcVarBlockHint").hidden = true; $("mcBlockInfoBtn").setAttribute("aria-expanded", "false"); }
  };

  // ---------- info toggles ----------
  // Explanations sit behind a small "i" beside their field. Warnings and live
  // status lines never do -- ssCutHint, mcTrialsCap, fixedInflationHint,
  // spendRateHint and capeRateNow stay on screen (tests/info_parity.py holds
  // that line). Wired by id, so the headless suite exercises every pair.
  const INFO = [
    ["longevityInfoBtn", "longevityInfo"], ["partnerInfoBtn", "partnerInfo"], ["taxInfoBtn", "taxInfo"],
    ["freqInfoBtn", "withdrawFreqHint"], ["capeInfoBtn", "capeInfo"], ["gsolveInfoBtn", "gsolveInfo"],
    ["incomeInfoBtn", "incomeInfo"], ["ssCutInfoBtn", "ssCutInfo"], ["adjustInfoBtn", "adjustInfo"],
    ["adjInfoBtn", "adjInfo"], ["mcBlockInfoBtn", "mcVarBlockHint"], ["seedInfoBtn", "seedInfo"],
  ];
  function wireInfo() {
    INFO.forEach(([b, h]) => $(b).addEventListener("click", () => {
      const show = $(h).hidden;
      $(h).hidden = !show;
      $(b).setAttribute("aria-expanded", String(show));
    }));
  }

  // ---------- folded sections ----------
  // A fold may hide inputs, never their effect: its summary line says what is
  // set inside it, and a fold holding a non-default value opens when the page
  // loads (a share link can set anything), so no result ever depends on a
  // setting nobody can see.
  const MORE_ASSETS = ["allocGold", "allocCash", "allocCorp", "allocReit", "allocSmallcap"];
  function syncMoreAssets() {
    $("sumMoreAssets").textContent = MORE_ASSETS.filter((id) => num(id, 0) !== 0)
      .map((id) => ADJ_LABEL[ALLOC[id]] + " " + num(id, 0) + "%").join(" · ");
  }
  // The persisted fields inside each fold. mcSeed stays out: it is re-rolled on
  // every load, so it always differs from the snapshot and says nothing.
  const FOLD_FIELDS = {
    foldIncome: ["ssCutOn", "ssCutPct", "ssCutYear", "planYear"],
    foldAssumptions: ["feeRate", "taxRate", "inflationMode", "fixedInflation", "longevity"].concat(Object.keys(ADJ)),
    foldMc: ["runMonteCarlo", "mcMethod", "mcTrials", "mcBlock", "mcBlockMin", "mcBlockMax"],
    foldSolve: ["targetSuccess"],
  };
  const flowCount = () => readFlows("incomeRows", "income").length + readFlows("adjustRows", null).length;
  const adjSet = () => Object.keys(ADJ).filter((id) => num(id, 0) !== 0);
  const round1 = (x) => Math.round(x * 10) / 10;
  // Once per page load, after any share link has been applied.
  function openFoldsWithSettings() {
    if (MORE_ASSETS.some((id) => num(id, 0) !== 0)) $("moreAssets").open = true;
    Object.keys(FOLD_FIELDS).forEach((fold) => {
      if (FOLD_FIELDS[fold].some((id) => persistVal($(id)) !== DEFAULT_STATE[id])) $(fold).open = true;
    });
    if (flowCount()) $("foldIncome").open = true;
    if (adjSet().length) $("adjBox").open = true;
  }
  // Each closed fold's one-line account of what it holds. Optimistic choices are
  // named as such, as they are in the hints inside.
  function syncSummaries() {
    syncMoreAssets();
    const nInc = readFlows("incomeRows", "income").length, nAdj = readFlows("adjustRows", null).length;
    const inc = [nInc ? nInc + (nInc === 1 ? " income" : " incomes") : "No income added",
      nAdj ? nAdj + (nAdj === 1 ? " extra expense or income" : " extra expenses or incomes") : "no extra expenses"];
    if ($("ssCutOn").checked) {
      inc.push("Social Security cut to " + Math.round(num("ssCutPct", 78)) + "% from " + Math.round(num("ssCutYear", 2032)));
      const py = planYear();
      if (py !== THIS_YEAR) inc.push("plan starts in " + py + (py < THIS_YEAR ? ", before this year (optimistic)" : ""));
    } else {
      inc.push("no Social Security cut (optimistic)");
    }
    $("sumIncome").textContent = inc.join(" · ");
    const k = longevitySetback(), adj = adjSet();
    $("sumAssumptions").textContent = [
      "Fees " + num("feeRate", 0).toFixed(2) + "%",
      "tax " + round1(num("taxRate", 0)) + "%",
      $("inflationMode").value === "fixed" ? "fixed " + round1(num("fixedInflation", 3)) + "% inflation" : "historical inflation",
      k ? "life table " + k + " years younger" : "life table as published",
      adj.length ? "returns adjusted: " + adj.map((id) => {
        const v = num(id, 0);
        return ADJ_LABEL[ADJ[id]] + " " + (v < 0 ? "−" : "+") + Math.round(Math.abs(v) * 100) / 100 + "%/yr";
      }).join(", ") : "no return adjustments",
    ].join(" · ");
    let mc = "Off";
    if ($("runMonteCarlo").checked) {
      const m = $("mcMethod").value;
      mc = "On · " + (m === "bootstrap" ? "single years (bootstrap)"
        : m === "block" ? "fixed " + Math.round(num("mcBlock", 5)) + "-year streaks"
        : m === "parametric" ? "parametric (normal)"
        : "variable streaks " + blockLo() + "–" + blockHi() + " years") +
        " · " + clampTrials().toLocaleString("en-US") + " trials";
    }
    $("sumMc").textContent = mc;
    $("sumSolve").textContent = "target " + round1(num("targetSuccess", 95)) + "% · " +
      (state.solveBasis === "montecarlo" ? "Monte Carlo" : "historical");
    // Every path that can change an input ends here (the form-level listeners,
    // row removal, the segmented controls), so this is where staleness is judged.
    syncStale();
  }

  // ---------- running ----------
  // True if it ran. Inputs that validate() refuses leave everything as it was.
  function run(ev, opts) {
    opts = opts || {};
    if (ev) ev.preventDefault();
    const err = validate();
    if (err) { msg(err, false); return false; }
    stopJobs();
    // A solver's answer is for the plan it was found for, so it goes when another plan
    // runs. (A solver that asks for this run writes its answer afterwards.)
    state.solveCheck = null;
    if (ev || opts.solver || resultsAreStale()) { $("solveResult").hidden = true; $("gsolveResult").hidden = true; }
    const params = buildParams();
    const data = effectiveData();
    state.params = params; state.data = data; state.montecarlo = null;
    state.historical = SWR.core.runHistorical(params, data);
    enableMcTab(false);
    setMode("historical");
    ybyPopulate(state.historical);
    let deferredMc = false;
    state.mcStarted = false;
    if ($("runMonteCarlo").checked) {
      if (opts.fromLink && mcWork() > LINK_MC_BUDGET) deferredMc = true;
      else { state.mcStarted = true; runMC(params, data); }
    }
    // Snapshot what actually fed this run. The note and the printed report
    // must describe the numbers on screen, not whatever is typed now:
    // Cmd/Ctrl+P fires beforeprint -> buildReport() WITHOUT re-running, so
    // reading the live inputs there could print a haircut label over
    // unadjusted figures, omit the label from adjusted ones, or even print
    // an out-of-range value validate() had just refused.
    state.adj = adjParts();
    state.runAge = Math.round(num("currentAge", 65)); // the table's Age column follows THIS run
    state.runPlanYear = planYear();                    // and the report's start year
    renderAdjNote();
    renderTrialsCap();
    updateHash();
    // What this run was run with -- see "results vs inputs".
    state.runInputs = gather();
    state.runKey = runInputsKey();
    state.runReport = reportPlanSnapshot();
    syncStale();
    msg(deferredMc
      ? "This link asks for a large Monte Carlo run (" + clampTrials().toLocaleString("en-US") +
        " trials over " + Math.round(num("years", 30)) + " years), so it wasn't started " +
        "automatically. Press Run to start it."
      : "", true);
    return true;
  }

  // Variable-block streak bounds. validate() refuses min > max outright rather
  // than swapping them, so these only defend the engine against out-of-range
  // or non-numeric input; blockHi never returns less than blockLo.
  const MAX_STREAK = 30;
  const blockLo = () => Math.max(1, Math.min(MAX_STREAK, Math.round(num("mcBlockMin", 2)) || 2));
  const blockHi = () => Math.max(blockLo(), Math.min(MAX_STREAK, Math.round(num("mcBlockMax", 8)) || 8));

  // Monte Carlo work a SHARE LINK may start on its own, in trial-years
  // (trials x retirement length). A link carries every input and opening it
  // runs immediately, so without a budget a crafted URL could force the
  // heaviest possible run on whoever clicks it -- measured at 200k trials x
  // 155 years: ~52s and 2.4GB, enough to kill a phone tab, and a dead Worker
  // falls back to the main thread. 3M trial-years is the old 50k x 60yr point
  // (~250MB measured). Only links are gated: anything the reader starts
  // themselves still runs up to the full engine limit.
  const LINK_MC_BUDGET = 3000000;
  const mcWork = () => clampTrials() * Math.max(1, Math.round(num("years", 30)));

  // The typed value exceeds what will actually run: say so, next to the input,
  // rather than silently simulating a different number than the one on screen.
  function renderTrialsCap() {
    const el = $("mcTrialsCap");
    const typed = Math.round(num("mcTrials", 10000));
    const over = isFinite(typed) && typed > MAX_TRIALS;
    const under = isFinite(typed) && typed < MIN_TRIALS;
    el.hidden = !over && !under;
    // Short on purpose -- it sits in a narrow column. It has to answer only
    // "what will actually run", with one clause on why.
    if (over) {
      el.textContent = "Capped at " + MAX_TRIALS.toLocaleString("en-US") +
        " — more trials shift the result by under 0.1 points.";
    } else if (under) {
      el.textContent = "Raised to " + MIN_TRIALS.toLocaleString("en-US") + " — fewer trials give too rough a rate.";
    }
  }

  function clampTrials() {
    let t = Math.round(num("mcTrials", 10000));
    if (!isFinite(t)) t = 10000;
    return Math.max(MIN_TRIALS, Math.min(MAX_TRIALS, t));
  }

  // Monte Carlo's rate is an estimate from a sample of trials, so its 95% margin
  // goes beside it: a rate from a small run reads as rough, including one found
  // by trying seeds until a small run happened to look good. Wilson interval,
  // which stays honest at 0% and 100% (where the textbook formula claims a
  // margin of zero). The larger side, rounded UP to a tenth of a point, so the
  // uncertainty is never understated.
  function mcMargin(rate, n) {
    if (!(n > 0) || !(rate >= 0 && rate <= 1)) return "";
    const z = 1.96, z2 = z * z, d = 1 + z2 / n;
    const center = (rate + z2 / (2 * n)) / d;
    const half = z * Math.sqrt(rate * (1 - rate) / n + z2 / (4 * n * n)) / d;
    const m = Math.max(center + half - rate, rate - (center - half)) * 100;
    return "±" + (Math.ceil(m * 10 - 1e-9) / 10).toFixed(1) + " points";
  }

  function runMC(params, data) {
    const opts = {
      method: $("mcMethod").value, trials: clampTrials(),
      block: Math.round(num("mcBlock", 5)), blockMin: blockLo(), blockMax: blockHi(),
      seed: Math.round(num("mcSeed", 12345)),
    };
    const mine = mcRun;
    showProgress(true, 0);
    ask({ type: "montecarlo", params, data, method: opts.method, trials: opts.trials, block: opts.block, blockMin: opts.blockMin, blockMax: opts.blockMax, seed: opts.seed }, () => {
      if (mine !== mcRun) return; // another run has started since
      onMC(SWR.mc.run(params, data, Object.assign({}, opts, { onProgress: (v) => showProgress(true, v) })));
    });
  }
  // Results default to the Historical view: when Monte Carlo finishes we only
  // store it and ENABLE its tab -- we don't auto-switch the view, so Historical
  // stays selected until the user clicks the Monte Carlo tab themselves.
  function onMC(s) {
    state.montecarlo = s; showProgress(false); enableMcTab(true);
    noteSolveShortfall();
    finishPrint();
  }

  // ---------- Monte Carlo jobs ----------
  // Runs and solvers work in a Worker, which does one job after the other and can't be
  // interrupted, only replaced. An answer is for the plan it was asked about and no
  // other, so a new run first ends whatever is still being worked on (stopJobs). It used
  // to be attached to the plan on screen when it arrived: a $70k plan was printed with
  // the 95.4% of the $30k plan run before it, instead of its own 29.6%.

  // Gives the Worker a job. `here` does the same job on the page, for when there is no
  // Worker (e.g. opened via file://) or it fails.
  function ask(job, here) {
    const onPage = () => {
      try { here(); } catch (e) { stopJobs(); msg("Monte Carlo error: " + e.message, false); }
    };
    const w = getWorker();
    if (w) { owed.push(onPage); w.postMessage(job); }
    else setTimeout(onPage, 12);
  }
  function getWorker() {
    if (worker || !workerOK) return worker;
    try {
      const w = worker = new Worker("js/worker.js");
      w.onmessage = (e) => {
        if (w !== worker) return; // replaced since; this answer was already on its way
        const m = e.data;
        if (m.type === "progress") { showProgress(true, m.value); if (solvePending) armSolveTimer(); return; }
        const onPage = owed.shift();
        if (m.type === "result") onMC(m.summary);
        else if (m.type === "solveResult") applySolve(m.max, takeSolve());
        else if (m.type === "gsolveResult") applyGsolve(m.result, takeSolve());
        else if (m.type === "error") onPage();
      };
      w.onerror = () => { if (w === worker) { workerOK = false; workHere(); } };
    } catch (e) { workerOK = false; worker = null; }
    return worker;
  }
  function stopWorker() {
    if (worker) worker.terminate();
    worker = null; owed = [];
  }
  // The Worker failed or has gone quiet: do what it still owed on the page. Newest
  // first, because a solver's answer starts a run, which replaces the older one.
  function workHere() {
    const jobs = owed.reverse();
    stopWorker();
    jobs.forEach((job) => job());
  }
  function stopJobs() {
    mcRun++;
    if (owed.length) stopWorker(); // the new run needn't wait for the old one either
    if (solvePending) { takeSolve(); $("gsolveResult").hidden = true; } // it may say "Solving..."
    printPending = false; clearTimeout(printTimer);
    showProgress(false);
  }
  // The solver that is waiting for its answer: it no longer is.
  function takeSolve() {
    const s = solvePending;
    solvePending = null; clearTimeout(solveTimer);
    showProgress(false);
    return s;
  }
  // The plan was edited while a solver was still searching, so its answer wouldn't fit.
  function cancelSolve() {
    const s = takeSolve();
    stopWorker();
    s.say("You changed the plan during the search, so the search was stopped. Start it again to use the new figures.", false);
  }

  // Monte Carlo solvers search on the SAME trials the run will use, up to this
  // many, so the answer they promise is the answer the re-run shows. They used
  // to search on 5,000 while the default run uses 10,000: measured over 12
  // solves, the full run then landed under the promised target in 7 (by up to
  // 0.29 points). Fewer bisection steps pay for the extra trials -- the result
  // is floored to $100 anyway, and a coarser search can only land lower.
  // Above this many trials the search is a subset of the run, and
  // noteSolveShortfall() says so if the full run comes in under the target.
  const SOLVE_TRIALS = 10000, MC_SOLVE_ITERS = 18, MC_GSOLVE_ITERS = 22;

  function solve() {
    if (solvePending) return; // a solve is already in flight
    const basis = state.solveBasis;
    const err = validate(basis === "montecarlo");
    if (err) return msg(err, false);
    const params = buildParams(), data = effectiveData();
    const target = Math.min(1, Math.max(0.01, num("targetSuccess", 100) / 100));
    if (basis !== "montecarlo") return applySolve(SWR.core.solveSpending(params, data, target), { target, basis });
    const o = {
      method: $("mcMethod").value, trials: Math.min(SOLVE_TRIALS, clampTrials()),
      block: Math.round(num("mcBlock", 5)), blockMin: blockLo(), blockMax: blockHi(),
      seed: Math.round(num("mcSeed", 12345)),
    };
    const mine = solvePending = { target, basis, key: runInputsKey(), say: msg };
    showProgress(true, 0);
    msg("Finding max spending (Monte Carlo)…", true);
    armSolveTimer();
    ask({ type: "solve", basis, params, data, target, iters: MC_SOLVE_ITERS, method: o.method, trials: o.trials, block: o.block, blockMin: o.blockMin, blockMax: o.blockMax, seed: o.seed }, () => {
      if (mine !== solvePending) return; // answered or stopped since
      const runner = (pp, dd) => SWR.mc.run(pp, dd, Object.assign({}, o, { successOnly: true }));
      applySolve(SWR.core.solveSpending(params, data, target, runner, null, MC_SOLVE_ITERS), takeSolve());
    });
  }

  // A Monte Carlo solve promises a target; the full re-run is what the reader
  // then sees. With more trials than the search used, sampling noise can leave
  // the full run a few tenths of a point short -- so say so in the solver's own
  // box, where the promise was made, rather than leave two numbers disagreeing.
  // Called when the box is written and again when the run finishes, whichever
  // comes last (the run is asynchronous in a browser, immediate in the tests).
  function noteSolveShortfall() {
    const c = state.solveCheck, s = state.montecarlo;
    if (!c || !s) return;
    state.solveCheck = null;
    if (!(s.successRate < c.target)) return;
    $(c.box).appendChild(el("p", { class: "solve-note",
      text: "The full run of " + s.total.toLocaleString("en-US") + " trials came in at " + fmtRate(s.successRate) +
        "%, just under the " + (c.target * 100).toFixed(0) + "% target: the search used the first " +
        SOLVE_TRIALS.toLocaleString("en-US") + " trials, and the rest moved it. Lower " + c.what +
        " a little and re-run, or use " + SOLVE_TRIALS.toLocaleString("en-US") + " trials or fewer for an exact match." }));
  }

  // `asked` is what the solver was asked for: its target and basis.
  function applySolve(max, asked) {
    const target = asked.target, basis = asked.basis;
    // FLOOR to the $100 grid, never round: the bisection returns the highest
    // VERIFIED-passing spending, and success only falls as spending rises --
    // rounding up (even by $50) can tip a knife-edge cycle and re-run below
    // the promised target. applyGsolve floors for the same reason.
    const spend = Math.min(MAX_PORTFOLIO, Math.floor(max / 100) * 100);
    const pctOfPort = (spend / num("initialValue", 1) * 100).toFixed(2);
    $("strategy").value = "constant";
    $("initialSpend").value = spend;
    formatMoneyInput($("initialSpend"));
    syncStrategy(); // after the writeback so the "Initial rate" hint shows the new value
    if (basis === "montecarlo") { $("runMonteCarlo").checked = true; toggleMcOptions(); }
    if (!run(null, { solver: true })) return; // re-run with the solved spending
    // Prominent answer right at the solver so it can't be missed.
    const sr = $("solveResult");
    sr.replaceChildren(
      document.createTextNode("Max spending for " + (target * 100).toFixed(0) + "% " +
        (basis === "montecarlo" ? "Monte Carlo" : "historical") + " success: "),
      el("strong", { text: money(spend) + " / yr" }),
      document.createTextNode(" (" + pctOfPort + "% of portfolio). Set as your spending plan above and re-ran — see the updated results."),
    );
    // Targeting 100% doesn't buy certainty -- it fits your whole retirement to
    // the single worst sequence in the sample (for a 30-year US plan, 1966).
    // Say so where the number appears, not only in the Help panel.
    if (target >= 0.9995) {
      sr.appendChild(el("p", { class: "solve-note",
        text: "Targeting 100% tunes your plan to the single worst stretch in the record — a handful of "
            + "genuinely independent eras, half of them reconstructed pre-1928 data. It is a stress test, "
            + "not a guarantee; 90–95% is the usual planning range." }));
    }
    sr.hidden = false;
    if (basis === "montecarlo") { state.solveCheck = { target, box: "solveResult", what: "spending" }; noteSolveShortfall(); }
  }

  // ---------- percent-of-portfolio guardrail solver ----------
  // Writes a status/answer into the box that sits under the floor/ceiling inputs.
  function gmsg(text, ok) {
    const box = $("gsolveResult");
    box.classList.toggle("err", !ok);
    box.textContent = text;
    box.hidden = false;
  }

  function gsolve() {
    if (solvePending) return; // a solve (either kind) is already in flight
    const basis = state.gsolveBasis;
    const err = validate(basis === "montecarlo");
    if (err) return msg(err, false);
    if ($("strategy").value !== "percent")
      return gmsg("Switch the withdrawal strategy to “Percentage of portfolio” to solve a guardrail.", false);
    const flRaw = stripNum($("spendFloor").value || "").trim();
    const clRaw = stripNum($("spendCeiling").value || "").trim();
    const hasFloor = flRaw !== "" && isFinite(parseFloat(flRaw));
    const hasCeil = clRaw !== "" && isFinite(parseFloat(clRaw));
    let solveFor;
    if (hasFloor && hasCeil)
      return gmsg("Clear either the floor or the ceiling above — I solve whichever you leave blank.", false);
    else if (hasFloor) solveFor = "ceiling";
    else if (hasCeil) solveFor = "floor";
    else return gmsg("Enter a floor or a ceiling above (today's $) and leave the other blank — I'll solve the blank one.", false);

    const params = buildParams(), data = effectiveData();
    const target = Math.min(1, Math.max(0.01, num("gsolveTarget", 95) / 100));
    if (basis !== "montecarlo") return applyGsolve(SWR.core.solveGuardrail(params, data, { solveFor, target }), { target, basis });
    const o = {
      method: $("mcMethod").value, trials: Math.min(SOLVE_TRIALS, clampTrials()),
      block: Math.round(num("mcBlock", 5)), blockMin: blockLo(), blockMax: blockHi(),
      seed: Math.round(num("mcSeed", 12345)),
    };
    const mine = solvePending = { target, basis, key: runInputsKey(), say: gmsg };
    showProgress(true, 0);
    gmsg("Solving the " + solveFor + " (Monte Carlo)…", true);
    armSolveTimer();
    ask({ type: "gsolve", basis, params, data,
      solveFor, target, iters: MC_GSOLVE_ITERS, method: o.method, trials: o.trials, block: o.block, blockMin: o.blockMin, blockMax: o.blockMax, seed: o.seed }, () => {
      if (mine !== solvePending) return; // answered or stopped since
      const runner = (pp, dd) => SWR.mc.run(pp, dd, Object.assign({}, o, { successOnly: true }));
      applyGsolve(SWR.core.solveGuardrail(params, data, { solveFor, target, runner, iters: MC_GSOLVE_ITERS }), takeSolve());
    });
  }

  function applyGsolve(result, asked) {
    const target = asked.target, basis = asked.basis;
    const basisLabel = basis === "montecarlo" ? "Monte Carlo" : "historical";
    const tgt = (target * 100).toFixed(0);
    const box = $("gsolveResult");

    if (!result || !result.feasible) {
      const best = result && result.bestSuccess != null ? fmtRate(result.bestSuccess) : "?";
      gmsg(result && result.reason === "floorTooHigh"
        ? "Not achievable: even capping every year at your floor, the plan only reaches " + best +
          "% success — the floor itself is too high for " + tgt + "%. Lower the floor or the target."
        : "Not achievable: even with no floor this percentage-of-portfolio plan only reaches " + best +
          "% success. Lower the target, the total spending %, or other expenses.", false);
      return;
    }

    // Feasible: write the solved bound into its input, then re-run (still percent).
    box.classList.remove("err");
    if (basis === "montecarlo") { $("runMonteCarlo").checked = true; toggleMcOptions(); }
    let lead, value = null;
    if (result.solveFor === "ceiling") {
      if (result.unbounded) {
        $("spendCeiling").value = "";
        lead = "No ceiling needed — even uncapped, your floor keeps ≥" + tgt + "% " + basisLabel + " success.";
      } else {
        // Never below the floor, which rounding down could do (floor $45,050, ceiling
        // $45,080): the run would be refused. At the floor itself the plan holds; the
        // search starts by checking that.
        value = Math.max(num("spendFloor", 0), Math.floor(result.value / 100) * 100);
        $("spendCeiling").value = value;
        formatMoneyInput($("spendCeiling"));
        lead = "Highest spending ceiling for ≥" + tgt + "% " + basisLabel + " success:";
      }
    } else { // floor
      value = result.atCap ? result.value : Math.floor(result.value / 100) * 100;
      $("spendFloor").value = value;
      formatMoneyInput($("spendFloor"));
      lead = result.atCap
        ? "Floor can rise all the way to your ceiling (constant spending) and still keep ≥" + tgt + "% " + basisLabel + " success:"
        : "Highest safe spending floor for ≥" + tgt + "% " + basisLabel + " success:";
    }
    syncStrategy();
    if (!run(null, { solver: true })) return; // re-run with the percentage strategy + the solved guardrail
    const nodes = [document.createTextNode(lead + " ")];
    if (value != null) {
      nodes.push(el("strong", { text: money(value) + " / yr" }));
      nodes.push(document.createTextNode(" — applied above and re-ran; see the updated results."));
    } else {
      nodes.push(document.createTextNode(" Cleared the ceiling and re-ran."));
    }
    box.replaceChildren.apply(box, nodes);
    box.hidden = false;
    if (basis === "montecarlo" && value != null) {
      state.solveCheck = { target, box: "gsolveResult", what: "the " + result.solveFor };
      noteSolveShortfall();
    }
  }

  // ---------- rendering ----------
  function setMode(mode) {
    if (mode === "montecarlo" && !state.montecarlo) return;
    state.mode = mode;
    $("trajMode").querySelectorAll("button").forEach((b) => b.classList.toggle("seg-on", b.dataset.mode === mode));
    render(mode === "montecarlo" ? state.montecarlo : state.historical);
    ybyRender(); // its note names which view the charts are showing
  }
  function enableMcTab(on) {
    $("trajMode").querySelector('[data-mode="montecarlo"]').disabled = !on;
  }

  // Success rates are FLOORED to one decimal, never rounded, and read "100"
  // only when nothing failed. Rounding printed "100%" over a run with failures
  // in it (4 of 10,000 trials is 99.96%) and "95.0%" beside an amber card for a
  // plan at 94.96% -- both overstating what the plan achieved. One function,
  // used by the headline, the stat card, the printed report and the solvers.
  const fmtRate = (rate) => rate >= 1 ? "100" : (Math.min(999, Math.floor(rate * 1000 + 1e-9)) / 10).toFixed(1);
  // Same rule for "share of year-one income kept": whole percent, rounded DOWN,
  // so a plan is never shown holding more of its income than it did.
  const pctDown = (share) => Math.floor(share * 100 + 1e-9);

  function statCard(k, v) { return el("div", { class: "stat" }, [el("div", { class: "k", text: k }), el("div", { class: "v", text: v })]); }
  function kv(k, v, cls) {
    const right = cls ? el("span", { class: "tag " + cls, text: v }) : document.createTextNode(v);
    return el("div", { class: "kv" }, [el("span", { class: "k", text: k }), el("span", null, [right])]);
  }
  function block(title, rows) { return el("div", { class: "detail-block" }, [el("h4", { text: title })].concat(rows)); }
  function noteBlock(title, text) { return el("div", { class: "detail-block" }, [el("h4", { text: title }), el("p", { class: "muted small", text: text })]); }

  // Strategies whose spending moves with the market, so a success rate alone
  // can hide a pay cut: they always show how far spending fell. One list, used
  // by the headline and the report.
  const VARIABLE_SPENDING = ["percent", "vpw", "cape", "guyton"];
  // The subset that, without a spending floor, CANNOT run dry: each spends a
  // share of what it still holds. Only these may take the income headline that
  // says the plan "cuts your income rather than running dry". Guyton is NOT
  // here -- it has no such guarantee and fails outright in bad sequences
  // (measured: $80k on $1M ran out in 52 of 126 cycles).
  const SELF_LIMITING = ["percent", "vpw", "cape"];

  // Strategies whose yearly draw is a function of the PLAN LENGTH, not just of
  // the balance: VPW amortizes over the years remaining, and Guyton suspends
  // its capital-preservation cut inside the final 15 years. For these, changing
  // the retirement length changes the spending RULE, not merely the period
  // being tested -- which is why success rates across lengths are only roughly
  // comparable, and why a longer plan can occasionally score slightly higher.
  // `worst`: the largest rise in success rate measured from adding ONE year to
  // a plan; `safe`: the same where both lengths score 90% or more. Measured over
  // 10-60 year lengths, five allocations, Guyton-Klinger spending of 4-8% and
  // VPW floors of $15k-$50k on $1M (points, rounded up; tests/test_core.js pins
  // the worst cases). Re-measured after the final-year fix (it had been quoted
  // as "under 2", the VPW figure alone), and again in November 2026 on data
  // read straight from Shiller's workbook: one 53-year Guyton cycle (1877) that
  // had passed on multpl's rounded figures fails on the unrounded ones, taking
  // Guyton's worst rise from 10.6 to 11.5 points, and a finer grid found a
  // 5.1-point rise among 90%+ Guyton plans that a single shared "about 3" missed.
  const LENGTH_DEPENDENT = {
    vpw: { why: "VPW sets each year's withdrawal from the years you have left", safe: 2, worst: 5 },
    guyton: { why: "Guyton-Klinger stops making its capital-preservation cut inside the final 15 years", safe: 6, worst: 12 },
  };

  // Shown only when such a strategy is selected AND failures are actually
  // reachable. A floorless VPW plan cannot run dry at all, so there is nothing
  // for a longer plan to rescue and the caveat would be crying wolf.
  //
  // What it describes is mostly the RULE, not the data: a longer plan spends
  // less each year, so start years that fail the shorter plan survive the
  // longer one outright (measured: 861 such start-year flips for VPW with a
  // floor and 2,643 for Guyton, against 182 and 71 that merely became
  // "unknown" because the data ran out). The note says so, with the measured
  // size for the selected strategy: where success is 90%+, and where plans fail often.
  function renderHorizonNote(s) {
    const note = $("horizonNote");
    const ld = s && s.mode === "historical" && s.failed > 0 && s.spending
      ? LENGTH_DEPENDENT[s.spending.strategy] : null;
    note.hidden = !ld;
    if (!ld) return;
    note.textContent = ld.why + ", so the retirement length is part of the spending rule " +
      "and not just the stretch of history being tested. Success rates at different " +
      "lengths are therefore only roughly comparable: a longer plan spends less each " +
      "year, so it can survive start years that a shorter plan fails, and can even score " +
      "higher. Measured: up to about " + ld.safe + " points where success is 90% or more, and up to about " +
      ld.worst + " points on plans that fail often. Compare plans at one length.";
  }

  // ---------- year by year ----------
  // One historical retirement in full, from core.traceHistorical: the same
  // inputs and the same simulateCycle as the backtest, so every row agrees with
  // the charts beside it to the cent. Opens on the WORST case -- the scenario a
  // plan most needs to survive is the one shown first.
  const YBY_HEAD = ["Yr", "Market yr", "Age", "Start", "Spending", "Income", "Expenses",
    "Tax", "Withdrawal", "Fees", "Return", "Inflation", "End"];
  const YBY_ROLES = ["worst", "median", "best"];
  const pct1 = (x) => (x * 100).toFixed(1) + "%";
  // Signed money: a negative withdrawal means income beat spending and the
  // surplus went back into the portfolio.
  const fmtSigned = (x) => (x < -0.5 ? "−" : "") + fmtExact(Math.abs(x));

  function ybyPopulate(s) {
    const card = $("ybyCard"), sel = $("ybyStart");
    if (!s || s.mode !== "historical" || s.insufficient || !s.representative || !s.startYears) {
      card.hidden = true; state.yby = null; return;
    }
    card.hidden = false;
    const prev = sel.value;
    const r = s.representative, yrs = state.data.years;
    const first = SWR.core.firstStartYear(state.params, state.data), last = yrs[yrs.length - 1];
    const ranOut = {};
    s.sampleSeries.forEach((c) => { if (!c.success) ranOut[c.startYear] = true; });
    const rep = el("optgroup", { label: "Representative" }, [
      // ROLE values, not years: a role re-resolves against every new run, so the
      // default "Worst case" always shows the CURRENT plan's worst. Storing the
      // year instead kept the previous plan's worst after an edit -- seen in a
      // browser: the table stayed on 1966 (ran out in year 15) while the edited
      // plan's real worst was 1973 (year 13), i.e. it understated the worst case.
      el("option", { value: "worst", text: "Worst case — " + r.worst.startYear }),
      el("option", { value: "median", text: "Median case — " + r.median.startYear }),
      el("option", { value: "best", text: "Best case — " + r.best.startYear }),
    ]);
    const every = el("optgroup", { label: "Every start year" });
    for (let y = first; y <= last; y++) {
      // "partial": history ends before this start year's plan does.
      const tag = ranOut[y] ? " (ran out)" : y > s.startYears.last ? " (partial)" : "";
      every.appendChild(el("option", { value: String(y), text: y + tag }));
    }
    sel.replaceChildren(rep, every);
    // A role stays a role (and so follows the new run); a year the reader chose
    // from the full list is kept while it still exists; otherwise the worst case.
    const yr = +prev;
    sel.value = YBY_ROLES.indexOf(prev) >= 0 ? prev
      : Number.isInteger(yr) && yr >= first && yr <= last ? String(yr) : "worst";
    ybyRender();
  }

  function ybyRender() {
    const wrap = $("ybyWrap"), note = $("ybyNote");
    if (!state.params || !state.data || $("ybyCard").hidden) return;
    const v = $("ybyStart").value, rep = state.historical && state.historical.representative;
    const sy = YBY_ROLES.indexOf(v) >= 0 && rep ? rep[v].startYear : +v;
    const tr = SWR.core.traceHistorical(state.params, state.data, sy);
    state.yby = tr;
    if (!tr || !tr.rows.length) { wrap.replaceChildren(); note.textContent = ""; return; }
    const real = state.dollar === "real";
    const age0 = state.runAge != null ? state.runAge : Math.round(num("currentAge", 65));
    let surplus = false;
    const body = tr.rows.map((row) => {
      const dS = real ? row.deflStart : 1, dE = real ? row.deflEnd : 1;
      if (row.withdrawal < -0.5) surplus = true;
      const cells = [
        String(row.year), String(tr.startYear + row.year - 1), String(age0 + row.year - 1),
        fmtExact(row.start / dS), fmtExact(row.spend / dS), fmtExact(row.income / dS),
        fmtExact(row.expense / dS), fmtExact((row.incomeTax + row.withdrawalTax) / dS),
        fmtSigned(row.withdrawal / dS), fmtExact(row.fee / dS), pct1(row.ret), pct1(row.infl),
        row.ranOut ? "ran out" : fmtExact(row.end / dE),
      ];
      return el("tr", row.ranOut ? { class: "ran-out" } : {}, cells.map((c) => el("td", { text: c })));
    });
    const table = el("table", { class: "yby-table" }, [
      el("thead", {}, [el("tr", {}, YBY_HEAD.map((h) => el("th", { text: h })))]),
      el("tbody", {}, body),
    ]);
    wrap.replaceChildren(table);

    const lastRow = tr.rows[tr.rows.length - 1], lastMarket = tr.startYear + lastRow.year - 1;
    let t = (state.mode === "montecarlo"
      ? "Historical backtest — the charts above are showing Monte Carlo, whose paths are synthetic and have no year-by-year history. "
      : "") + (real ? "Today's dollars" : "Nominal dollars") +
      ", following the Real/Nominal switch on the chart. Spending + Expenses + Tax = Income + Withdrawal in every year the portfolio covered in full. ";
    if (lastRow.ranOut) {
      const d = real ? lastRow.deflStart : 1;
      t += "The money ran out in year " + lastRow.year + " of " + tr.years + " (" + lastMarket + "): " +
        fmtExact((lastRow.shortfall + lastRow.start) / d) + " was needed and " + fmtExact(lastRow.start / d) + " was left.";
    } else if (!tr.complete) {
      t += "History ends after " + tr.observedYears + " of " + tr.years + " years (" + lastMarket +
        ") with money still left, so this start year's outcome is unknown and it is not counted in the success rate.";
    } else {
      t += lastRow.depleted
        ? "The money lasted all " + tr.years + " years: the last of it was spent in year " + lastRow.year +
          ", which completes the plan rather than failing it."
        : "The money lasted all " + tr.years + " years.";
    }
    if (surplus) t += " A negative withdrawal means income exceeded spending and the surplus was reinvested.";
    note.textContent = t;
  }

  // The CSV text for a trace: every money column in BOTH nominal and today's
  // dollars, plus the components the table folds together. Pure, so it can be
  // tested without a download. Numbers stay numbers; any text cell that a
  // spreadsheet could read as a formula (=, +, -, @, tab, CR) is defused with a
  // leading apostrophe -- there is no user text in here today, but a future
  // column must not be able to turn this into a formula-injection vector.
  // dp: decimal places for numbers -- 2 (cents) for money, more for the return
  // and inflation columns, which are fractions: rounding those to cents wrote a
  // 3.49% return as 0.03 and a 0.4% inflation year as 0.
  function csvCell(v, dp) {
    const k = Math.pow(10, dp == null ? 2 : dp);
    if (typeof v === "number") return isFinite(v) ? String(Math.round(v * k) / k) : "";
    let x = String(v);
    if (/^[=+\-@\t\r]/.test(x)) x = "'" + x;
    return /[",\r\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x;
  }

  function ybyCsvText(tr, age0) {
    const cell = csvCell;
    const money = ["start", "spend", "income", "expense", "incomeTax", "withdrawalTax", "withdrawal", "fee", "bucket"];
    const head = ["year", "market_year", "age"]
      .concat(money.map((k) => k + "_nominal"), ["end_nominal", "return", "inflation"],
              money.map((k) => k + "_real"), ["end_real", "ran_out", "portfolio_used_up"]);
    const lines = [head.map((h) => cell(h)).join(",")];
    const rate = (x) => cell(x, 6);
    tr.rows.forEach((r) => {
      // ran_out = a failure, as the engine counts it: a year (the final one
      // included) whose outflows the balance could not meet. portfolio_used_up
      // also covers VPW spending the last of it, as planned, in its final year.
      lines.push([cell(r.year), cell(tr.startYear + r.year - 1), cell(age0 + r.year - 1)]
        .concat(money.map((k) => cell(r[k])), [cell(r.end), rate(r.ret), rate(r.infl)],
                money.map((k) => cell(r[k] / r.deflStart)),
                [cell(r.end / r.deflEnd), cell(r.ranOut ? "yes" : "no"), cell(r.depleted ? "yes" : "no")])
        .join(","));
    });
    return lines.join("\r\n") + "\r\n";
  }

  function ybyDownload() {
    const tr = state.yby;
    if (!tr) return;
    const age0 = state.runAge != null ? state.runAge : Math.round(num("currentAge", 65));
    const blob = new Blob([ybyCsvText(tr, age0)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = el("a", { href: url, download: "webswr-" + tr.startYear + "-start-" + tr.years + "yr.csv" });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  // Which start years this result actually judged. Shared by the headline
  // caption and the printed report so the two can never describe the sample
  // differently. The quoted range is contiguous by construction (every start
  // with a full horizon of data); starts past it appear only if they ran dry,
  // and are named so the failures are visible rather than folded into a range.
  function cycleCoverage(s) {
    if (!s || !s.startYears) return "";
    let t = "every start from " + s.startYears.first + "–" + s.startYears.last;
    const lf = s.laterFailedStarts || [];
    if (lf.length) {
      t += ", plus " + lf.length + " later start" + (lf.length === 1 ? "" : "s") +
        " that ran out of money before the data ends" +
        (lf.length <= 5 ? " (" + lf.join(", ") + ")" : "");
    }
    if (s.indeterminate) {
      t += "; " + s.indeterminate + " later start" + (s.indeterminate === 1 ? "" : "s") +
        " can't be judged yet — still solvent where the data ends";
    }
    return t;
  }

  function render(s) {
    renderHorizonNote(s);
    if (!s || s.total === 0) {
      $("successKind").textContent = "";
      $("successBig").textContent = "—";
      $("successCard").className = "success-card";
      $("successLabel").textContent = "Not enough historical data for this allocation and length.";
      $("headStats").replaceChildren();
      $("rbdCard").hidden = true;
      $("detailBody").replaceChildren(el("p", { class: "muted",
        text: "Try a shorter retirement length, or an allocation with longer history — stocks/bonds reach back to 1871, while gold, cash, corporate bonds, real estate and small-cap begin in 1928." }));
      return;
    }
    const unit = s.mode === "montecarlo" ? "trials" : "cycles";
    // A percentage-of-portfolio, VPW or CAPE plan normally spends a share of
    // what it still holds, so its success rate is ~always 100% -- an 8%/yr plan
    // would score the same perfect green as a 4% one. For those the headline is
    // the risk that actually exists: how far the income falls.
    //
    // But "it can't run out" is NOT a safe thing to assert. A spending floor
    // forces the draw up in bad sequences and genuinely causes ruin (measured:
    // percent+$80k floor 87 failures, VPW+$60k 54, CAPE+$60k 47), and even a
    // floorless plan is exhausted by a large enough recurring expense (126/126
    // with $90k/yr). So the wording below reports what the run actually DID --
    // never a claim of impossibility -- and when cycles did fail, the success
    // rate takes back the headline because running dry outranks a pay cut.
    const floor = s.spending && s.spending.incomeFloor;
    // Guyton belongs here too. Its guardrails cut spending to protect the
    // portfolio, so with only a success rate on screen a WORSE plan can score
    // higher: found in the audit, cutting Social Security on a 60-year Guyton
    // plan raised success 94.8% -> 95.8% because the 1886 retiree was cut twice
    // more, to a leanest year of $41k instead of $50k ($445k less over their
    // life) and so never ran out. Showing the rough-case income beside the
    // rate makes that trade visible instead of reading as an improvement.
    const variable = floor && VARIABLE_SPENDING.indexOf(s.spending.strategy) >= 0;
    const selfLimiting = variable && SELF_LIMITING.indexOf(s.spending.strategy) >= 0 && s.failed === 0;
    if (selfLimiting) {
      const keep = floor.p10;                       // rough-case: 10th-percentile cycle
      // Show DOLLARS, not a second percentage. The card's slot is where people
      // expect the success rate, so a bare "97%" that actually means something
      // else reads as a contradictory success number. An income in dollars
      // cannot be confused with a rate -- and it is the figure you judge a
      // retirement by. The percentage moves into the sentence as context.
      $("successKind").textContent = "Lowest income · rough case";
      $("successBig").textContent = s.spending.leanestYear
        ? money(s.spending.leanestYear.p10) + "/yr"
        : pctDown(keep) + "%";
      // Bands calibrated against real plans rather than picked round: a pure
      // percentage plan halves its income in a bad sequence no matter how
      // modest the rate (3% -> 55%, 4% -> 48%, 5% -> 41%), so those sit in
      // amber -- a real caution, not an alarm. Red is reserved for plans that
      // genuinely collapse (8% -> 21%), and green for ones that hold their
      // income up, which in practice means setting a spending floor
      // (4% + $30k floor -> 75%). Bands any tighter would paint every sane
      // plan red, which teaches people to ignore the colour.
      $("successCard").className = "success-card " + (keep >= 0.6 ? "good" : keep >= 0.4 ? "warn" : "bad");
      let lbl = "Your leanest year in the worst 1-in-10 " + unit.replace(/s$/, "")
        + " — " + pctDown(keep) + "% of your first year"
        + (s.spending.firstYearMax <= s.spending.firstYearMin * 1.001 + 1
            ? " (" + money(s.spending.firstYear) + ")" : "") + ".";
      lbl += " No " + unit.replace(/s$/, "") + " ran out of money"
        + (s.spending.hasFloor
            // Their own floor makes ruin possible, so don't imply safety.
            ? ", but your spending floor forces the draw up in a bad sequence — a worse "
              + "run than any on record could still exhaust it."
            : "; this plan cuts your income rather than running dry.");
      $("successLabel").textContent = lbl;
    } else {
      $("successKind").textContent = "Success rate";
      $("successBig").textContent = fmtRate(s.successRate) + "%";
      $("successCard").className = "success-card " + (s.successRate >= 0.95 ? "good" : s.successRate >= 0.75 ? "warn" : "bad");
      let label = s.succeeded.toLocaleString() + " of " + s.total.toLocaleString() + " " + unit + " lasted " + s.years + " years";
      if (s.startYears) label += " · " + cycleCoverage(s);
      if (s.mode === "montecarlo") label += " · margin " + mcMargin(s.successRate, s.total) + " at 95% confidence";
      // A variable plan that DID fail carries both risks, so name the second
      // one here -- otherwise the pay cut disappears the moment ruin appears.
      if (variable) {
        // A binding floor pins the draw at its year-one level, so the ratio is
        // 100% and "it fell to 100%" would be nonsense -- in that case the
        // constant draw IS the cause of ruin, which is the useful thing to say.
        // Spending that never fell has two different causes: a floor pinning it
        // (percent/VPW/CAPE), or guardrails that didn't cut (Guyton suspends
        // its cuts in the final 15 years). Only name a floor when there is one.
        label += floor.p10 >= 0.995
          ? (s.spending.hasFloor
              ? ". Your spending floor held the draw at its year-one level while the portfolio shrank —"
                + " that is what exhausted it."
              : s.failed
                ? ". In a rough case spending never fell below its year-one level, so the shortfall"
                  + " shows up as failures rather than as cuts."
                : ". In a rough case spending never fell below its year-one level.")
          : ". Spending is variable too: in a rough case it fell to "
            + pctDown(floor.p10) + "% of year one"
            + (s.spending.hasFloor ? " — and your floor is what forced the draw up into these failures." : ".");
      }
      $("successLabel").textContent = label;
    }

    $("headStats").replaceChildren(
      statCard(s.mode === "montecarlo" ? "Trials" : "Historical cycles", s.total.toLocaleString()),
      selfLimiting
        ? statCard("Money lasted", fmtRate(s.successRate) + "%")
        : statCard("Median end (real)", money(s.endingReal.median)),
      // Whichever risk is not the headline still gets a card, so both are
      // always on screen for a variable plan.
      variable && s.spending.leanestYear
        ? (selfLimiting
            ? statCard("Typical leanest yr", money(s.spending.leanestYear.median))
            : statCard("Rough-case income", pctDown(floor.p10) + "% of yr 1"))
        : statCard("10th pct (real)", money(s.endingReal.p10)),
      statCard("Failures", String(s.failed))
    );

    const blocks = [];
    blocks.push(block("Ending portfolio · today's $", [
      kv("Minimum", money(s.endingReal.min)),
      kv("5th percentile", money(s.endingReal.p5)),
      kv("10th percentile", money(s.endingReal.p10)),
      kv("Median", money(s.endingReal.median)),
      kv("90th percentile", money(s.endingReal.p90)),
      kv("Maximum", money(s.endingReal.max)),
      kv("Average", money(s.endingReal.mean)),
    ]));
    if (s.spending && s.spending.annual) {
      const sp = s.spending, a = sp.annual;
      // The CAPE rule reads each start year's own valuation, so in a historical
      // run "first year" is a RANGE across cycles -- one cycle's number would
      // misleadingly disagree with the today's-CAPE readout under the inputs.
      const fyVaries = sp.firstYearMax > sp.firstYearMin * 1.001 + 1;
      const rows = [
        fyVaries
          ? kv("First year (by start-year CAPE)", money(sp.firstYearMin) + " – " + money(sp.firstYearMax))
          : kv("First year", money(sp.firstYear)),
        kv("Typical (median)", money(a.median)),
        kv("Range (10–90%)", money(a.p10) + " – " + money(a.p90)),
      ];
      if (sp.leanestYear) {
        const lean = sp.leanestYear;
        // For variable strategies (percent/VPW/CAPE), spending is cut in bad
        // sequences, so surface the rough-retirement low -- not just the typical
        // leanest year, which for Monte Carlo sits near the first year and hides
        // the downside. Constant/guardrail plans stay a single row.
        if (lean.p10 < lean.median * 0.98) {
          rows.push(kv("Leanest year (typical)", money(lean.median)));
          rows.push(kv("Leanest year (rough case)", money(lean.p10)));
        } else {
          rows.push(kv("Leanest year", money(lean.median)));
        }
      }
      // Percentage of portfolio with a spending floor: how many years the plan
      // spends AT the floor (the percentage alone would have paid less), as an
      // average across cycles with the standard deviation around it.
      if (sp.strategy === "percent" && sp.floorYears) {
        rows.push(kv("Years at floor (average)", sp.floorYears.mean.toFixed(1) + " of " + s.years));
        rows.push(kv("Years at floor (std. dev.)", sp.floorYears.sd.toFixed(1) + " years"));
      }
      rows.push(kv("Lifetime average", money(sp.avgMedian)));
      blocks.push(block("Annual spending · today's $", rows));
    }
    // Drawdown trough across each cycle's whole path (today's $): how low the
    // balance got, not just where it ended. Third block = top-row slot in the
    // 3-across details grid; the Worst/Median/Best case blocks shift down.
    if (s.lowestReal) {
      blocks.push(block("Lowest portfolio balance · today's $", [
        kv("Typical lowest (median)", money(s.lowestReal.median)),
        kv("Lowest", money(s.lowestReal.min)),
        kv("Lowest average", money(s.lowestReal.mean)),
      ]));
    }
    const rep = s.representative;
    const repBlock = (label, c) => {
      const rows = [];
      if (c.startYear != null) rows.push(kv("Retired in", String(c.startYear)));
      rows.push(kv("Outcome", c.success ? "Survived" : "Failed yr " + (c.failedYear + 1), c.success ? "ok" : "no"));
      // VPW ends at $0 every time: what sets these cases apart is what they paid out.
      if (VARIABLE_SPENDING.indexOf(s.spending.strategy) >= 0 && c.meanSpend != null)
        rows.push(kv("Average spending (real)", money(c.meanSpend)));
      rows.push(kv("End (real)", money(c.endValueReal)));
      rows.push(kv("End (nominal)", money(c.endValue)));
      return block(label, rows);
    };
    blocks.push(repBlock("Worst case", rep.worst));
    blocks.push(repBlock("Median case", rep.median));
    blocks.push(repBlock("Best case", rep.best));
    if (s.mode === "montecarlo" && s.sampling) {
      blocks.push(block("Monte Carlo", [
        kv("Method", s.method),
        kv("Trials", s.trials.toLocaleString()),
        kv("Mean return", (s.sampling.retMean * 100).toFixed(1) + "%"),
        kv("Return σ", (s.sampling.retStdev * 100).toFixed(1) + "%"),
        kv("Mean inflation", (s.sampling.inflMean * 100).toFixed(1) + "%"),
      ]));
    }
    if (s.startYears && s.startYears.first < 1928) {
      blocks.push(noteBlock("About 1871–1927 data",
        "Cycles starting before 1928 use returns reconstructed from Robert Shiller's annual data (stocks, bonds and inflation only). 1928 onward uses Damodaran's exact annual totals and BLS CPI-U inflation."));
    }
    $("detailBody").replaceChildren.apply($("detailBody"), blocks);

    const opts = { real: state.dollar === "real" };
    requestAnimationFrame(() => {
      SWR.charts.trajectory($("trajCanvas"), s, opts);
      SWR.charts.histogram($("histCanvas"), s);
      renderMortality(s);
    });
  }

  // Years to read the life table younger by: an actuarial "age setback". The
  // SSA period table understates how long people live -- it freezes today's
  // death rates (the 2026 Trustees cohort table gives someone turning 65 in
  // 2026 about 1.1 more years) and it is a population average, while longevity
  // climbs with income. Living longer is the conservative assumption here, so
  // the default reads the table 2 years younger, which roughly closes that
  // cohort gap at 65. Links made before this setting existed open at the
  // default and so show a longer life than they did: the correction, not a
  // regression. Only the select's own options count -- anything else, such as
  // a hostile or garbled share link, gets the default, never the raw table.
  const LONGEVITY_OPTIONS = ["0", "2", "4", "6"];
  const LONGEVITY_DEFAULT = 2;
  const longevitySetback = () => {
    const v = $("longevity").value;
    return LONGEVITY_OPTIONS.indexOf(v) >= 0 ? +v : LONGEVITY_DEFAULT;
  };

  // "Rich, broke, or dead?" — combine the simulation's failure probability with
  // SSA survival probabilities for the given age/sex. Independent of real/nominal,
  // so it re-renders cheaply when age/sex change (no re-simulation needed).
  function renderMortality(s) {
    const card = $("rbdCard");
    if (!SWR.mortality || !window.SWR_MORTALITY || !s || !s.brokeByYear || !s.brokeByYear.length) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    const age = Math.max(18, Math.min(110, Math.round(num("currentAge", 65))));
    const sex = $("sex").value;
    // For a couple the money must outlast the SECOND death, so "alive" means
    // at least one of you. Using one life here understated how long a couple's
    // money has to last (both 65: 51% chance one survives to 90, vs 24%).
    const two = $("partnerOn").checked;
    const pAge = Math.max(18, Math.min(110, Math.round(num("partnerAge", 65))));
    const pSex = $("partnerSex").value;
    // The setback shifts only which row of the table each person is read
    // from; the chart's axis and the ages quoted below stay the real ones.
    const k = longevitySetback();
    const survival = two
      ? SWR.mortality.jointSurvivalCurve(age - k, sex, pAge - k, pSex, s.years)
      : SWR.mortality.survivalCurve(age - k, sex, s.years);
    SWR.charts.richBrokeDead($("rbdCanvas"), { years: s.years, survival, brokeByYear: s.brokeByYear, startAge: age });
    const le = two ? SWR.mortality.jointLifeExpectancy(age - k, sex, pAge - k, pSex) : SWR.mortality.lifeExpectancy(age - k, sex);
    const deadByEnd = (1 - (survival[s.years] || 0)) * 100;
    $("rbdTitle").textContent = two ? "Will your money outlast you both?" : "Will your money outlast you?";
    // Say which table this is and which way it errs. A PERIOD table freezes
    // today's age-specific death rates forever; real cohorts keep benefiting
    // from mortality improvement, so it overstates dying and therefore
    // understates longevity risk -- the direction that FLATTERS a plan. This
    // caption used to call that "likely conservative", the opposite of the
    // comment above it and of the Help text; it now says which way it errs,
    // and with a setback it still never claims the result is conservative:
    // two years closes the cohort gap only for people retiring about now.
    $("rbdSub").textContent = (k ? "SSA life table read " + k + " years younger" : "SSA period life table as published") + " · " +
      (two ? "second death expected around your age " + Math.round(age + le) +
             " · " + deadByEnd.toFixed(0) + "% chance you've both died by year " + s.years
           : "life expectancy ≈ age " + Math.round(age + le) +
             " · " + deadByEnd.toFixed(0) + "% chance deceased by year " + s.years) +
      (k ? " · may still understate how long you live, especially if you're decades from retirement or your income or health is well above average"
         : " · likely optimistic: period tables ignore future gains in life expectancy and higher incomes live longer, so you may live longer than shown");
  }

  function redrawCharts() {
    const s = state.mode === "montecarlo" ? state.montecarlo : state.historical;
    if (!s || s.total === 0) return;
    SWR.charts.trajectory($("trajCanvas"), s, { real: state.dollar === "real" });
    SWR.charts.histogram($("histCanvas"), s);
    renderMortality(s);
  }

  // ---------- loan / compound / retirement view switching ----------
  function switchView(view) {
    state.view = view;
    $("viewMain").hidden = view !== "main";
    $("viewLoan").hidden = view !== "loan";
    $("viewCompound").hidden = view !== "compound";
    $("viewTabs").querySelectorAll("button").forEach((b) => b.classList.toggle("seg-on", b.dataset.view === view));
    if (view === "loan") {
      if (!state.loanDone) { runLoan(); state.loanDone = true; }
      else if (state.loan) SWR.charts.loanChart($("loanCanvas"), state.loan);
    } else if (view === "compound") {
      if (!state.compoundDone) { runCompound(); state.compoundDone = true; }
      else if (state.compound) SWR.charts.compoundChart($("compCanvas"), state.compound);
    } else {
      redrawCharts(); // canvases were hidden; refresh sizes
    }
  }

  function runLoan(ev) {
    if (ev) ev.preventDefault();
    const m = $("loanMsg");
    const principal = num("loanAmount", 0);
    const months = Math.round(num("loanTerm", 30) * 12);
    if (!(principal > 0) || !isFinite(principal) || principal > MAX_PORTFOLIO) {
      m.textContent = "Enter a loan amount between $1 and $10 trillion."; m.className = "formmsg"; return;
    }
    // A cleared field is refused rather than run as a stand-in nobody can see:
    // a cleared interest rate ran as 0%, understating the interest, and a
    // cleared term ran as 30 years.
    if (blankField("loanApr")) { m.textContent = "Enter an interest rate (0 for an interest-free loan)."; m.className = "formmsg"; return; }
    if (blankField("loanTerm")) { m.textContent = "Enter the loan's term in years."; m.className = "formmsg"; return; }
    if (!(months >= 1)) { m.textContent = "Enter a term of at least 1 month."; m.className = "formmsg"; return; }
    // The schedule clamps these itself (100 years, 0-100% APR). Refuse instead,
    // so the answer on screen is always for the loan that was typed.
    if (months > SWR.amortize.MAX_MONTHS) { m.textContent = "Enter a term of 100 years or less."; m.className = "formmsg"; return; }
    if (outOfRange("loanApr", 0, 100)) { m.textContent = "Interest rate must be between 0% and 100%."; m.className = "formmsg"; return; }
    if (outOfRange("loanExtra", 0, MAX_PORTFOLIO)) { m.textContent = "Extra principal must be a dollar amount of 0 or more."; m.className = "formmsg"; return; }
    m.textContent = "";
    state.loan = SWR.amortize.schedule({ principal, apr: num("loanApr", 0), months, extra: num("loanExtra", 0) });
    renderLoan(state.loan);
  }

  function renderLoan(sched) {
    // Exact dollars-and-cents: the payment is THE number people compare offers by.
    $("loanPayment").textContent = "$" + sched.payment.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const dur = (mo) => Math.floor(mo / 12) + "y " + (mo % 12) + "m";
    const cards = [
      statCard("Total interest", money(sched.totalInterest)),
      statCard("Total paid", money(sched.totalPaid)),
      statCard("Payoff time", dur(sched.payoffMonths)),
      sched.monthsSaved > 0 ? statCard("Time saved", dur(sched.monthsSaved)) : statCard("Loan amount", money(sched.principal)),
    ];
    $("loanStats").replaceChildren.apply($("loanStats"), cards);
    requestAnimationFrame(() => SWR.charts.loanChart($("loanCanvas"), sched));
    // Yearly breakdown.
    const years = [];
    for (const r of sched.rows) {
      const y = Math.ceil(r.month / 12);
      const e = years[y - 1] || (years[y - 1] = { year: y, interest: 0, principal: 0, balance: 0 });
      e.interest += r.interest; e.principal += r.principal; e.balance = r.balance;
    }
    const rows = years.map((y) => el("div", { class: "kv" }, [
      el("span", { class: "k", text: "Year " + y.year }),
      el("span", null, [document.createTextNode(money(y.principal) + " prin · " + money(y.interest) + " int · " + money(y.balance) + " left")]),
    ]));
    $("loanSchedule").replaceChildren(el("div", { class: "detail-block" }, [el("h4", { text: "Per year" })].concat(rows)));
  }

  // ---------- compound interest view ----------
  function runCompound(ev) {
    if (ev) ev.preventDefault();
    const m = $("compMsg");
    const principal = num("compPrincipal", 0), annual = num("compAddition", 0);
    if (!(principal >= 0) || !isFinite(principal) || principal > MAX_PORTFOLIO ||
        !(annual >= 0) || !isFinite(annual) || annual > MAX_PORTFOLIO) {
      m.textContent = "Enter a principal and annual addition between $0 and $10 trillion."; m.className = "formmsg"; return;
    }
    if (!(principal > 0 || annual > 0)) {
      m.textContent = "Enter a starting principal and/or an annual addition."; m.className = "formmsg"; return;
    }
    // Same rule as the loan: the calculator clamps these, so refuse rather than
    // show a result for a different rate, term or compounding than was typed.
    // Cleared fields are refused too (a cleared rate ran as 5%, cleared years
    // as 5), and the counts must be whole: 2.5 years used to run as 3.
    if (blankField("compRate")) { m.textContent = "Enter a growth rate (0 for none)."; m.className = "formmsg"; return; }
    if (outOfRange("compRate", 0, 100)) { m.textContent = "Rate must be between 0% and 100%."; m.className = "formmsg"; return; }
    if (!wholeIn("compYears", 1, SWR.compound.MAX_YEARS)) { m.textContent = "Years must be between 1 and " + SWR.compound.MAX_YEARS + ", in whole years."; m.className = "formmsg"; return; }
    if (!wholeIn("compTimes", 1, SWR.compound.MAX_TIMES)) { m.textContent = "Compounding must be between 1 and " + SWR.compound.MAX_TIMES + " times a year, a whole number."; m.className = "formmsg"; return; }
    m.textContent = "";
    state.compound = SWR.compound.grow({
      principal, annual,
      years: num("compYears", 5),
      rate: num("compRate", 5) / 100,
      times: num("compTimes", 1),
      timing: state.compTiming,
    });
    renderCompound(state.compound);
  }

  function renderCompound(res) {
    // Exact dollars-and-cents (not the abbreviated $1.9k form): this number gets
    // compared against other calculators, so the cents must be visible.
    $("compFv").textContent = "$" + res.fv.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const cards = [
      statCard("Total contributed", money(res.contributed)),
      statCard("Interest earned", money(res.interest)),
      statCard("Growth multiple", (res.contributed > 0 ? (res.fv / res.contributed).toFixed(2) : "—") + "×"),
      statCard("Rate", (res.rate * 100).toFixed(2) + "% · " + res.times + "×/yr"),
    ];
    $("compStats").replaceChildren.apply($("compStats"), cards);
    requestAnimationFrame(() => SWR.charts.compoundChart($("compCanvas"), res));
    const rows = res.series.slice(1).map((p, i) => {
      const prev = res.series[i];
      const interest = p.balance - prev.balance - res.annual;
      return el("div", { class: "kv" }, [
        el("span", { class: "k", text: "Year " + p.year }),
        el("span", null, [document.createTextNode(
          money(res.annual) + " added · " + money(interest) + " interest · " + money(p.balance) + " balance")]),
      ]);
    });
    $("compSchedule").replaceChildren(el("div", { class: "detail-block" }, [el("h4", { text: "Per year" })].concat(rows)));
  }

  function showProgress(on, v) {
    $("progressWrap").hidden = !on;
    if (on) $("progressBar").style.width = Math.round((v || 0) * 100) + "%";
  }
  function msg(text, ok) {
    const m = $("formMsg");
    m.textContent = text || "";
    m.className = "formmsg" + (text && ok ? " ok" : "");
  }

  // ---------- shareable URL state ----------
  // Snapshot of every PERSIST field's pristine load-time value, taken in init()
  // BEFORE the seed randomization and loadHash(). gather() omits fields still
  // at these defaults, roughly halving share links (and the report's QR code
  // density): applyState only sets ids present in the hash, and a fresh load
  // starts from exactly these defaults, so omitted === restored-to-default.
  const DEFAULT_STATE = {};
  const persistVal = (e) => (e.type === "checkbox" ? (e.checked ? 1 : 0) : stripNum(e.value));
  function snapshotDefaults() {
    PERSIST.forEach((id) => { const e = $(id); if (e) DEFAULT_STATE[id] = persistVal(e); });
  }
  function gather() {
    const o = {};
    PERSIST.forEach((id) => {
      const e = $(id); if (!e) return;
      const v = persistVal(e); // stripNum: share-links carry plain digits, not display commas
      // mcSeed is ALWAYS serialized: its "default" is randomized per load, so
      // omitting it would re-roll the seed on open and change the MC results.
      // planYear too: its default is "this year", so omitting it would re-date a
      // shared plan to whatever year the link is opened in.
      if (id !== "mcSeed" && id !== "planYear" && v === DEFAULT_STATE[id]) return;
      o[id] = v;
    });
    const inc = readFlows("incomeRows", "income").map((f) =>
      [f.amount, f.start, f.end, f.cola ? 1 : 0, f.note || "", Math.max(0, INCOME_SOURCES.indexOf(f.src))]);
    const adj = readFlows("adjustRows", null).map((f) =>
      [f.adjKind === "taxfree" ? 2 : f.kind === "income" ? 1 : 0, f.amount, f.start, f.end, f.cola ? 1 : 0, f.note || ""]);
    if (inc.length) o.inc = inc; // empty = fresh-load state; omit like defaults
    if (adj.length) o.adj = adj;
    return o;
  }
  const encodeState = (o) => btoa(encodeURIComponent(JSON.stringify(o)));
  function updateHash() {
    try { history.replaceState(null, "", "#" + encodeState(gather())); } catch (e) {}
  }

  // ---------- results vs inputs ----------
  // Results on screen belong to the inputs they were RUN with. Once an input
  // changes they describe a different plan than the form shows, and nothing
  // said so: a screenshot could pair a $70k plan with a $40k plan's 96.8%, and
  // the browser's own Print (Cmd/Ctrl+P, which cannot re-run) put exactly that
  // on paper. So the run's inputs are remembered, a note appears beside the
  // results the moment the form no longer matches them, and the printed report
  // is built from the run, never from the form.
  //
  // These fields are deliberately NOT part of that comparison: the mortality
  // inputs redraw their chart live, with no re-run, and the solver targets
  // feed the solvers, not a run.
  const NOT_RUN_INPUTS = ["currentAge", "sex", "longevity", "partnerOn", "partnerAge", "partnerSex", "targetSuccess", "gsolveTarget"];
  function runInputsKey() {
    const o = gather();
    NOT_RUN_INPUTS.forEach((id) => { delete o[id]; });
    return JSON.stringify(o);
  }
  const resultsAreStale = () => state.runKey != null && runInputsKey() !== state.runKey;
  function syncStale() {
    $("staleNote").hidden = !resultsAreStale();
    if (solvePending && runInputsKey() !== solvePending.key) cancelSolve();
  }
  // The share link for the run on screen: the run's own inputs, plus the live
  // mortality settings (whose chart is always current).
  function runShareUrl() {
    const o = Object.assign({}, state.runInputs || {}), live = gather();
    NOT_RUN_INPUTS.forEach((id) => { if (id in live) o[id] = live[id]; else delete o[id]; });
    return location.href.split("#")[0] + "#" + encodeState(o);
  }
  // A share link is untrusted JSON, so a value can be anything -- including an
  // object whose toString isn't a function, on which String() and unary +
  // THROW. That used to stop applyState partway (loadHash swallows the error):
  // the reset of invalid dropdown values below never ran, and every later
  // field and all income/expense rows were silently dropped, so a shared plan
  // could open without its pension (random hostile links hit this 14 times in
  // 100). Only plain strings, numbers and booleans are read; anything else
  // counts as absent.
  const plain = (v) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : undefined);
  const numOf = (v) => { v = plain(v); return v === undefined ? NaN : +v; };
  function applyState(o) {
    try {
      PERSIST.forEach((id) => {
        const v = id in o ? plain(o[id]) : undefined;
        if (v === undefined) return;
        const e = $(id); if (!e) return;
        if (e.type === "checkbox") e.checked = !!(+v); else e.value = String(v);
      });
      // Links made before #planYear existed carried it as `py`. A plausible
      // integer year only; anything else leaves the field at this year.
      const py = numOf(o.py);
      if (!("planYear" in o) && Number.isInteger(py) && py >= 2000 && py <= 2200) $("planYear").value = String(py);
      // Cap the row count so a hostile hash can't spawn a million DOM nodes.
      // Notes are optional trailing strings (older links lack them); anything
      // non-string from a crafted hash is dropped, and length is capped. A row
      // that isn't a list is skipped; the rows after it still load.
      const noteOf = (x) => (typeof x === "string" ? x.slice(0, MAX_NOTE) : "");
      clearRows("incomeRows");
      (Array.isArray(o.inc) ? o.inc.slice(0, MAX_FLOWS) : []).forEach((a) => {
        if (!Array.isArray(a)) return;
        addFlowRow($("incomeRows"), false, { amount: numOf(a[0]), start: numOf(a[1]), end: numOf(a[2]), cola: !!numOf(a[3]),
          kind: "income", note: noteOf(a[4]),
          // No 6th element (links older than income sources) or junk => Soc. Sec.,
          // taxed and cut: the conservative reading of an income whose type we
          // were never told. Opening an old link can therefore show a LOWER
          // success rate than it did -- that is the correction, not a regression.
          src: INCOME_SOURCES[numOf(a[5])] || "ss" });
      });
      clearRows("adjustRows");
      (Array.isArray(o.adj) ? o.adj.slice(0, MAX_FLOWS) : []).forEach((a) => {
        if (!Array.isArray(a)) return;
        // 2 = tax-free income. A legacy 1 (from before income here was taxed) reads
        // as taxed Income: the conservative reading of an income whose tax status we
        // were never told -- the same rule as an income row with no Source.
        const k = numOf(a[0]);
        addFlowRow($("adjustRows"), true, { kind: k === 2 ? "taxfree" : k === 1 ? "income" : "expense",
          amount: numOf(a[1]), start: numOf(a[2]), end: numOf(a[3]), cola: !!numOf(a[4]), note: noteOf(a[5]) });
      });
    } finally {
      // Whatever happened above, no choice field is left holding a value it
      // doesn't offer. A setback the select doesn't offer would leave it
      // showing nothing while the chart quietly used the default; show the
      // default it actually uses.
      if (LONGEVITY_OPTIONS.indexOf($("longevity").value) < 0) $("longevity").value = String(LONGEVITY_DEFAULT);
      // The same for every other choice field (see SELECT_OPTIONS): the default
      // goes back in, so what runs is what shows -- panels and spending field too.
      for (const id in SELECT_OPTIONS) {
        if (SELECT_OPTIONS[id].indexOf(String($(id).value)) < 0) $(id).value = DEFAULT_STATE[id];
      }
    }
  }
  function loadHash() {
    if (!location.hash || location.hash.length < 2) return false;
    try {
      const o = JSON.parse(decodeURIComponent(atob(location.hash.slice(1))));
      if (o && typeof o === "object") { applyState(o); return true; }
    } catch (e) { /* ignore malformed hash */ }
    return false;
  }

  // ---------- print report ----------
  // Rebuilt from scratch on every print: a light, self-contained summary of the
  // current inputs + latest results. All dynamic data lands via textContent
  // (never innerHTML), so user/hash-supplied notes stay inert. Chart canvases
  // are snapshotted to data: URIs (the CSP allows img-src data:) after a
  // temporary light-theme redraw so the printout is dark-on-white ink even if
  // the app is in dark mode; the on-screen theme is restored right after.
  const ASSET_NAMES = { stocks: "stocks", bonds: "bonds", gold: "gold", cash: "cash", corp: "corp bonds", reit: "REIT", smallcap: "small-cap" };
  const fmtExact = (x) => "$" + Math.round(x).toLocaleString("en-US");
  function rptSection(title) {
    const s = el("section", { class: "rpt-sec" });
    s.appendChild(el("h2", { text: title }));
    return s;
  }
  function rptKV(sec, k, v) {
    sec.appendChild(el("div", { class: "rpt-kv" }, [el("span", { class: "rpt-k", text: k }), el("span", { class: "rpt-v", text: v })]));
  }
  function strategyText() {
    const st = $("strategy").value;
    let t;
    if (st === "percent") {
      // "Total spending": the percentage is what the plan SPENDS. Income pays
      // part of it and tax is withdrawn on top, so it is not the withdrawal.
      t = "Total spending of " + num("spendPercent", 4) + "% of the portfolio each year, paid out " +
        ($("withdrawFreqVal").value === "monthly" ? "monthly (from a 3-mo T-bill cash bucket)" : "annually");
    } else if (st === "vpw") t = "VPW (amortization) at " + num("vpwReturn", 3.4) + "% assumed real return";
    else if (st === "cape") t = "CAPE-based: " + num("capeA", 1.75) + "% + " + num("capeB", 0.5) + " × 1/CAPE (current CAPE " + (currentCape() > 0 ? currentCape().toFixed(1) : "n/a") + ")";
    else if (st === "guyton") t = "Guyton-Klinger from " + fmtExact(num("initialSpend", 0)) + "/yr, " + num("gkGuard", 20) + "% guardrails, " + num("gkAdjust", 10) + "% cut/raise";
    else t = "Constant (inflation-adjusted): " + fmtExact(num("initialSpend", 0)) + "/yr";
    if (hasBounds(st)) {
      const fl = parseFloat(stripNum($("spendFloor").value));
      const cl = parseFloat(stripNum($("spendCeiling").value));
      if (isFinite(fl)) t += "; floor " + fmtExact(fl);
      if (isFinite(cl)) t += "; ceiling " + fmtExact(cl);
    }
    return t;
  }
  // Income rows state their source, because that decides the tax and whether
  // the Social Security cut applies; a printout must not hide either.
  const SRC_TEXT = { ss: "Social Security, taxed", pension: "pension, taxed", taxfree: "tax-free" };
  function flowText(f) {
    const lead = f.kind !== "income" ? "Expense "
      : f.src ? "Income (" + SRC_TEXT[f.src] + ") "
      : f.taxed ? "Income (taxed) " : "Income (tax-free) ";
    return lead + fmtExact(f.amount) + "/yr, years " +
      f.start + "–" + f.end + (f.cola ? ", COLA" : ", flat") + (f.note ? " — " + f.note : "");
  }
  function rptResults(rpt, label, s, isMC) {
    const sec = rptSection(label);
    rptKV(sec, "Success rate", fmtRate(s.successRate) + "% — " + s.succeeded + " of " + s.total + (isMC ? " trials" : " cycles") + " lasted the full " + s.years + " years" +
      (isMC ? " (margin " + mcMargin(s.successRate, s.total) + " at 95% confidence)" : ""));
    if (!isMC && (s.indeterminate || s.truncatedFailures)) {
      rptKV(sec, "Cycle accounting",
        s.fullCycles + " fully observed, " + s.truncatedFailures +
        " ran dry before the data ended (counted as failures), " + s.indeterminate +
        " still solvent when the data ended (not counted — outcome unknown)");
    }
    if (!isMC && s.startYears) rptKV(sec, "Cycles judged", cycleCoverage(s));
    if (!isMC && s.representative && s.representative.worst) {
      const w = s.representative.worst;
      rptKV(sec, "Worst cycle", w.startYear + (w.success ? " (survived)" : " (failed in year " + (w.failedYear + 1) + ")"));
    }
    rptKV(sec, "Ending balance, real (median)", money(s.endingReal.median));
    rptKV(sec, "Ending balance, real (10th–90th pctl)", money(s.endingReal.p10) + " – " + money(s.endingReal.p90));
    rptKV(sec, "Ending balance, real (worst)", money(s.endingReal.min));
    if (s.lowestReal) rptKV(sec, "Lowest balance along the way, real (typical / worst)", money(s.lowestReal.median) + " / " + money(s.lowestReal.min));
    const sp = s.spending;
    if (sp) {
      rptKV(sec, "First-year spending", sp.firstYearMax > sp.firstYearMin + 0.5
        ? fmtExact(sp.firstYearMin) + " – " + fmtExact(sp.firstYearMax) + " (varies by start-year valuation)"
        : fmtExact(sp.firstYear));
      if (sp.leanestYear && sp.leanestYear.p10 < sp.leanestYear.median * 0.98) {
        rptKV(sec, "Leanest year (typical / rough case)", fmtExact(sp.leanestYear.median) + " / " + fmtExact(sp.leanestYear.p10));
      }
      // For self-limiting strategies the success rate is ~always 100%, so the
      // report states the income risk in the same breath rather than letting
      // "100%" stand alone on paper.
      if (sp.incomeFloor && VARIABLE_SPENDING.indexOf(sp.strategy) >= 0) {
        rptKV(sec, "Income floor vs year one (typical / rough case)",
          pctDown(sp.incomeFloor.median) + "% / " + pctDown(sp.incomeFloor.p10) + "%"
          + (s.failed ? " — and " + s.failed + " run(s) still ran out"
             : sp.hasFloor ? " — your spending floor means ruin is possible in a worse sequence"
             : SELF_LIMITING.indexOf(sp.strategy) >= 0 ? " — this plan cuts income rather than running out"
             : " — the guardrails cut income, and this plan can still run out in a worse sequence"));
      }
      if (sp.strategy === "percent" && sp.floorYears) {
        rptKV(sec, "Years at the spending floor (average / std. dev.)",
          sp.floorYears.mean.toFixed(1) + " of " + s.years + " / " + sp.floorYears.sd.toFixed(1) + " years");
      }
      if (sp.avgMedian) rptKV(sec, "Average yearly spending (median cycle)", fmtExact(sp.avgMedian));
    }
    rpt.appendChild(sec);
  }
  // Snapshot canvases to data: URIs under a temporary light theme -- paper is
  // white regardless of the on-screen theme. `redraw` re-renders the relevant
  // canvases after each theme flip; a truthy pair[2] marks a hidden canvas to skip.
  function snapCharts(pairs, redraw) {
    const themeBefore = document.documentElement.getAttribute("data-theme");
    if (themeBefore !== "light") { document.documentElement.setAttribute("data-theme", "light"); redraw(); }
    const shots = [];
    pairs.forEach((pair) => {
      const c = $(pair[0]);
      if (!c || typeof c.toDataURL !== "function" || pair[2]) return;
      try { shots.push([pair[1], c.toDataURL("image/png")]); } catch (e) { /* unrendered: skip */ }
    });
    if (themeBefore !== "light") { document.documentElement.setAttribute("data-theme", themeBefore); redraw(); }
    return shots;
  }
  function appendShots(rpt, shots, suffix) {
    shots.forEach((pair) => {
      const fig = el("figure", { class: "rpt-fig" });
      fig.appendChild(el("figcaption", { text: pair[0] + (suffix || "") }));
      fig.appendChild(el("img", { src: pair[1], alt: pair[0] }));
      rpt.appendChild(fig);
    });
  }
  const DISCLAIMER = "Educational tool — a historical/statistical simulation, not financial advice and not a guarantee of future results.";

  // The plan as it stood when Run was pressed, in the report's own words.
  // Captured by run(), because the browser's Print cannot re-run: building
  // these rows from the live form at print time put edited inputs above the
  // results of the plan that was actually simulated.
  function reportPlanSnapshot() {
    const alloc = [];
    for (const id in ALLOC) { const v = num(id, 0); if (v > 0) alloc.push(v + "% " + ASSET_NAMES[ALLOC[id]]); }
    return {
      rows: [
        ["Starting portfolio", fmtExact(num("initialValue", 0))],
        ["Retirement length", Math.round(num("years", 30)) + " years"],
        ["Allocation", alloc.join(" · ")],
        ["Withdrawal strategy", strategyText()],
        ["Fees / effective tax rate", num("feeRate", 0) + "% / " + num("taxRate", 0) +
          "% (on withdrawals and on income marked taxed)"],
        ["Inflation", $("inflationMode").value === "fixed" ? "fixed " + num("fixedInflation", 3) + "%/yr" : "historical CPI"],
      ],
      mc: $("mcMethod").value + ", " + clampTrials().toLocaleString("en-US") + " trials" +
        ($("mcMethod").value === "block" ? ", block " + Math.round(num("mcBlock", 5))
         : $("mcMethod").value === "varblock" ? ", streaks " + blockLo() + "–" + blockHi() + " yrs"
         : "") + ", seed " + Math.round(num("mcSeed", 0)),
      flows: readFlows("incomeRows", "income").concat(readFlows("adjustRows", null)).map(flowText),
    };
  }

  function buildSimReport() {
    const active = state.mode === "montecarlo" ? state.montecarlo : state.historical;
    const snap = state.runReport;
    if (!active || !active.total || !snap) return false;
    const rpt = $("report");

    const shots = snapCharts([
      ["trajCanvas", "Portfolio balance over time"],
      ["histCanvas", "Ending balance distribution (real, log scale)"],
      ["rbdCanvas", "Rich, broke or dead", $("rbdCard").hidden],
    ], redrawCharts);

    rpt.replaceChildren();
    rpt.appendChild(el("h1", { text: "WebSWR — retirement simulation report" }));
    rpt.appendChild(el("p", { class: "rpt-sub", text: "Generated " + new Date().toLocaleString() + " · showing the " + (state.mode === "montecarlo" ? "Monte Carlo" : "historical backtest") + " view" }));

    // Edited since the run: say so before anything else, so the reader knows
    // the page describes the simulation as it was run, not the form as it is.
    if (resultsAreStale()) {
      rpt.appendChild(el("p", { class: "rpt-stale",
        text: "Inputs were changed after this simulation was run. This report shows the simulation as it was run — " +
          "the changes are not in it. Press Run simulation, then print again, to include them." }));
    }

    const plan = rptSection("Plan");
    snap.rows.forEach((r) => rptKV(plan, r[0], r[1]));
    // The mortality settings are read live: their chart redraws on every
    // change without a re-run, so the live values ARE what the chart shows.
    rptKV(plan, "Age / sex (for mortality overlay)", Math.round(num("currentAge", 65)) + " / " + $("sex").value +
      ($("partnerOn").checked ? "; partner " + Math.round(num("partnerAge", 65)) + " / " + $("partnerSex").value +
        " (money must last to the second death)" : "") +
      (longevitySetback() ? "; life table read " + longevitySetback() + " years younger" : "; SSA life table as published"));
    // From the params of the run being printed, not the live inputs: Cmd/Ctrl+P
    // rebuilds this without re-running.
    const sc = state.params && state.params.ssCut;
    rptKV(plan, "Social Security", sc
      ? "cut to " + Math.round(sc.factor * 100) + "% of scheduled from retirement year " + sc.fromYear +
        " (retirement starts " + state.runPlanYear + ") — current law, 2026 Trustees Report"
      : "paid in full every year (assumes Congress closes the funding gap — the optimistic case)");
    const adjS = state.adj || { effective: [], inert: [] };
    if (adjS.effective.length) rptKV(plan, "Return adjustments", adjS.effective.join(", ") +
      " — results are history shifted by these offsets, not the historical record");
    if (adjS.inert.length) rptKV(plan, "Adjustments with no effect", adjS.inert.join(", ") +
      " — set, but this portfolio holds none of them");
    if (state.montecarlo) rptKV(plan, "Monte Carlo settings", snap.mc);
    rpt.appendChild(plan);

    const flows = rptSection("Income & adjustments");
    if (!snap.flows.length) flows.appendChild(el("p", { class: "rpt-none", text: "None" }));
    snap.flows.forEach((t) => flows.appendChild(el("p", { class: "rpt-flow", text: t })));
    rpt.appendChild(flows);

    if (state.historical && state.historical.total) {
      rptResults(rpt, "Results — historical backtest", state.historical, false);
    }
    if (state.montecarlo && state.montecarlo.total) {
      rptResults(rpt, "Results — Monte Carlo (" + state.montecarlo.method + ")", state.montecarlo, true);
    }

    appendShots(rpt, shots, " — " + (state.mode === "montecarlo" ? "Monte Carlo" : "historical") + " view, " + (state.dollar === "real" ? "real" : "nominal") + " dollars");

    const foot = rptSection("About this report");
    // The share URL itself is useless on paper (hundreds of characters), so it
    // ships as a QR code instead: scan to reopen this exact simulation. The
    // encoder treats the URL as opaque bytes (write-only; no parsing, no DOM
    // sinks) and gives up gracefully (null) past QR capacity -- the text
    // fallback below always states that the inputs are reproducible by hand.
    // It encodes the RUN's inputs (runShareUrl), so scanning it reopens the
    // simulation on this page even if the form was edited afterwards.
    const qrURI = SWR.qr ? SWR.qr.dataURL(runShareUrl(), 4) : null;
    if (qrURI) {
      const qfig = el("figure", { class: "rpt-qr" });
      qfig.appendChild(el("img", { src: qrURI, alt: "QR code of the share link for this simulation" }));
      // The QR encodes the whole share link, i.e. every figure on this page.
      // Printing makes that portable in a way a browser URL is not, so the
      // caption has to say so -- the on-screen Copy-link button already warns.
      qfig.appendChild(el("figcaption", { text: "Scan to reopen this simulation with every input restored. "
        + "Note: this code contains your portfolio, spending and income figures — treat this page as you "
        + "would any financial statement." }));
      foot.appendChild(qfig);
    }
    foot.appendChild(el("p", { class: "rpt-vintage", text: "All inputs needed to reproduce this simulation, including the Monte Carlo seed, are listed above." }));
    let vintage = "Market data " + DATA.meta.firstYear + "–" + DATA.meta.lastYear + ", generated " + DATA.meta.generated;
    if (CAPE && CAPE.latest) vintage += " · CAPE as of " + CAPE.latest.date;
    foot.appendChild(el("p", { class: "rpt-vintage", text: vintage }));
    // A printout must not hide what the page says: an overdue refresh goes on paper too.
    if (state.refreshProblem) foot.appendChild(el("p", { class: "rpt-vintage", text: state.refreshProblem }));
    foot.appendChild(el("p", { class: "rpt-disclaimer", text: DISCLAIMER }));
    rpt.appendChild(foot);
    return true;
  }

  function buildLoanReport() {
    runLoan(); // synchronous: recompute from the CURRENT inputs (keeps last-good on invalid)
    const s = state.loan;
    if (!s) return false;
    const rpt = $("report");
    const shots = snapCharts([["loanCanvas", "Balance and cumulative interest over the term"]],
      () => SWR.charts.loanChart($("loanCanvas"), s));
    rpt.replaceChildren();
    rpt.appendChild(el("h1", { text: "WebSWR — loan amortization report" }));
    rpt.appendChild(el("p", { class: "rpt-sub", text: "Generated " + new Date().toLocaleString() }));
    const plan = rptSection("Loan");
    rptKV(plan, "Amount", fmtExact(num("loanAmount", 0)));
    rptKV(plan, "Interest rate (APR)", num("loanApr", 0) + "%");
    rptKV(plan, "Term", num("loanTerm", 30) + " years");
    const extra = num("loanExtra", 0);
    if (extra > 0) rptKV(plan, "Extra payment / month", fmtExact(extra));
    rpt.appendChild(plan);
    const res = rptSection("Results");
    const dur = (mo) => Math.floor(mo / 12) + "y " + (mo % 12) + "m";
    rptKV(res, "Monthly payment", "$" + s.payment.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    rptKV(res, "Total interest", fmtExact(s.totalInterest));
    rptKV(res, "Total paid", fmtExact(s.totalPaid));
    rptKV(res, "Payoff time", dur(s.payoffMonths));
    if (s.monthsSaved > 0) rptKV(res, "Time saved by extra payments", dur(s.monthsSaved));
    rpt.appendChild(res);
    appendShots(rpt, shots);
    const sched = rptSection("Yearly schedule");
    const years = [];
    for (const r of s.rows) {
      const y = Math.ceil(r.month / 12);
      const e = years[y - 1] || (years[y - 1] = { year: y, interest: 0, principal: 0, balance: 0 });
      e.interest += r.interest; e.principal += r.principal; e.balance = r.balance;
    }
    years.forEach((y) => rptKV(sched, "Year " + y.year,
      money(y.principal) + " principal · " + money(y.interest) + " interest · " + money(y.balance) + " left"));
    rpt.appendChild(sched);
    const foot = rptSection("About this report");
    foot.appendChild(el("p", { class: "rpt-disclaimer", text: DISCLAIMER }));
    rpt.appendChild(foot);
    return true;
  }

  function buildCompoundReport() {
    runCompound(); // synchronous: recompute from the CURRENT inputs
    const s = state.compound;
    if (!s) return false;
    const rpt = $("report");
    const shots = snapCharts([["compCanvas", "Balance vs contributions over time"]],
      () => SWR.charts.compoundChart($("compCanvas"), s));
    rpt.replaceChildren();
    rpt.appendChild(el("h1", { text: "WebSWR — compound interest report" }));
    rpt.appendChild(el("p", { class: "rpt-sub", text: "Generated " + new Date().toLocaleString() }));
    const plan = rptSection("Inputs");
    rptKV(plan, "Starting principal", fmtExact(num("compPrincipal", 0)));
    rptKV(plan, "Annual addition", fmtExact(num("compAddition", 0)) + " (" + (state.compTiming === "start" ? "start" : "end") + " of period)");
    rptKV(plan, "Rate / compounding", num("compRate", 5) + "%, " + Math.round(num("compTimes", 1)) + "× per year");
    rptKV(plan, "Years", Math.round(num("compYears", 5)));
    rpt.appendChild(plan);
    const res = rptSection("Results");
    rptKV(res, "Future value", "$" + s.fv.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
    rptKV(res, "Total contributed", fmtExact(s.contributed));
    rptKV(res, "Interest earned", fmtExact(s.interest));
    rpt.appendChild(res);
    appendShots(rpt, shots);
    const sched = rptSection("Yearly balances");
    s.series.forEach((pt, i) => { if (i > 0) rptKV(sched, "Year " + i, fmtExact(pt.balance)); });
    rpt.appendChild(sched);
    const foot = rptSection("About this report");
    foot.appendChild(el("p", { class: "rpt-disclaimer", text: DISCLAIMER }));
    rpt.appendChild(foot);
    return true;
  }

  // Cmd/Ctrl+P (and the print button) produce the report for whatever view the
  // user is looking at. Loan and compound recompute synchronously first, so
  // they can never print numbers that are stale against the visible inputs.
  function buildReport() {
    if (state.view === "loan") return buildLoanReport();
    if (state.view === "compound") return buildCompoundReport();
    return buildSimReport();
  }

  // The Print button re-runs the simulation first so the report always matches
  // the inputs on screen. The historical pass is synchronous; when Monte Carlo
  // is enabled we wait for the worker round-trip and print the moment it lands
  // (with a 15s fallback that prints the historical results alone).
  function printReport() {
    if (state.view !== "main") { if (buildReport()) window.print(); return; }
    if (!run()) return; // fresh results for the current inputs
    if ($("runMonteCarlo").checked && !state.montecarlo) {
      printPending = true;
      printTimer = setTimeout(finishPrint, 15000);
    } else if (buildSimReport()) {
      window.print();
    } else {
      msg("Run a simulation first — there are no results to report.", false);
    }
  }

  function finishPrint() {
    if (!printPending) return;
    printPending = false; clearTimeout(printTimer);
    if (buildSimReport()) window.print();
  }

  // ---------- data health ----------
  // The pipeline's cross-checks ship inside the data (DATA.meta.validation), and
  // the CAPE build records whether it used ERN's published sheet or fell back to
  // its own computation. Anything less than fully verified is stated on the page:
  // a validation that only ever reaches a server log is one nobody acts on.
  // ---------- stall warning ----------
  // The server refreshes the data and redeploys every night. When that job stops
  // -- a source goes away, a check refuses a download, a commit is refused --
  // the site keeps serving its last good build, and nothing used to say so:
  // multpl.com's closure stopped every refresh for a week before anyone noticed.
  // The page can't ask the server (it fetches nothing, by design), but it knows
  // the date its data was generated and today's date. Past REFRESH_OVERDUE_DAYS
  // it says so -- beside the headline (#refreshNote), in the data box, and in the
  // printed report -- to the reader and to whoever runs this copy. Three days
  // tolerates a missed run or two (a reboot, a source down for a night) and still
  // catches a real stall within the week. A copy that never had the nightly job,
  // such as a local checkout, is just as out of date and says so just the same.
  const REFRESH_OVERDUE_DAYS = 3;
  function refreshProblem(now) {
    const g = DATA && DATA.meta && DATA.meta.generated;
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(g == null ? "" : g));
    const gen = m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
    if (!gen || gen.getMonth() !== +m[2] - 1 || gen.getDate() !== +m[3])
      return "This copy's data carries no readable refresh date, so how current it is can't be checked.";
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const days = Math.round((today - gen) / 86400000); // round: a DST change shifts midnight by an hour
    if (!(days > REFRESH_OVERDUE_DAYS)) return "";
    return "This copy was last refreshed on " + g + ", " + days + " days ago, though it normally refreshes " +
      "every night: its automatic update has probably stopped. The current CAPE may be out of date, and a " +
      "newly published year of returns may be missing; results for the years it covers are unaffected.";
  }

  // `now` is for the tests; the page always uses the real clock.
  function renderDataHealth(now) {
    const box = $("dataWarning");
    if (!box) return;
    const problems = [];
    const overdue = refreshProblem(now instanceof Date && isFinite(now) ? now : new Date());
    state.refreshProblem = overdue;    // the printed report states it too
    const note = $("refreshNote");
    if (note) { note.textContent = overdue; note.hidden = !overdue; }
    if (overdue) problems.push(overdue); // first: it qualifies everything below it
    const checks = (DATA && DATA.meta && DATA.meta.validation) || [];
    for (let i = 0; i < checks.length; i++) {
      const c = checks[i];
      if (c && c.status && c.status !== "ok") problems.push(c.detail || c.name);
    }
    // CAPE: a "computed" source means ERN's sheet was unreachable/stale/divergent.
    if (CAPE && CAPE.latest && CAPE.latest.source && CAPE.latest.source.indexOf("ERN") !== 0) {
      problems.push("The current CAPE is this tool's own estimate — the published source it "
        + "normally cross-checks against was unavailable. Only the CAPE-based strategy uses it.");
    }
    if (!problems.length) { box.hidden = true; box.replaceChildren(); return; }
    const kids = [el("strong", { text: "Data check: " }),
      document.createTextNode(problems.length === 1
        ? "one of this build's data checks did not pass."
        : problems.length + " of this build's data checks did not pass.")];
    const ul = el("ul");
    problems.forEach((t) => ul.appendChild(el("li", { text: t })));
    kids.push(ul);
    kids.push(el("p", { class: "small", text:
      "Simulations still run normally — this is about how well the underlying data was verified "
      + "on " + ((DATA.meta && DATA.meta.generated) || "this build") + ", not about the maths." }));
    box.replaceChildren.apply(box, kids);
    box.hidden = false;
  }

  // ---------- facts that follow the data ----------
  // The Help text quotes the data's span, the start years a 30-year plan is
  // tested from, and how many such cycles there are. Those change every January
  // when a new year of returns is published, so the page fills them in from the
  // dataset it is actually running on rather than from numbers typed into the
  // HTML (which stay as the fallback, and are checked against the data in tests).
  function fillDataFacts() {
    const y0 = DATA.years[0], y1 = DATA.years[DATA.years.length - 1];
    $("factSpan").textContent = y0 + "–" + y1;
    $("factStarts30").textContent = y0 + ", " + (y0 + 1) + ", … " + (y1 - 29);
    $("factCycles30").textContent = String(y1 - 29 - y0 + 1);
  }

  // ---------- deployment stamp ----------
  // Which build is this? The daily update regenerates the market data and
  // rebuilds the image in the same run, so the data's generation date is also
  // the deployment's date -- exactly what a bug report needs in order to say
  // whether it came from a current or a stale instance. (A build made without
  // re-running the pipeline shows the committed data's date, which is still the
  // truth about what that build contains.) The tooltip carries the detail.
  function stampBuild() {
    const el0 = $("buildStamp");
    if (!el0 || !DATA || !DATA.meta) return;
    el0.textContent = "Updated " + DATA.meta.generated;
    let tip = "Market data " + DATA.meta.firstYear + "–" + DATA.meta.lastYear +
      ", generated " + DATA.meta.generated;
    if (CAPE && CAPE.latest && CAPE.latest.date) tip += " · CAPE as of " + CAPE.latest.date;
    tip += ". Regenerated by the daily update, so this is also when this copy of the site was built.";
    el0.title = tip;
  }

  // ---------- theme ----------
  function setTheme(t) {
    document.documentElement.setAttribute("data-theme", t);
    try { localStorage.setItem("swr-theme", t); } catch (e) {}
    redrawCharts();
  }

  // ---------- wiring ----------
  function wire() {
    $("inputs").addEventListener("submit", run);
    // Every field's input/change bubbles to the form, so one pair of listeners
    // keeps every fold's summary current, including rows added later.
    $("inputs").addEventListener("input", syncSummaries);
    $("inputs").addEventListener("change", syncSummaries);
    wireInfo();
    $("strategy").addEventListener("change", syncStrategy);
    $("initialValue").addEventListener("input", syncStrategy);
    $("initialSpend").addEventListener("input", syncStrategy);
    ["capeA", "capeB", "spendFloor", "spendCeiling"].forEach((id) => $(id).addEventListener("input", updateCapeHint));
    // The badge tracks the inputs immediately; the note beside the results
    // waits for a re-run, because until then the results are unadjusted.
    Object.keys(ADJ).forEach((id) => $(id).addEventListener("input", () => {
      const any = adjAny(adjParts());
      $("adjBadge").hidden = !any;
      if (any) $("adjBadge").textContent = "on";
    }));
    // One source of truth for the limit: the engine defines it, the input's
    // max advertises it, and the hint explains it when exceeded.
    $("mcTrials").max = String(MAX_TRIALS);
    $("mcTrials").min = String(MIN_TRIALS);
    $("mcTrials").addEventListener("input", renderTrialsCap);
    renderTrialsCap();
    $("ybyStart").addEventListener("change", ybyRender);
    $("ybyCsv").addEventListener("click", ybyDownload);
    ["ssCutOn", "ssCutPct", "ssCutYear", "planYear"].forEach((id) =>
      $(id).addEventListener(id === "ssCutOn" ? "change" : "input", syncSsCut));
    MONEY_IDS.forEach((id) => attachMoney($(id)));
    Object.keys(ALLOC).forEach((id) => $(id).addEventListener("input", () => { updateAllocSum(); syncMoreAssets(); }));
    $("inflationMode").addEventListener("change", toggleFixed);
    $("runMonteCarlo").addEventListener("change", toggleMcOptions);
    $("mcMethod").addEventListener("change", toggleMcBlock);
    const reRbd = () => {
      const s = state.mode === "montecarlo" ? state.montecarlo : state.historical;
      if (s && s.total) { renderMortality(s); updateHash(); }
    };
    $("currentAge").addEventListener("input", reRbd);
    $("sex").addEventListener("change", reRbd);
    $("longevity").addEventListener("change", reRbd);
    // The partner settings too. They used to wait for the next run, so ticking
    // "Plan for two" left the single-life chart -- the LESS cautious picture --
    // on screen under a box that said the plan was for two.
    $("partnerOn").addEventListener("change", () => { $("partnerFields").hidden = !$("partnerOn").checked; reRbd(); });
    $("partnerAge").addEventListener("input", reRbd);
    $("partnerSex").addEventListener("change", reRbd);
    $("addIncome").addEventListener("click", () => addFlowRow($("incomeRows"), false, {}));
    $("addAdjust").addEventListener("click", () => addFlowRow($("adjustRows"), true, {}));
    $("withdrawFreq").querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", () => { $("withdrawFreqVal").value = b.dataset.freq; syncFreq(); syncStale(); }));
    $("solveBtn").addEventListener("click", solve);
    $("gsolveBtn").addEventListener("click", gsolve);
    $("gsolveBasis").querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", () => {
        state.gsolveBasis = b.dataset.basis;
        $("gsolveBasis").querySelectorAll("button").forEach((x) => x.classList.toggle("seg-on", x === b));
      }));
    $("resetBtn").addEventListener("click", () => { history.replaceState(null, "", location.pathname); location.reload(); });
    // A share link opened in a tab that already shows this page changes only what
    // follows the "#", so the browser loads nothing and the old plan stayed on screen
    // under the new link. Load the page afresh, as a new tab does: a link leaves out
    // every field that is at its default, and the form would keep its own values there.
    // (The page's own updates of the link don't fire this event.)
    window.addEventListener("hashchange", () => location.reload());
    $("shareBtn").addEventListener("click", () => {
      updateHash();
      if (navigator.clipboard) navigator.clipboard.writeText(location.href).then(
        () => msg("Link copied — it restores these exact inputs.", true),
        () => msg("Could not copy; copy the URL from the address bar.", false));
      else msg("Clipboard unavailable; copy the URL from the address bar.", false);
    });
    $("printBtn").addEventListener("click", printReport);
    // Cmd/Ctrl+P without the button: build the report just-in-time. (The button
    // path triggers this too via window.print(); the rebuild is idempotent.)
    window.addEventListener("beforeprint", () => { buildReport(); });
    $("themeBtn").addEventListener("click", () =>
      setTheme(document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark"));
    const showHelp = (on) => { $("helpOverlay").hidden = !on; };
    $("helpBtn").addEventListener("click", () => showHelp(true));
    $("helpClose").addEventListener("click", () => showHelp(false));
    $("helpOverlay").addEventListener("click", (e) => { if (e.target === $("helpOverlay")) showHelp(false); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") showHelp(false); });
    $("viewTabs").querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", () => switchView(b.dataset.view)));
    $("loanInputs").addEventListener("submit", runLoan);
    $("compoundInputs").addEventListener("submit", runCompound);
    $("compTiming").querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", () => {
        state.compTiming = b.dataset.timing;
        $("compTiming").querySelectorAll("button").forEach((x) => x.classList.toggle("seg-on", x === b));
      }));
    $("trajMode").querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", () => { if (!b.disabled) setMode(b.dataset.mode); }));
    $("dollarMode").querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", () => {
        state.dollar = b.dataset.dollar;
        ybyRender();
        $("dollarMode").querySelectorAll("button").forEach((x) => x.classList.toggle("seg-on", x === b));
        $("trajUnit").textContent = state.dollar === "real" ? "real / today's $" : "nominal $";
        redrawCharts();
      }));
    $("solveBasis").querySelectorAll("button").forEach((b) =>
      b.addEventListener("click", () => {
        state.solveBasis = b.dataset.basis;
        $("solveBasis").querySelectorAll("button").forEach((x) => x.classList.toggle("seg-on", x === b));
        syncSummaries(); // a segment click fires no input event
      }));
    let rt;
    window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(redrawCharts, 150); });
  }

  function init() {
    let t; try { t = localStorage.getItem("swr-theme"); } catch (e) {}
    if (!t) t = window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    document.documentElement.setAttribute("data-theme", t);
    wire();
    // Capture the pristine defaults FIRST -- before the random seed below and
    // before loadHash() -- so gather() can omit untouched fields (see above).
    $("planYear").value = String(THIS_YEAR);
    snapshotDefaults();
    // Fresh Monte Carlo seed on every page load (6 digits, human-copyable).
    // Must run BEFORE loadHash(): share links carry mcSeed, so a restored link
    // reproduces its exact run. The user can also type a seed of their own --
    // nothing touches this field again until the next reload.
    $("mcSeed").value = String(100000 + Math.floor(Math.random() * 900000));
    const fromLink = loadHash();
    MONEY_IDS.forEach((id) => formatMoneyInput($(id))); // defaults + hash values get commas
    stampBuild(); renderDataHealth(); fillDataFacts();
    state.adj = adjParts(); renderAdjNote();
    $("partnerFields").hidden = !$("partnerOn").checked;
    syncStrategy(); syncFreq(); syncSsCut(); updateAllocSum(); toggleFixed(); toggleMcOptions(); toggleMcBlock();
    openFoldsWithSettings(); syncSummaries();
    run(null, { fromLink });
  }

  // Minimal test hook: lets the headless suite inject a failed data check and
  // assert the banner actually reacts (a warning nobody can test is a warning
  // nobody can trust). Read-only rendering; nothing here mutates state.
  // Test hooks. __runForTest drives run() exactly as init() does for a share
  // link (fromLink=true) or as the Run button does (false); __mcPending reports
  // whether a Monte Carlo pass was started. Neither changes behaviour.
  SWR.ui = {
    renderDataHealth,
    __runForTest: (fromLink) => run(null, { fromLink: !!fromLink }),
    __openFolds: () => openFoldsWithSettings(),
    __fmtRate: (rate) => fmtRate(rate),
    __stale: () => resultsAreStale(),
    __runShareUrl: () => runShareUrl(),
    __mc: () => state.montecarlo,
    // Arms the after-solve check exactly as applySolve does, against whatever
    // Monte Carlo result is on screen, so the note can be tested without
    // hunting for a seed whose full run happens to land under its target.
    __solveCheck: (check) => { state.solveCheck = check; noteSolveShortfall(); },
    __info: () => INFO.map((pair) => pair.slice()),
    __mcPending: () => !!state.mcStarted,
    __setMode: (m) => setMode(m),
    __ybyCsvText: (tr, age) => ybyCsvText(tr, age),
    __csvCell: (v, dp) => csvCell(v, dp),
    __yby: () => state.yby,
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
