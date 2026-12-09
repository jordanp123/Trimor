/*
 * core.js -- the retirement simulation engine (pure, DOM-free).
 *
 * Model (matches cFIREsim's conventions):
 *   - Annual time steps. One calendar year = one step.
 *   - Start-of-year withdrawal: spending + fees are removed first, THEN the
 *     remaining balance earns that year's market return.
 *   - Annual rebalance to the target allocation, modeled as a single
 *     allocation-weighted return per year.
 *   - Spending grows with inflation (historical CPI or a fixed rate).
 *   - A cycle "fails" the first year the balance is exhausted.
 *
 * Returns are NOMINAL total returns (decimals). Real (today's-dollars) values
 * are derived by dividing by the cumulative inflation of the cycle.
 *
 * Shared by the main thread and the Web Worker via the global SWR namespace.
 */
(function (root) {
  "use strict";
  const SWR = (root.SWR = root.SWR || {});
  const stats = SWR.stats;

  // Asset classes the engine understands (must match keys in market-data.js).
  const ASSETS = ["stocks", "bonds", "cash", "gold", "corp", "reit", "smallcap"];

  // Assumed long-run REAL earnings growth, used only to evolve a synthetic CAPE
  // path in forward (Monte Carlo) mode for the CAPE-based withdrawal rule.
  const CAPE_REAL_GROWTH = 0.015;

  // Withdrawal rate for the CAPE (Big ERN) rule: a + b * (1/CAPE), where 1/CAPE is
  // the cyclically-adjusted earnings yield (CAEY). Exposed for the UI's current-
  // rate readout and for tests. Defaults a=1.5%, b=0.5 come from ERN's SWR series.
  function capeRate(a, b, cape) {
    return cape > 0 ? a + b / cape : a;
  }

  // Allocation-weighted nominal return for year-index t. Renormalizes over the
  // assets that actually have data so a missing series can't silently zero out.
  function weightedReturn(alloc, ret, t) {
    let r = 0, w = 0;
    for (const k in alloc) {
      const a = alloc[k];
      if (!a) continue;
      const series = ret[k];
      if (!series) continue;
      const rr = series[t];
      if (rr == null || isNaN(rr)) continue;
      r += a * rr;
      w += a;
    }
    return w > 0 ? r / w : 0;
  }

  // Extra cash flows for retirement year i (0-based). Income reduces the
  // portfolio draw and expenses increase it; rows are given in 1-based
  // retirement years, and `cola` grows a row with inflation.
  //
  // TAX. An income row is taxed unless it is explicitly marked `taxed: false`.
  // Every inflow used to be treated as already after tax, while the hint asked
  // for "the annual amount" -- which people copy, gross, from a benefit
  // statement. Pensions are normally fully taxable and up to 85% of Social
  // Security can be, so that overstated success (measured: a $30k gross pension
  // at 20% tax showed 77.3% instead of 62.3%). Taxing ALL of Social Security at
  // the full rate slightly overstates its tax, which is the conservative side.
  // One-time inflows in the adjustments list stay untaxed unless marked
  // `taxed: true`: the canonical case, an inheritance, is not federally taxed.
  //
  // SOCIAL SECURITY CUT. Rows marked `ss: true` are scaled by p.ssCut.factor from
  // retirement year p.ssCut.fromYear on: current law's automatic reduction to
  // the payable share once the retirement trust fund is exhausted. It applies to
  // every Social Security row from that year, including benefits claimed later.
  function flows(p, i, cumInfl) {
    let income = 0, taxedIncome = 0, expense = 0;
    const ry = i + 1; // 1-based retirement year
    const cut = p.ssCut && p.ssCut.factor >= 0 && p.ssCut.factor < 1 ? p.ssCut : null;
    const inc = p.incomes || [];
    for (let k = 0; k < inc.length; k++) {
      const f = inc[k];
      if (ry < f.start || ry > f.end) continue;
      let amt = f.amount * (f.cola ? cumInfl : 1);
      if (f.ss && cut && ry >= cut.fromYear) amt *= cut.factor;
      income += amt;
      if (f.taxed !== false) taxedIncome += amt;
    }
    const adj = p.adjustments || [];
    for (let k = 0; k < adj.length; k++) {
      const a = adj[k];
      if (ry < a.start || ry > a.end) continue;
      const amt = a.amount * (a.cola ? cumInfl : 1);
      if (a.kind === "income") {
        income += amt;
        if (a.taxed === true) taxedIncome += amt;
      } else expense += amt;
    }
    return { income, taxedIncome, expense };
  }

  // Clamp a withdrawal to optional real floor/ceiling (expressed in today's $).
  function clampSpend(x, sp, cumInfl) {
    if (sp.floor != null) x = Math.max(x, sp.floor * cumInfl);
    if (sp.ceiling != null) x = Math.min(x, sp.ceiling * cumInfl);
    return x;
  }

  // Monthly-withdrawal mode (percentage strategy only): the year's spending is
  // parked in a risk-free 3-month T-bill account each January and drawn down in
  // 12 equal monthly installments (withdrawn at the START of each month), so it
  // earns a little interest instead of nothing. Returns the accrued interest --
  // the account's leftover after 12 draws -- as a closed form of that drawdown
  // (no monthly loop). `rf` is the year's annual T-bill rate; 0 (or null, pre-
  // 1928 when T-bills didn't exist) yields exactly 0 interest.
  function bucketInterest(spend, rf) {
    // Zero is special-cased only because rf/m below is 0/0 there. A NEGATIVE
    // rate must flow through: it is a real (small) loss on the parked cash.
    // Flooring it at 0 made the bucket a one-way bet -- interest credited in
    // good years, losses discarded in bad -- which only ever flattered a plan.
    // History never goes negative (lowest T-bill year +0.03%), but any cash
    // haircut under the return-adjustments panel does.
    if (!rf || !(spend > 0) || !(rf > -1)) return 0;
    const m = Math.pow(1 + rf, 1 / 12) - 1; // equivalent monthly rate
    return spend * (1 + rf) - (spend / 12) * (1 + m) * (rf / m);
  }

  /*
   * Simulate ONE cycle. `ret` is {asset:[N]} nominal returns, `infl` is [N].
   * Returns { series:[N+1], endValue, endValueReal, success, failedYear,
   *           inflationFactor, withdrawals:[N] (nominal) }.
   */
  function simulateCycle(p, ret, infl, cape, runYears, trace) {
    const N = p.years;   // the PLANNED horizon -- what the retiree is budgeting for
    // Years we can actually OBSERVE. A *truncated* cycle is a start year whose
    // market data runs out before the plan ends (a 60-year plan starting 1969,
    // with history ending 2025, can only be watched for 57). It still plans for
    // N years, so VPW's amortization factor, Guyton's final-15-years rule and
    // the final-year failure convention below all deliberately keep using N --
    // only the loop stops early. Shortening N instead would quietly simulate a
    // different, shorter retirement than the one being tested.
    const R = runYears == null ? N : Math.max(0, Math.min(N, runYears));
    const sp = p.spending;
    const alloc = p.allocation;
    const feeRate = p.feeRate || 0;
    const taxRate = p.taxRate || 0;
    const initRate = p.initialValue > 0 ? sp.initial / p.initialValue : 0;
    // Monthly percentage mode: ret.__tbill carries this cycle's T-bill rate per
    // year (null pre-1928). Off for every other strategy and for annual mode.
    const monthly = sp.strategy === "percent" && !!sp.monthly;
    const tbill = ret.__tbill || null;

    let port = p.initialValue;
    let cumInfl = 1; // cumulative inflation at the START of the current year
    let gkW = sp.initial; // running nominal withdrawal for Guyton-Klinger
    let prevReturn = null;
    // CAPE rule: use the real historical CAPE for each year when a series is
    // supplied (backtest); otherwise evolve a synthetic CAPE forward (Monte Carlo).
    let capeRun = sp.cape0 > 0 ? sp.cape0 : 20;

    const series = new Array(N + 1);     // nominal balance at each year boundary
    const realSeries = new Array(N + 1); // same, deflated to year-0 dollars
    series[0] = realSeries[0] = port;
    const realWithdrawals = new Array(N).fill(0); // gross spending each year, in year-0 dollars
    let failed = -1;
    let floorYears = 0; // funded years whose spending the floor set (see below)

    for (let i = 0; i < R; i++) {
      const startBal = port;
      // Monte Carlo passes a precomputed portfolio-return array (__port); the
      // historical path passes per-asset series and we weight them here.
      const r = ret.__port ? ret.__port[i] : weightedReturn(alloc, ret, i);

      // 1) Desired gross spending for the year (nominal), by strategy.
      let spend;
      switch (sp.strategy) {
        case "percent": {
          spend = clampSpend(sp.percent * port, sp, cumInfl);
          break;
        }
        case "vpw": {
          // Annuity-due PMT factor (withdrawals at the START of each year -- this
          // engine's convention and canonical VPW's: PMT(r, n, balance, 0, 1)).
          // The ordinary-annuity factor r/(1-(1+r)^-n) assumes END-of-year payments
          // and over-draws by (1+r); dividing by (1+r) makes the final year's
          // factor exactly 1, spending the last dollar by design.
          const yrsLeft = N - i;
          const rr = sp.vpwReturn || 0;
          const factor = rr === 0 ? 1 / yrsLeft : rr / ((1 - Math.pow(1 + rr, -yrsLeft)) * (1 + rr));
          spend = clampSpend(factor * port, sp, cumInfl);
          break;
        }
        case "cape": {
          // Big ERN dynamic rule: withdrawal rate = a + b / CAPE. In backtests
          // that's the START-of-year CAPE for this calendar year (observable when
          // the withdrawal is made); forward, it's the evolving synthetic one.
          let cv = cape ? cape[i] : capeRun;
          if (!(cv > 0)) cv = capeRun; // data gap: reuse the last known valuation
          capeRun = cv;
          spend = clampSpend(Math.max(0, capeRate(sp.capeA, sp.capeB, cv)) * port, sp, cumInfl);
          break;
        }
        case "guyton": {
          if (i === 0) {
            gkW = sp.initial;
          } else {
            const guard = sp.guard != null ? sp.guard : 0.2;
            const adj = sp.gkAdjust != null ? sp.gkAdjust : 0.1;
            const wr = gkW / port;
            // Modified Withdrawal/Inflation rule: skip the inflation raise after a
            // down market year IF the current withdrawal rate exceeds the initial.
            if (!(prevReturn < 0 && wr > initRate)) gkW *= 1 + infl[i - 1];
            // Capital-Preservation guardrail (suspended in the final 15 years).
            if (N - i > 15 && gkW / port > initRate * (1 + guard)) gkW *= 1 - adj;
            // Prosperity guardrail.
            else if (gkW / port < initRate * (1 - guard)) gkW *= 1 + adj;
          }
          spend = clampSpend(gkW, sp, cumInfl);
          break;
        }
        default: {
          // "constant": inflation-adjusted fixed real spending.
          spend = sp.initial * cumInfl;
        }
      }

      // VPW amortizes the balance down to ~$0 in the final year by design, and a
      // floorLESS percentage strategy is inherently self-limiting (you only ever
      // spend a fraction of what you still hold), so cap those at the balance --
      // reaching $0 there is plan completion, not ruin. ANY of these strategies
      // WITH a floor can demand more than the balance holds in a bad sequence;
      // that is a genuine failure to fund the floor, so leave it unclamped and
      // let the need>port test below register the ruin. VPW must take this
      // branch too: clamping it regardless of floor let a zero-fee VPW+floor
      // plan coast at $0 forever -- 0 failures, income floor 0%, every cycle
      // "Survived" while the floor went unpaid (fees>0 masked it by tipping
      // need over port through the fee instead).
      if ((sp.strategy === "vpw" || sp.strategy === "percent" || sp.strategy === "cape") &&
          sp.floor == null) {
        spend = Math.min(spend, port);
      }

      // 2) Net the extra cash flows, then draw from the portfolio.
      const f = flows(p, i, cumInfl);
      const t = taxRate > 0 ? Math.min(taxRate, 0.95) : 0;
      // Taxed income nets only (1 - t) of itself; untaxed income nets in full.
      const incomeTax = f.taxedIncome * t;
      const netIncome = f.income - incomeTax;
      let drawNet = spend + f.expense - netIncome; // < 0 => surplus reinvested
      // Effective tax on withdrawals: to NET drawNet when a share t of the GROSS
      // withdrawal goes to tax, you must withdraw drawNet/(1-t). (The previous
      // draw*(1+t) treated t as a share of the net and understated the gross-up.)
      let draw = t > 0 && drawNet > 0 ? drawNet / (1 - t) : drawNet;
      const fee = port * feeRate;
      let need = draw + fee;

      // VPW is the one strategy DESIGNED to spend its last dollar in the final
      // year (its final-year factor is exactly 1), so the fee and the tax on
      // that last withdrawal always tip need past the balance. That is the plan
      // completing, not failing -- provided what the balance can still fund
      // covers everything the plan owes: fees, fixed expenses, and the spending
      // floor if one is set. The year is then booked at what was actually
      // spent, ending at exactly $0, rather than at the unaffordable request.
      let spentLast = false;
      if (need > port && i === N - 1 && sp.strategy === "vpw") {
        const afford = (port - fee) * (1 - t) - f.expense + netIncome; // most this year can spend
        const owed = sp.floor != null ? Math.min(spend, sp.floor * cumInfl) : 0;
        if (afford >= Math.max(0, owed)) {
          spend = afford;
          drawNet = spend + f.expense - netIncome;
          draw = port - fee;
          need = port; // exactly: the whole balance goes out
          spentLast = true;
        }
      }
      realWithdrawals[i] = spend / cumInfl; // cumInfl is the deflator at the start of year i

      // The year's outflows exceed what is left: the plan has failed. That holds
      // in EVERY year, the final one included -- a 30-year plan has to pay for
      // all thirty. (This once let a final-year shortfall pass as "completing
      // the plan", which scored a retirement that funded only 29 of its 30
      // years as a success: up to 6.6 points too high on bond-heavy plans, and
      // 0.5-1.3 points in Monte Carlo.) Written as !(need <= port) so a NaN from
      // a nonsensical input fails the year instead of sailing through as
      // "survived" -- every comparison with NaN is false.
      if (!(need <= port)) {
        if (trace) trace.push({
          year: i + 1, start: startBal, spend, income: f.income, incomeTax, expense: f.expense,
          withdrawal: startBal, withdrawalTax: 0, fee: 0, shortfall: need - startBal,
          ret: r, infl: infl[i], bucket: 0, end: 0, deflStart: cumInfl, deflEnd: cumInfl,
          ranOut: true, depleted: true,
        });
        port = 0;
        failed = i;
        for (let j = i + 1; j <= N; j++) series[j] = realSeries[j] = 0;
        break;
      }
      port -= need;
      // A year AT the spending floor: the floor set this year's spending -- the
      // strategy alone would have paid less. Funded years only: a year the
      // portfolio could not pay is a failure (above), not a year at the floor.
      if (sp.floor != null && spend <= sp.floor * cumInfl * (1 + 1e-9)) floorYears++;

      // 3) Grow the surviving balance, advance inflation.
      port *= 1 + r;
      // Monthly mode: credit the risk-free interest the year's spending earned
      // while sitting in the T-bill bucket; it never carried market risk, so
      // it's added after growth. Only what the PORTFOLIO paid goes in the
      // bucket: the part of the year's spending that income covers arrives
      // month by month with that income and earns nothing here. (This once
      // credited interest on all of `spend`, so a $25k pension on a 4% plan
      // added about 0.8% to the median 30-year real ending balance.) Fixed
      // expenses stay out of it, the conservative reading of when they are paid.
      const bucket = monthly ? bucketInterest(Math.max(0, Math.min(spend, drawNet)), tbill ? tbill[i] : 0) : 0;
      port += bucket;
      series[i + 1] = port;
      const deflStart = cumInfl;
      cumInfl *= 1 + infl[i];
      realSeries[i + 1] = port / cumInfl; // cumInfl now covers years 0..i
      if (trace) trace.push({
        year: i + 1, start: startBal, spend, income: f.income, incomeTax, expense: f.expense,
        withdrawal: draw, withdrawalTax: draw > 0 ? draw - drawNet : 0, fee, shortfall: 0,
        ret: r, infl: infl[i], bucket, end: port, deflStart, deflEnd: cumInfl, ranOut: false,
        depleted: spentLast, // VPW's final year: the last of the money, spent as planned
      });
      prevReturn = r;
      if (sp.strategy === "cape" && !cape) {
        // Forward CAPE proxy: valuation drifts with the real return net of assumed
        // real earnings growth, so a crash lowers CAPE -> raises next year's rate.
        const realRet = (1 + r) / (1 + infl[i]) - 1;
        capeRun = Math.min(100, Math.max(4, capeRun * (1 + realRet) / (1 + CAPE_REAL_GROWTH)));
      }
    }

    return {
      series,
      realSeries,
      endValue: port,
      endValueReal: port / cumInfl,
      inflationFactor: cumInfl,
      success: failed < 0,
      failedYear: failed,
      observedYears: R,   // < N means history ran out before the plan did
      complete: R >= N,
      realWithdrawals,
      floorYears,
    };
  }

  // Aggregate a set of cycles into summary stats + chart-ready data.
  // opts.keepSeries caps how many raw trajectories are retained (charts only
  // need a sample); worst/median/best are always kept.
  function summarize(p, cycles, opts) {
    opts = opts || {};
    const N = p.years;
    const total = cycles.length;
    let succeeded = 0;
    for (let i = 0; i < total; i++) if (cycles[i].success) succeeded++;

    const endNom = cycles.map((c) => c.endValue).sort((a, b) => a - b);
    const endReal = cycles.map((c) => c.endValueReal).sort((a, b) => a - b);
    // Per-cycle drawdown trough: the lowest real (today's-$) balance seen at any
    // year boundary of the cycle, year 0 included -- a plan that only grows
    // reports its starting value, a failed cycle reports $0.
    const lowReal = cycles.map((c) => {
      let m = Infinity;
      for (let t = 0; t < c.realSeries.length; t++) if (c.realSeries[t] < m) m = c.realSeries[t];
      return m;
    }).sort((a, b) => a - b);
    const pctl = (arr, p) => stats.percentileSorted(arr, p);
    const bucket = (arr) => ({
      min: arr[0], p5: pctl(arr, 5), p10: pctl(arr, 10), p25: pctl(arr, 25), median: pctl(arr, 50),
      p75: pctl(arr, 75), p90: pctl(arr, 90), max: arr[arr.length - 1],
      mean: stats.mean(arr),
    });

    // Percentile fan over time (per year, across all cycles), nominal AND real.
    const bands = { p10: [], p25: [], median: [], p75: [], p90: [] };
    const bandsReal = { p10: [], p25: [], median: [], p75: [], p90: [] };
    const col = new Array(total), colR = new Array(total);
    for (let t = 0; t <= N; t++) {
      for (let c = 0; c < total; c++) { col[c] = cycles[c].series[t]; colR[c] = cycles[c].realSeries[t]; }
      col.sort((a, b) => a - b);
      colR.sort((a, b) => a - b);
      for (const q of [10, 25, 50, 75, 90]) {
        const key = q === 50 ? "median" : "p" + q;
        bands[key].push(pctl(col, q));
        bandsReal[key].push(pctl(colR, q));
      }
    }

    // Histogram of (real) ending values for the distribution chart. Log-scaled
    // because ending wealth is heavily right-skewed; see histogramLog.
    const hist = histogramLog(endReal, 24);

    // Cumulative probability the portfolio is broke by each year (simulation only;
    // mortality is layered on in the UI). brokeByYear[N] == 1 - successRate.
    const firstBroke = new Array(N + 2).fill(0);
    for (let c = 0; c < total; c++) {
      const fy = cycles[c].failedYear;
      if (fy >= 0) firstBroke[Math.min(fy + 1, N + 1)]++;
    }
    const brokeByYear = new Array(N + 1);
    for (let t = 0, cum = 0; t <= N; t++) { cum += firstBroke[t]; brokeByYear[t] = total ? cum / total : 0; }

    // Spending in today's dollars, pooled across all funded cycle-years (most
    // useful for variable strategies, where the draw swings with the market).
    // Years after ruin are excluded (you're not spending from an empty account).
    // floorRatio: each cycle's leanest year as a FRACTION of that cycle's own
    // first year. This is the risk a percentage/VPW/CAPE plan actually carries:
    // it cannot run out of money (so its success rate is ~always 100% and says
    // nothing), but it can cut your income to a fraction of what you started
    // with. Expressed as a ratio so it reads the same whether year one was
    // $40k or $400k, and per-cycle so a CAPE plan's varying first year is
    // compared against itself.
    const allSpend = [], worstPer = [], avgPer = [], floorRatio = [];
    for (let c = 0; c < total; c++) {
      const rw = cycles[c].realWithdrawals;
      const funded = cycles[c].failedYear >= 0 ? cycles[c].failedYear : N;
      let mn = Infinity, sum = 0, cnt = 0;
      for (let i = 0; i < funded; i++) {
        const v = rw[i];
        allSpend.push(v);
        if (v < mn) mn = v;
        sum += v; cnt++;
      }
      if (cnt) {
        worstPer.push(mn); avgPer.push(sum / cnt);
        if (rw[0] > 0) floorRatio.push(mn / rw[0]);
      }
    }
    allSpend.sort((a, b) => a - b);
    worstPer.sort((a, b) => a - b);
    avgPer.sort((a, b) => a - b);
    floorRatio.sort((a, b) => a - b);
    // First-year spend can differ per cycle (the CAPE rule reads each start
    // year's own valuation), so expose the spread: the UI shows a range when
    // min<max instead of pretending one cycle's number speaks for all.
    let fyMin = Infinity, fyMax = 0;
    for (let c = 0; c < total; c++) {
      const fy = cycles[c].realWithdrawals[0];
      if (fy < fyMin) fyMin = fy;
      if (fy > fyMax) fyMax = fy;
    }
    const spending = {
      strategy: p.spending.strategy,
      // A spending floor changes the risk profile: it forces the draw up in bad
      // sequences, so a percentage/VPW/CAPE plan that could otherwise only
      // shrink can genuinely run dry. The UI needs this to avoid telling
      // someone their plan "can't run out" when their own floor means it can.
      hasFloor: p.spending.floor != null,
      firstYear: total ? cycles[0].realWithdrawals[0] : 0,
      firstYearMin: total ? fyMin : 0,
      firstYearMax: total ? fyMax : 0,
      annual: allSpend.length ? bucket(allSpend) : null,
      leanestYear: worstPer.length ? { median: pctl(worstPer, 50), p10: pctl(worstPer, 10) } : null,
      // Leanest year as a share of year one: median = typical, p10 = rough case,
      // min = the worst cycle in the sample. 1 means income never dipped.
      incomeFloor: floorRatio.length
        ? { median: pctl(floorRatio, 50), p10: pctl(floorRatio, 10), min: floorRatio[0] }
        : null,
      avgMedian: avgPer.length ? pctl(avgPer, 50) : 0,
      // How long a plan with a spending floor lives ON it: per cycle, the
      // funded years whose spending the floor set; the mean and the standard
      // deviation of that count across every cycle (or trial) in the result.
      floorYears: p.spending.floor != null && total ? (function () {
        const n = cycles.map((c) => c.floorYears || 0);
        return { mean: stats.mean(n), sd: stats.stdev(n) };
      })() : null,
    };

    // Identify representative cycles by REAL ending value -- purchasing power,
    // the same basis as the endingReal percentiles and the chart's default
    // view. Ranking on nominal (as this once did) picks different cycles
    // entirely: 30-year cumulative inflation runs from ~1.5x for a 1903
    // retiree to ~3.7x for a 1975 one, so the "worst" nominal cycle can be
    // mid-pack in real terms -- which left the Worst-case block disagreeing
    // with the Minimum stat beside it, and the chart's red "worst" line drawn
    // above cycles that really ended lower.
    let worst = 0, best = 0, medianIdx = 0;
    const sortedByEnd = cycles.map((c, i) => [c.endValueReal, i]).sort((a, b) => a[0] - b[0]);
    // Same $0 tie in the other direction: when every cycle is exhausted the
    // maximum ties at zero, and picking the last tied index can label the BEST
    // case "Failed" while a survivor exists (measured: 50/50 stocks-gold with a
    // $90k floor showed best = 1996 "Failed yr 15" though 1971 survived).
    // Survivors beat failures; then the largest ending; among failures alone,
    // lasting longest is the best outcome available.
    for (let i = 1; i < cycles.length; i++) {
      const cur = cycles[best], cand = cycles[i];
      const betterThanCurrent = cur.success !== cand.success
        ? cand.success                                    // a survivor beats any failure
        : cand.success
          ? cand.endValueReal > cur.endValueReal          // both survived: more left is better
          : cand.failedYear > cur.failedYear;             // both failed: lasting longer is better
      if (betterThanCurrent) best = i;
    }
    // "Worst" cannot be chosen on ending value alone. A cycle that ran dry and a
    // cycle that spent its last dollar in the FINAL year both end at exactly $0
    // (the latter counts as completing the plan), so a tie at zero could hand
    // the Worst-case slot to a cycle labelled "Survived" while other cycles
    // genuinely failed -- reported from production: 97.7% success, yet Worst
    // case showed 1965 "Survived" while 1966/68/69 had actually failed.
    // Order: real failures first, then whichever ran dry EARLIEST, then (if
    // nothing failed) the smallest ending balance.
    for (let i = 1; i < cycles.length; i++) {
      const cur = cycles[worst], cand = cycles[i];
      const worseThanCurrent = cur.success !== cand.success
        ? !cand.success                                   // a failure beats any survivor
        : !cand.success
          ? cand.failedYear < cur.failedYear              // both failed: earlier ruin is worse
          : cand.endValueReal < cur.endValueReal;         // both survived: less left is worse
      if (worseThanCurrent) worst = i;
    }
    medianIdx = sortedByEnd[Math.floor(sortedByEnd.length / 2)][1];

    // Retain a sample of trajectories for the spaghetti chart.
    const keep = opts.keepSeries || total;
    const keepSet = new Set([worst, best, medianIdx]);
    if (total > keep) {
      const step = total / keep;
      for (let k = 0; k < keep; k++) keepSet.add(Math.floor(k * step));
    } else {
      for (let k = 0; k < total; k++) keepSet.add(k);
    }
    const sampleSeries = [];
    keepSet.forEach((i) => {
      const c = cycles[i];
      sampleSeries.push({
        // failedYear travels with success: "it failed" and "when" are only
        // useful together, and callers ranking cycles need both.
        startYear: c.startYear, series: c.series, realSeries: c.realSeries,
        success: c.success, failedYear: c.failedYear,
        // How much of this cycle is observed history. A truncated cycle is only
        // ever drawn if it ran dry INSIDE the data, so everything past
        // observedYears is the certain $0 after that failure -- never a guess
        // about markets we have no data for. Carried so that stays checkable.
        complete: c.complete !== false, observedYears: c.observedYears,
        endValue: c.endValue, role: i === worst ? "worst" : i === best ? "best" : i === medianIdx ? "median" : "",
      });
    });

    return {
      mode: opts.mode || "historical",
      years: N,
      total, succeeded, failed: total - succeeded,
      successRate: total ? succeeded / total : 0,
      endingNominal: bucket(endNom),
      endingReal: bucket(endReal),
      lowestReal: bucket(lowReal),
      bands,
      bandsReal,
      brokeByYear,
      spending,
      histogram: hist,
      sampleSeries,
      representative: {
        worst: cycleMeta(cycles[worst]),
        median: cycleMeta(cycles[medianIdx]),
        best: cycleMeta(cycles[best]),
      },
    };
  }

  function cycleMeta(c) {
    return {
      startYear: c.startYear, success: c.success, failedYear: c.failedYear,
      complete: c.complete !== false, observedYears: c.observedYears,
      endValue: c.endValue, endValueReal: c.endValueReal,
    };
  }

  function histogram(sortedVals, nbins) {
    const n = sortedVals.length;
    if (!n) return { bins: [], counts: [], min: 0, max: 0 };
    const lo = sortedVals[0], hi = sortedVals[n - 1];
    if (hi === lo) return { bins: [lo], counts: [n], min: lo, max: hi };
    const w = (hi - lo) / nbins;
    const counts = new Array(nbins).fill(0);
    for (let i = 0; i < n; i++) {
      let b = Math.floor((sortedVals[i] - lo) / w);
      if (b >= nbins) b = nbins - 1;
      counts[b]++;
    }
    const bins = [];
    for (let b = 0; b < nbins; b++) bins.push(lo + w * b);
    return { bins, counts, binWidth: w, min: lo, max: hi };
  }

  // Log-scaled histogram for the ending-balance distribution. Ending wealth is
  // heavily right-skewed (multiplicative growth), so equal-DOLLAR bins dump ~all
  // outcomes into the first bar with a long empty tail. Equal-RATIO (log) bins
  // spread the body out. The first bin absorbs $0 (failures) and any value below
  // `loEdge`; the axis dynamic range is capped at 4 decades so a single near-zero
  // survivor can't flatten the chart. Returns `edges[nbins+1]` (bin boundaries,
  // edges[0]=0) so the renderer can place bars/ticks on a log axis and report
  // exact hover ranges. Equal-ratio bins map to equal pixel widths on that axis.
  function histogramLog(sortedVals, nbins) {
    const n = sortedVals.length;
    if (!n) return { bins: [], counts: [], edges: [], min: 0, max: 0, log: true, loEdge: 0 };
    const hi = sortedVals[n - 1];
    if (hi <= 0) return { bins: [0], counts: [n], edges: [0, 0], min: 0, max: 0, log: true, loEdge: 0 };
    let minPos = hi;
    for (let i = 0; i < n; i++) if (sortedVals[i] > 0) { minPos = sortedVals[i]; break; }
    const loEdge = Math.max(minPos, hi * 1e-4);
    const llo = Math.log(loEdge), lhi = Math.log(hi), span = (lhi - llo) || 1;
    const counts = new Array(nbins).fill(0);
    for (let i = 0; i < n; i++) {
      const v = sortedVals[i];
      let b = v <= loEdge ? 0 : Math.floor((Math.log(v) - llo) / span * nbins);
      if (b < 0) b = 0; else if (b >= nbins) b = nbins - 1;
      counts[b]++;
    }
    const edges = new Array(nbins + 1);
    edges[0] = 0; // first bin runs from $0 so it captures failures
    for (let b = 1; b <= nbins; b++) edges[b] = Math.exp(llo + span * b / nbins);
    return { bins: edges.slice(0, nbins), counts, edges, min: 0, max: hi, log: true, loEdge };
  }

  // Earliest array index at which EVERY allocated asset has data. Lets the
  // dataset extend back to 1871 for stocks/bonds while gold/cash/etc. (null
  // before 1928) automatically restrict the start range when they're used.
  function validStartOffset(p, data) {
    let off = 0;
    for (let a = 0; a < ASSETS.length; a++) {
      const key = ASSETS[a];
      if (!(p.allocation[key] > 0) || !data[key]) continue;
      const arr = data[key];
      let f = 0;
      while (f < arr.length && (arr[f] == null || isNaN(arr[f]))) f++;
      if (f > off) off = f;
    }
    return off;
  }

  function emptySummary(N) {
    const z = { min: 0, p5: 0, p10: 0, p25: 0, median: 0, p75: 0, p90: 0, max: 0, mean: 0 };
    return {
      mode: "historical", years: N, total: 0, succeeded: 0, failed: 0, successRate: 0,
      insufficient: true, endingNominal: z, endingReal: z, lowestReal: z,
      bands: { p10: [], p25: [], median: [], p75: [], p90: [] },
      bandsReal: { p10: [], p25: [], median: [], p75: [], p90: [] },
      brokeByYear: [], spending: null, histogram: { bins: [], counts: [], min: 0, max: 0 }, sampleSeries: [], representative: null,
    };
  }

  // Run every historical N-year cycle that fits the dataset + the allocation.
  // Earliest start year every input series covers: the allocated assets, and
  // for the CAPE rule a real CAPE (~1880, once a 10-year earnings window exists).
  function firstStartYear(p, data) {
    let startOff = validStartOffset(p, data);
    if (p.spending.strategy === "cape" && data.cape) {
      let c = 0;
      while (c < data.cape.length && (data.cape[c] == null || isNaN(data.cape[c]))) c++;
      if (c > startOff) startOff = c;
    }
    return data.years[startOff];
  }

  // The inputs for ONE historical cycle starting in year s. Shared by the
  // backtest and by the year-by-year trace, so the table can never be built
  // from different data than the charts it sits beside.
  function cycleInputs(p, data, s) {
    const yrs = data.years, N = p.years, off = s - yrs[0];
    const ret = {};
    for (let a = 0; a < ASSETS.length; a++) {
      const key = ASSETS[a];
      if (data[key] && p.allocation[key] > 0) ret[key] = data[key].slice(off, off + N);
    }
    // Monthly percentage mode needs the year's T-bill rate for the cash bucket,
    // regardless of whether cash is in the allocation.
    if (p.spending.strategy === "percent" && p.spending.monthly && data.cash) {
      ret.__tbill = data.cash.slice(off, off + N);
    }
    return {
      ret,
      infl: data.inflation.slice(off, off + N),
      cape: p.spending.strategy === "cape" && data.cape ? data.cape.slice(off, off + N) : null,
      observable: Math.min(N, yrs[yrs.length - 1] - s + 1),
    };
  }

  function runHistorical(p, data) {
    const yrs = data.years;
    const N = p.years;
    const first = firstStartYear(p, data);
    const lastYear = yrs[yrs.length - 1];
    if (lastYear < first) return emptySummary(N);
    // Iterate EVERY start year, not just those with a full N years of data.
    //
    // Why: restricting the sample to complete cycles makes the success rate
    // non-monotone in the horizon -- it can RISE as the plan gets longer, which
    // is nonsense. A 60-year cycle cannot start after 1966, so the 1967-69
    // stagflation cohort (among the worst starts on record) silently drops out
    // of the sample and the LONGER plan scores better. Measured before this
    // change: 55yr 81.2%, 60yr 82.3%, 65yr 84.6%.
    //
    // The fix: a cycle that ran dry is a KNOWN failure at every horizon at
    // least as long as the one that killed it -- once the balance is $0 it
    // stays $0 whatever the missing years would have done. So each start year
    // runs for as many years as history allows, then is classified:
    //   ran dry while observed -> definite FAILURE, counted. simulateCycle
    //       already zero-pads its series out to N, so it behaves exactly like
    //       any other failed cycle for charts, percentiles and worst-case.
    //   still solvent when the data ended -> INDETERMINATE: reported, but kept
    //       out of the rate, because we genuinely do not know the outcome.
    const cycles = [];
    let indeterminate = 0;
    for (let s = first; s <= lastYear; s++) {
      const c = cycleInputs(p, data, s);
      const res = simulateCycle(p, c.ret, c.infl, c.cape, c.observable);
      res.startYear = s;
      if (res.complete || !res.success) cycles.push(res); // fully observed, or a known failure
      else indeterminate++;                               // outlived the data; unknowable
    }
    // A rate needs at least one cycle we watched for the WHOLE horizon.
    // Without that the kept set is, by construction, nothing but known
    // failures, so the rate is identically 0 however good the plan is -- and
    // the horizon field goes inert (years 99..155 all reported a confident red
    // "0.0%" for a 1928-start allocation). Removing the old lastStart guard is
    // what exposed this; restore it in terms of what actually got observed.
    const fullCycles = cycles.filter(function (c) { return c.complete; }).length;
    if (!cycles.length || fullCycles === 0) return emptySummary(N);
    const summary = summarize(p, cycles, { mode: "historical" });
    // The KEPT set is not contiguous: past the full-data range it holds only
    // the starts that ran dry, while still-solvent ones are left out. Quoting
    // first..last-kept therefore implied years were judged that were not (a
    // 60-year plan read "1871-1973" with 1970-72 silently missing). So report
    // the range that IS contiguous -- every start with a full horizon of data,
    // all of them judged -- and name the later failures separately. Naming
    // them also makes the failures more visible, never less.
    summary.startYears = { first: cycles[0].startYear, last: lastYear - N + 1 };
    summary.laterFailedStarts = cycles
      .filter(function (c) { return !c.complete; })
      .map(function (c) { return c.startYear; });
    // Start years whose plan outlives the data and that were still solvent when
    // it ran out. Surfaced so the denominator is never silently narrower than
    // the history actually available.
    summary.indeterminate = indeterminate;
    summary.fullCycles = fullCycles;
    summary.truncatedFailures = cycles.length - fullCycles;
    return summary;
  }

  // Year-by-year detail for ONE historical cycle: the same cycleInputs and the
  // same simulateCycle as the backtest, with tracing switched on, so every row
  // agrees with the charts to the cent. Rows stop at the year the money ran
  // out, or where the data ends for a start year too recent to finish.
  // Returns null for a start year the plan's inputs cannot cover.
  function traceHistorical(p, data, startYear) {
    const yrs = data.years;
    if (!(startYear >= firstStartYear(p, data)) || startYear > yrs[yrs.length - 1]) return null;
    const c = cycleInputs(p, data, startYear), rows = [];
    const res = simulateCycle(p, c.ret, c.infl, c.cape, c.observable, rows);
    return {
      startYear, rows, success: res.success, failedYear: res.failedYear,
      complete: res.complete, observedYears: res.observedYears, years: p.years,
    };
  }

  // Bisection solver: max initial spending whose success rate >= target.
  // `runner` is the engine to optimize against (historical or Monte Carlo). A
  // fixed-seed Monte Carlo runner makes success(spending) monotonic, so the
  // bisection converges. onProgress(0..1) fires once per iteration.
  // `iters` trades precision for runs: each one halves the bracket, and `lo` is
  // only ever a spending level that PASSED, so fewer iterations can make the
  // answer slightly lower (the safe side), never higher.
  // Capped here, not by the caller: each iteration is a full engine run, so the
  // count is a work bound and must hold whatever is passed in.
  const MAX_SOLVE_ITERS = 40;
  function solveSpending(p, data, target, runner, onProgress, iters) {
    runner = runner || runHistorical;
    iters = iters > 0 ? Math.min(MAX_SOLVE_ITERS, Math.round(iters)) : 28;
    let lo = 0, hi = p.initialValue; // nobody sustainably spends the whole portfolio/yr
    for (let it = 0; it < iters; it++) {
      const mid = (lo + hi) / 2;
      const pp = Object.assign({}, p, {
        spending: Object.assign({}, p.spending, { strategy: "constant", initial: mid }),
      });
      if (runner(pp, data).successRate >= target) lo = mid;
      else hi = mid;
      if (onProgress) onProgress((it + 1) / iters);
    }
    return lo;
  }

  /*
   * Percent-of-portfolio guardrail solver. The caller fixes ONE spending bound
   * (a floor OR a ceiling, in today's $, on p.spending) plus a target success
   * rate; this solves for the OTHER bound by bisection.
   *
   * Both directions are monotone, which is what makes the bisection valid:
   *   - success is NON-INCREASING in the floor (a higher guaranteed minimum
   *     forces over-spending in bad sequences -> more ruin), and
   *   - success is NON-INCREASING in the ceiling (a higher cap lets good-year
   *     spending run, leaving a thinner buffer for later -> equal or more ruin).
   * A fixed-seed Monte Carlo `runner` keeps success(x) deterministic & monotone
   * exactly as solveSpending relies on.
   *
   * opts = { solveFor:"floor"|"ceiling", target, runner?, iters?, onProgress? }
   * Returns one of:
   *   { feasible:true, solveFor, target, value }                  // the solved bound
   *   { feasible:true, solveFor, target, value, atCap:true }      // floor hit the ceiling (=> constant spend)
   *   { feasible:true, solveFor, target, value:Infinity, unbounded:true } // ceiling: target met even uncapped
   *   { feasible:false, solveFor, target, reason, bestSuccess }   // can't be done; reason in {target,floorTooHigh}
   */
  function solveGuardrail(p, data, opts) {
    opts = opts || {};
    const runner = opts.runner || runHistorical;
    const target = opts.target;
    const solveFor = opts.solveFor;
    const iters = opts.iters > 0 ? Math.min(MAX_SOLVE_ITERS, Math.round(opts.iters)) : 30;
    const onProgress = opts.onProgress;
    // Always solve against the percentage strategy (the only one with guardrails
    // that drive failure); carry over the caller's given floor/ceiling.
    const base = Object.assign({}, p.spending, { strategy: "percent" });

    function successAt(x) {
      const sp = Object.assign({}, base);
      sp[solveFor] = x;
      return runner(Object.assign({}, p, { spending: sp }), data).successRate;
    }
    function bisect(lo, hi) {
      for (let it = 0; it < iters; it++) {
        const mid = (lo + hi) / 2;
        if (successAt(mid) >= target) lo = mid; else hi = mid;
        if (onProgress) onProgress((it + 1) / iters);
      }
      return lo; // largest x we proved still meets the target
    }

    let out;
    if (solveFor === "floor") {
      // Floor lives in [0, hiCap]; it can never exceed the ceiling (a floor above
      // the cap is contradictory). success(0) is the best you can do.
      const hiCap = base.ceiling != null ? base.ceiling : p.initialValue;
      const sBest = successAt(0);
      if (sBest + 1e-12 < target) out = { feasible: false, reason: "target", bestSuccess: sBest };
      else if (successAt(hiCap) >= target) out = { feasible: true, value: hiCap, atCap: true };
      else out = { feasible: true, value: bisect(0, hiCap) };
    } else {
      // Ceiling lives in [floor, BIG]; BIG is large enough to be effectively no
      // cap (spending is bounded by the portfolio anyway). Capping at the floor
      // gives constant spending = the best achievable success.
      const floor = base.floor != null ? base.floor : 0;
      const BIG = (p.initialValue > 0 ? p.initialValue : 1e7) * 50;
      const sCapped = successAt(floor);
      if (sCapped + 1e-12 < target) out = { feasible: false, reason: "floorTooHigh", bestSuccess: sCapped };
      else if (successAt(BIG) >= target) out = { feasible: true, value: Infinity, unbounded: true };
      else out = { feasible: true, value: bisect(floor, BIG) };
    }
    out.solveFor = solveFor;
    out.target = target;
    return out;
  }

  // ---------- return adjustments (sensitivity / "haircut") ----------
  // Shift one or more asset classes' annual returns by a fixed amount, e.g.
  // stocks -0.25%/yr and bonds +0.25%/yr, to ask "what if history was too
  // generous to equities?" -- the standard way to stress a backtest against
  // today's valuations or yields.
  //
  // Arithmetic, applied per year to the NOMINAL return, because that is the
  // quantity the dataset holds and it keeps the maths explainable: a 0.25%
  // haircut lowers every year's NOMINAL return by exactly 0.25 points. The
  // real return falls by a/(1+i), very slightly less -- 0.243 points at 3%
  // inflation, 0.221 in 1979 -- because the engine deflates geometrically
  // (port / cumInfl) rather than subtracting inflation.
  //
  // Deliberately NOT compounded or scaled by horizon -- a constant offset is
  // what users mean by "0.25% less every year", and anything cleverer would be
  // a model of our own invention sitting on top of the historical record.
  //
  // `adj` maps a series key to a decimal offset (0.0025 = +0.25%/yr). Returns a
  // NEW object sharing every untouched array, so callers can hand it straight
  // to the engine; DATA itself is never mutated. nulls (years before an asset's
  // series begins) stay null so validStartOffset still finds the right start.
  // Each adjusted return is floored at -1: an asset can lose everything in a
  // year, but a return below -100% would drive the balance negative, which no
  // amount of rebalancing could represent.
  function adjustReturns(data, adj) {
    if (!adj) return data;
    let any = false;
    for (const k in adj) if (adj[k]) { any = true; break; }
    if (!any) return data;
    const out = Object.assign({}, data);
    for (let i = 0; i < ASSETS.length; i++) {
      const key = ASSETS[i], a = adj[key];
      if (!a || !data[key]) continue;
      out[key] = data[key].map(function (r) {
        return r == null || isNaN(r) ? r : Math.max(-1, r + a);
      });
    }
    return out;
  }

  SWR.core = {
    ASSETS, weightedReturn, simulateCycle, summarize, runHistorical,
    solveSpending, solveGuardrail, histogram, histogramLog, validStartOffset, capeRate,
    bucketInterest, adjustReturns, traceHistorical, firstStartYear,
  };
})(typeof self !== "undefined" ? self : this);
