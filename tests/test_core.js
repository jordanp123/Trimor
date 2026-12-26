// Headless engine tests. Run with: sh tests/run.sh   (uses macOS JavaScriptCore)
var pass = 0, fail = 0;
function assert(cond, msg) {
  if (cond) pass++;
  else { fail++; console.log("  FAIL: " + msg); }
}
function near(a, b, tol) { return Math.abs(a - b) <= tol; }
function money(x) { return "$" + Math.round(x); }

var data = self.SWR_DATA;
var core = self.SWR.core, stats = self.SWR.stats;
console.log("data: " + data.years[0] + "-" + data.years[data.years.length - 1] +
  " (" + data.years.length + " yrs)");

function P(over) {
  return Object.assign({
    initialValue: 1000000, years: 30,
    allocation: { stocks: 0.75, bonds: 0.25 },
    feeRate: 0, taxRate: 0,
    spending: { strategy: "constant", initial: 40000 },
    incomes: [], adjustments: [],
  }, over || {});
}
// Convenience: build params + run the historical engine against the bundled data.
function H(over) { return core.runHistorical(P(over), data); }

// 1) The classic 4% rule should land in the mid-90s % historically.
var r = H();
console.log("4% 75/25 30yr: success=" + (r.successRate * 100).toFixed(1) + "% over " +
  r.total + " cycles; medianRealEnd=" + money(r.endingReal.median) +
  "; worst start=" + r.representative.worst.startYear);
assert(r.successRate > 0.9 && r.successRate < 0.99, "4% success in 90-99% (" + (r.successRate * 100).toFixed(1) + "%)");
assert(r.total === data.years.length - 30 + 1, "cycle count = N-window+1");
assert(r.bands.median.length === 31, "fan has N+1 points");

// 1b) Extended history (1871+) + allocation-driven start range + 5th percentile.
assert(data.years[0] === 1871 && data.years[data.years.length - 1] === 2025, "data spans 1871-2025");
assert(r.startYears && r.startYears.first === 1871, "stocks/bonds cycles start at 1871 (got " + (r.startYears && r.startYears.first) + ")");
assert(r.endingReal.p5 != null && r.endingReal.p5 <= r.endingReal.p10, "5th percentile present and <= 10th");
var rgold = H({ allocation: { stocks: 0.6, bonds: 0.2, gold: 0.2 } });
console.log("gold-incl allocation: cycles start " + rgold.startYears.first + ", " + rgold.total + " cycles");
assert(rgold.startYears.first === 1928, "gold allocation auto-restricts start to 1928 (got " + rgold.startYears.first + ")");
assert(rgold.total === 98 - 30 + 1, "gold cycle count = 1928-2025 window (69)");

// 2) Zero spending can never fail.
assert(H({ spending: { strategy: "constant", initial: 0 }, allocation: { stocks: 1 } }).successRate === 1,
  "0 spend => 100% success");

// 3) Absurd spending always fails.
assert(H({ spending: { strategy: "constant", initial: 600000 } }).successRate === 0,
  "60% spend => 0% success");

// 4) Percentage-of-portfolio mathematically cannot deplete.
assert(H({ spending: { strategy: "percent", percent: 0.04 } }).successRate === 1,
  "percent-of-portfolio never depletes");

// 5) VPW and Guyton-Klinger run and are also non-depleting / higher-success than constant.
var rv = H({ spending: { strategy: "vpw", vpwReturn: 0.034 } });
assert(rv.successRate === 1, "VPW never depletes (" + (rv.successRate * 100).toFixed(0) + "%)");
// Help claim: a higher assumed real return front-loads spending -- larger
// first-year withdrawal AND a lower median real ending balance (spent sooner).
var vLo = H({ spending: { strategy: "vpw", vpwReturn: 0.02 } });
var vHi = H({ spending: { strategy: "vpw", vpwReturn: 0.05 } });
assert(vHi.spending.firstYear > vLo.spending.firstYear && vHi.endingReal.median < vLo.endingReal.median,
  "higher VPW assumed return front-loads spending (yr1 $" + Math.round(vLo.spending.firstYear) + "->$" + Math.round(vHi.spending.firstYear) +
  ", medEnd $" + Math.round(vLo.endingReal.median) + "->$" + Math.round(vHi.endingReal.median) + ")");

// 5b) Lowest-balance (drawdown trough) stats: each cycle's min real balance.
// Pathwise min <= ending and <= starting value, so the aggregates must obey
// the same dominance; a failing scenario's worst trough is exactly $0.
assert(r.lowestReal && r.lowestReal.median <= r.endingReal.median + 1e-9,
  "lowest-balance median <= ending median (pathwise dominance)");
assert(r.lowestReal.max <= 1000000 + 1e-9, "no cycle's lowest exceeds the starting value");
assert(r.lowestReal.min === 0, "the 4% baseline HAS failures, so its worst trough is exactly $0");
var rSafe = H({ spending: { strategy: "constant", initial: 30000 } });
assert(rSafe.successRate === 1 && rSafe.lowestReal.min > 0,
  "an all-surviving plan's worst trough stays above $0 (min $" + Math.round(rSafe.lowestReal.min) + ")");

// 5b2) incomeFloor: the risk a self-limiting strategy actually carries. Its
// success rate is ~always 100% (it spends a share of what it holds, so it
// can't hit zero) -- which made a reckless 8%/yr plan score the same perfect
// green as a sane 4% one. The floor ratio must separate them.
(function () {
  var p4 = H({ spending: { strategy: "percent", percent: 0.04 } });
  var p8 = H({ spending: { strategy: "percent", percent: 0.08 } });
  assert(p4.successRate === 1 && p8.successRate === 1,
    "both percentage plans still show 100% 'success' (the metric that misleads)");
  assert(p4.spending.incomeFloor && p8.spending.incomeFloor, "incomeFloor is reported for percentage plans");
  assert(p8.spending.incomeFloor.p10 < p4.spending.incomeFloor.p10,
    "8%/yr has a WORSE rough-case income floor than 4%/yr (" +
    Math.round(p8.spending.incomeFloor.p10 * 100) + "% vs " + Math.round(p4.spending.incomeFloor.p10 * 100) + "% of year one)");
  assert(p8.spending.incomeFloor.p10 < 0.5,
    "the 8%/yr plan's floor lands in the red band (<50% of year one), so the headline can't call it safe");
  // Ratios are shares of year one: bounded, ordered, and 1.0 when income never dips.
  ["median", "p10", "min"].forEach(function (k) {
    assert(p4.spending.incomeFloor[k] > 0 && p4.spending.incomeFloor[k] <= 1.0001,
      "incomeFloor." + k + " is a fraction of year one (" + p4.spending.incomeFloor[k].toFixed(3) + ")");
  });
  assert(p4.spending.incomeFloor.min <= p4.spending.incomeFloor.p10 + 1e-9 &&
         p4.spending.incomeFloor.p10 <= p4.spending.incomeFloor.median + 1e-9,
    "incomeFloor percentiles are ordered min <= p10 <= median");
  // A constant-dollar plan never cuts spending, so its floor is exactly year one.
  var cst = H({ spending: { strategy: "constant", initial: 30000 } });
  assert(Math.abs(cst.spending.incomeFloor.median - 1) < 1e-9,
    "constant-dollar spending never dips: floor == 100% of year one");
})();

// 5c) Representative cycles are ranked on REAL ending value, so the Worst/Best
// case blocks agree with the Minimum/Maximum stats shown beside them and the
// chart's highlighted lines really are the extremes of the displayed (real)
// view. Ranking on NOMINAL used to pick different cycles entirely, because
// 30-year cumulative inflation varies ~1.5x-3.7x by start year.
(function () {
  function repOK(s, label) {
    assert(Math.abs(s.representative.worst.endValueReal - s.endingReal.min) < 0.01,
      label + ": worst case IS the minimum real ending ($" +
      Math.round(s.representative.worst.endValueReal) + " vs $" + Math.round(s.endingReal.min) + ")");
    assert(Math.abs(s.representative.best.endValueReal - s.endingReal.max) < 0.01,
      label + ": best case IS the maximum real ending ($" +
      Math.round(s.representative.best.endValueReal) + " vs $" + Math.round(s.endingReal.max) + ")");
    // The median block must pick a real cycle, so with an even cycle count it
    // lands on one of the two straddling the interpolated percentile -- close,
    // never the old multi-million-dollar gap.
    assert(s.representative.median.endValueReal >= s.endingReal.p25 &&
           s.representative.median.endValueReal <= s.endingReal.p75,
      label + ": median case sits in the interquartile range ($" +
      Math.round(s.representative.median.endValueReal) + ")");
  }
  // A FINAL-YEAR SHORTFALL IS A FAILURE. The production report behind this
  // scenario read "97.7% success, Worst case 1965 Survived": 1965 could not pay
  // its spending floor in its 24th and last year, ended at $0, and was scored
  // as a success because running out in the final year once "completed the
  // plan". A 24-year plan has to pay for all 24 years, so 1965 now fails and
  // the rate is 128 of 132.
  var reported = core.runHistorical(P({
    initialValue: 600000, years: 24, allocation: { stocks: 0.7, bonds: 0.3 }, feeRate: 0.0005,
    spending: { strategy: "percent", percent: 0.05, floor: 27000, ceiling: 33000, monthly: true },
  }), data);
  assert(reported.failed === 4 && reported.total === 132,
    "the reported scenario fails 4 of 132 cycles, 1965 among them (got " + reported.failed + " of " + reported.total + ")");
  var t1965 = core.traceHistorical(P({
    initialValue: 600000, years: 24, allocation: { stocks: 0.7, bonds: 0.3 }, feeRate: 0.0005,
    spending: { strategy: "percent", percent: 0.05, floor: 27000, ceiling: 33000, monthly: true },
  }), data, 1965);
  assert(t1965.success === false && t1965.failedYear === 23 && t1965.rows[23].ranOut === true && t1965.rows[23].shortfall > 0,
    "1965 runs out in its final year (24) and is a failure, not a survivor");
  assert(reported.representative.worst.success === false,
    "worst case is a FAILED cycle when failures exist (got " + reported.representative.worst.startYear +
    ", success=" + reported.representative.worst.success + ")");
  // Among failures, the earliest ruin is the worst one to show.
  var earliest = Math.min.apply(null, reported.sampleSeries.filter(function (c) { return !c.success; })
    .map(function (c) { return c.failedYear; }));
  assert(reported.representative.worst.failedYear === earliest,
    "worst case is the cycle that ran dry earliest (yr " + (earliest + 1) + ")");
  // Outside VPW, ending at $0 always means the money ran out: no cycle may both
  // "survive" and end with nothing.
  [reported, core.runHistorical(P({ allocation: { stocks: 0.25, bonds: 0.75 }, feeRate: 0.001 }), data),
   core.runHistorical(P({ spending: { strategy: "guyton", initial: 55000, guard: 0.2, gkAdjust: 0.1 } }), data)].forEach(function (s, k) {
    var zeroSurvivors = s.sampleSeries.filter(function (c) { return c.success && c.realSeries[s.years] < 0.01; }).length;
    assert(zeroSurvivors === 0, "non-VPW plan " + k + ": no cycle survives with $0 left (" + zeroSurvivors + ")");
  });
  // The old convention scored a plan that funded N-1 of its N years as a
  // success, so every "N-year" rate was really the (N-1)-year one. Pin the
  // corrected figures: 25/75 at 4% is 99 of 126 (was 106), and a one-year plan
  // that cannot pay for its one year fails.
  var bondHeavy = core.runHistorical(P({ allocation: { stocks: 0.25, bonds: 0.75 }, feeRate: 0.001 }), data);
  assert(bondHeavy.succeeded === 99 && bondHeavy.total === 126,
    "25/75 4% 30yr: 99 of 126 cycles pay for all thirty years (got " + bondHeavy.succeeded + " of " + bondHeavy.total + ")");
  var oneYear = core.simulateCycle(P({ years: 1, initialValue: 30000 }), { stocks: [0.1], bonds: [0.05] }, [0.03]);
  assert(oneYear.success === false && oneYear.failedYear === 0, "a $30k portfolio cannot fund a one-year $40k plan");
  // NaN must never read as survival: every comparison with NaN is false, so a
  // nonsensical input used to skip the shortfall test and "last" all 30 years.
  var nanPlan = core.simulateCycle(P({ spending: { strategy: "vpw", vpwReturn: -1 } }),
    { stocks: new Array(30).fill(0.07), bonds: new Array(30).fill(0.03) }, new Array(30).fill(0.03));
  assert(nanPlan.success === false && nanPlan.failedYear === 0, "a NaN withdrawal fails the year instead of passing it");

  // Ties at $0 still happen under VPW, whose survivors spend their last dollar
  // in the final year by design: with a floor, failures and survivors ALL end
  // at exactly $0, so ranking on ending value alone could hand the Worst-case
  // slot to a "Survived" cycle or the Best-case slot to a failed one.
  var tie = core.runHistorical(P({ feeRate: 0.001, spending: { strategy: "vpw", vpwReturn: 0.034, floor: 60000 } }), data);
  assert(tie.succeeded > 0 && tie.failed > 0 && tie.endingReal.max < 0.01,
    "VPW+floor has survivors, failures, and every cycle ending at $0 (" + tie.succeeded + " / " + tie.failed + ")");
  assert(tie.representative.worst.success === false,
    "worst case is a FAILED cycle even though everything ties at $0 (got " + tie.representative.worst.startYear + ")");
  assert(tie.representative.best.success === true,
    "best case is a SURVIVING cycle whenever any survived (got " +
    tie.representative.best.startYear + ", success=" + tie.representative.best.success + ")");
  // VPW without a floor: every cycle lasts and ends at $0, so all of them tie, and what
  // they paid out decides. Rounding noise used to: it could name one start year as the
  // worst AND the best case. Checked against the year-by-year table's own figures.
  (function () {
    var p = P({ feeRate: 0.001, spending: { strategy: "vpw", vpwReturn: 0.034 } });
    var s = core.runHistorical(p, data), rep = s.representative;
    var paid = {}, all = s.sampleSeries.map(function (c) {
      var rows = core.traceHistorical(p, data, c.startYear).rows;
      paid[c.startYear] = rows.reduce(function (sum, y) { return sum + y.spend / y.deflStart; }, 0) / rows.length;
      return paid[c.startYear];
    }).sort(function (a, b) { return a - b; });
    assert(all.length === s.total && s.failed === 0 && s.endingReal.max < 0.01, "VPW: all " + s.total + " cycles last and end at $0");
    [["worst", 0], ["median", Math.floor(s.total / 2)], ["best", s.total - 1]].forEach(function (k) {
      var c = rep[k[0]];
      assert(near(paid[c.startYear], all[k[1]], 0.01) && near(c.meanSpend, all[k[1]], 0.01),
        "VPW's " + k[0] + " case is the one that paid out " + money(all[k[1]]) + " a year (" + c.startYear + ": " + money(paid[c.startYear]) + ")");
    });
    assert(all[s.total - 1] > 1.5 * all[0], "...and they are far apart (" + money(all[0]) + " to " + money(all[s.total - 1]) + ")");
  })();
  // The whole order on made-up cycles: first those that ran dry, the earliest first, then
  // by what is left, and only if that is equal to the cent by what was paid out.
  (function () {
    var C = function (name, failedYear, left, spent) {
      return { startYear: name, success: failedYear < 0, failedYear: failedYear, endValue: left, endValueReal: left,
        series: [100, 90, 80, left], realSeries: [100, 90, 80, left], realWithdrawals: [spent, spent, spent], floorYears: 0 };
    };
    var order = [C("dry in 1", 0, 0, 90), C("dry in 3", 2, 0, 5), C("nothing left, paid 40", -1, 0.004, 40),
      C("nothing left, paid 50", -1, 0, 50), C("a cent left, paid 10", -1, 0.01, 10), C("500 left, paid 1", -1, 500, 1)];
    var ok = true, tried = 0;
    for (var from = 0; from < order.length; from++) for (var to = from + 1; to <= order.length; to++) {
      var part = order.slice(from, to), mid = part[Math.floor(part.length / 2)].startYear;
      [part, part.slice().reverse(), part.slice(1).concat(part[0])].forEach(function (cycles) {
        var r = core.summarize(P({ years: 3 }), cycles, {}).representative; tried++;
        if (r.worst.startYear !== part[0].startYear || r.median.startYear !== mid || r.best.startYear !== part[part.length - 1].startYear) {
          ok = false; console.log("    " + [r.worst.startYear, r.median.startYear, r.best.startYear].join(" | "));
        }
      });
    }
    assert(ok, "worst, median and best follow that order, whatever order the cycles come in (" + tried + " tries)");
  })();
  // A floor nothing can pay fails everywhere -- including the cycles that once
  // "survived" only by running out in their final year (1971 was the "best").
  var grim = core.runHistorical(P({
    allocation: { stocks: 0.5, gold: 0.5 }, feeRate: 0.001,
    spending: { strategy: "percent", percent: 0.04, floor: 90000 },
  }), data);
  assert(grim.succeeded === 0 && grim.failed === grim.total && grim.total > 0,
    "a $90k floor on a 4% plan fails every cycle (" + grim.failed + " of " + grim.total + ")");

  // VPW with a floor must register ruin even at ZERO fees. VPW used to be
  // clamped to the balance unconditionally, so a zero-fee VPW+floor plan
  // coasted at $0 forever: 0 failures, income floor 0%, every cycle "Survived"
  // while the floor went unpaid. (With fees > 0 the fee tipped need over port,
  // which masked the bug.)
  var vf = core.runHistorical(P({
    feeRate: 0,
    spending: { strategy: "vpw", vpwReturn: 0.034, floor: 60000 },
  }), data);
  assert(vf.failed > 0, "zero-fee VPW+floor registers real failures (" + vf.failed + ")");
  assert(vf.representative.worst.success === false, "...and its worst case is a failed cycle");
  assert(vf.spending.incomeFloor.min > 0.99,
    "...with the floor honored until ruin, not decayed to $0 (min ratio " +
    vf.spending.incomeFloor.min.toFixed(2) + ")");
  var vnf = core.runHistorical(P({
    feeRate: 0,
    spending: { strategy: "vpw", vpwReturn: 0.034 },
  }), data);
  assert(vnf.failed === 0, "floorless VPW still completes by design (0 failures, got " + vnf.failed + ")");

  // ---- Horizon accounting: a longer plan must never score BETTER ------------
  // Reported from use: 60 years showed a higher success rate than 50. Cause: a
  // 60-year cycle cannot start after 1966, so the 1967-69 stagflation cohort --
  // among the worst starts on record -- dropped out of the sample entirely and
  // the longer plan looked safer. Measured old behaviour: 55yr 81.2%, 60yr
  // 82.3%, 65yr 84.6%.
  //
  // Fixed by running every start year for as long as history allows: a cycle
  // that ran dry is a known failure at any horizon at least that long (once the
  // balance is $0 it stays $0), while one still solvent when the data ended is
  // reported as indeterminate and left out of the rate.
  (function () {
    function at(N) {
      return core.runHistorical(P({ years: N, spending: { strategy: "constant", initial: 40000 } }), data);
    }
    var h50 = at(50), h55 = at(55), h60 = at(60), h65 = at(65);
    assert(h60.successRate <= h50.successRate,
      "60yr is not safer than 50yr (" + (h60.successRate * 100).toFixed(1) + "% vs " +
      (h50.successRate * 100).toFixed(1) + "%)");
    assert(h65.successRate <= h60.successRate && h60.successRate <= h55.successRate,
      "success falls as the horizon grows (55/60/65 = " +
      [h55, h60, h65].map(function (x) { return (x.successRate * 100).toFixed(1); }).join("/") + ")");

    // The 1967-73 cohort must still be IN the 60-year sample, as known failures.
    assert(h60.truncatedFailures > 0,
      "60yr keeps start years that ran dry before the data ended (" + h60.truncatedFailures + ")");
    // The quoted range must be CONTIGUOUS and fully judged. It used to be
    // first..last-KEPT (1871-1973 at 60yr), which implied 1970-72 had been
    // judged when they were silently excluded. Now the range is exactly the
    // starts with a full horizon of data, and every later start that ran dry
    // is named separately.
    var lastFull = data.years[data.years.length - 1] - 60 + 1;
    assert(h60.startYears.last === lastFull,
      "the quoted range ends at the last start with a full 60 years of data (" + h60.startYears.last + ")");
    assert(h60.fullCycles === h60.startYears.last - h60.startYears.first + 1,
      "...and every start inside it was fully observed and judged (no holes)");
    var lf = h60.laterFailedStarts;
    assert(lf.length === h60.truncatedFailures && lf.length > 0,
      "later starts that ran dry are named, one per truncated failure (" + lf.join(",") + ")");
    assert(lf.every(function (y) { return y > h60.startYears.last; }),
      "...all of them AFTER the contiguous range, so 'later' is literally true");
    assert(lf.every(function (y, i) { return i === 0 || y > lf[i - 1]; }),
      "...in chronological order");
    var late = h60.sampleSeries.filter(function (c) { return c.startYear > 1966; });
    assert(late.length > 0 && late.every(function (c) { return !c.success; }),
      "every post-1966 start in the 60yr sample is a definite failure");
    assert(late.every(function (c) { return c.realSeries.length === h60.years + 1 && c.realSeries[h60.years] === 0; }),
      "...and each is zero-padded to the full horizon, so charts/percentiles are unaffected");

    // Accounting must balance: every start year is counted exactly once.
    // Data-relative, not data.years.length: the loop starts at the first year
    // every ALLOCATED asset has, so the identity is years - validStartOffset.
    // The old form passed only because this case uses the default 75/25.
    var scanned60 = data.years.length - core.validStartOffset(
      P({ years: 60, spending: { strategy: "constant", initial: 40000 } }), data);
    assert(h60.fullCycles + h60.truncatedFailures + h60.indeterminate === scanned60,
      "cycle accounting balances (" + h60.fullCycles + "+" + h60.truncatedFailures + "+" +
      h60.indeterminate + " over " + scanned60 + " scanned start years)");

    // Short horizons are unchanged: no post-1997 start has run dry yet, so the
    // canonical numbers must not move.
    var h30 = at(30);
    // Data-relative so a yearly data refresh does not fail this spuriously.
    var expect30 = data.years.length - 30 + 1;
    assert(h30.truncatedFailures === 0 && h30.fullCycles === expect30,
      "30yr accounting unchanged (" + expect30 + " full cycles, 0 truncated failures)");

    // A truncated cycle is drawn only if it ran dry INSIDE observed history, so
    // everything past its failure -- including any years past the end of the
    // data -- is the certain $0 of a broke portfolio, never a guess about
    // markets we have no data for. Hiding or fading that tail would make a
    // failure look softer than it is, so the invariant is pinned instead.
    [[40000, 60], [60000, 45], [50000, 75]].forEach(function (t) {
      var r = core.runHistorical(P({ years: t[1], spending: { strategy: "constant", initial: t[0] } }), data);
      r.sampleSeries.filter(function (c) { return !c.complete; }).forEach(function (c) {
        assert(!c.success && c.failedYear + 1 <= c.observedYears,
          "truncated " + c.startYear + " is drawn only because it failed inside observed data");
        var tail = c.realSeries.slice(c.failedYear + 1);
        assert(tail.every(function (v) { return v === 0; }),
          "...and its tail after the failure is exactly $0 (" + c.startYear + ", " + t[1] + "yr)");
      });
    });

    // A horizon with NO fully-observed cycle must report insufficient data, not
    // a confident 0%. Dropping the old lastStart guard made years 99..155 with
    // a 1928-start asset all render an identical red "0.0%", and the years
    // field stopped having any effect at all.
    [110, 130, 155].forEach(function (N) {
      var g = core.runHistorical(P({ years: N, allocation: { stocks: 0.6, bonds: 0.2, gold: 0.2 },
        spending: { strategy: "constant", initial: 60000 } }), data);
      assert(g.insufficient === true,
        "years=" + N + " with a 1928-start asset reports insufficient data, not 0%");
    });
    var ok98 = core.runHistorical(P({ years: 98, allocation: { stocks: 0.6, bonds: 0.2, gold: 0.2 },
      spending: { strategy: "constant", initial: 60000 } }), data);
    assert(!ok98.insufficient && ok98.fullCycles >= 1,
      "...while a horizon with at least one complete cycle still reports (" +
      ok98.fullCycles + " full)");

    // Plan length still drives the strategies: a truncated cycle budgets for the
    // FULL horizon, so VPW's factor must not shorten just because data ran out.
    // VPW's draw depends on N (yrsLeft = N - i), so lengthening the plan can
    // lower the draw enough to move a start year from counted-failure to
    // dropped-indeterminate -- removing a failure from the denominator and
    // letting a LONGER plan score better. Censoring cannot fix this: the
    // outcome genuinely is unknown. Pin it as a known, bounded limitation
    // rather than pretending the invariant is universal.
    var v32 = core.runHistorical(P({ years: 32,
      spending: { strategy: "vpw", vpwReturn: 0.034, floor: 50000 } }), data);
    var v33 = core.runHistorical(P({ years: 33,
      spending: { strategy: "vpw", vpwReturn: 0.034, floor: 50000 } }), data);
    assert(v32.spending.firstYear > 0 && v33.spending.firstYear > 0,
      "VPW over truncated horizons still produces a plan");
    assert(Math.abs(v33.successRate - v32.successRate) < 0.02,
      "N-dependent spending keeps the horizon anomaly BOUNDED (<2pp): 32yr " +
      (v32.successRate * 100).toFixed(2) + "% vs 33yr " + (v33.successRate * 100).toFixed(2) + "%");
  })();

  // ---- income tax, the Social Security cut, and the year-by-year trace -------
  (function () {
    function plan(o) {
      return P(Object.assign({ years: 30, spending: { strategy: "constant", initial: 70000 } }, o));
    }
    var pension = { amount: 30000, start: 1, end: 30, cola: true };

    // Income used to be treated as already after tax. With a 20% rate, a $30k
    // gross pension must now count as $24k, exactly as if it had been netted.
    var taxed = core.runHistorical(plan({ taxRate: 0.2, incomes: [pension] }), data);
    var netted = core.runHistorical(plan({ taxRate: 0.2,
      incomes: [Object.assign({}, pension, { amount: 24000, taxed: false })] }), data);
    assert(Math.abs(taxed.successRate - netted.successRate) < 1e-12,
      "a taxed $30k pension at 20% behaves exactly like $24k net (" +
      (taxed.successRate * 100).toFixed(1) + "%)");
    var untaxed = core.runHistorical(plan({ taxRate: 0.2,
      incomes: [Object.assign({}, pension, { taxed: false })] }), data);
    assert(untaxed.successRate > taxed.successRate,
      "marking it tax-free restores the old (higher) result: " +
      (untaxed.successRate * 100).toFixed(1) + "% vs " + (taxed.successRate * 100).toFixed(1) + "%");
    assert(Math.abs(core.runHistorical(plan({ taxRate: 0, incomes: [pension] }), data).successRate -
      core.runHistorical(plan({ taxRate: 0, incomes: [Object.assign({}, pension, { taxed: false })] }), data).successRate) < 1e-12,
      "with no tax rate, taxed and untaxed income are identical");

    // One-time inflows stay untaxed (an inheritance is not federally taxed),
    // but can opt in.
    var inh = { kind: "income", amount: 200000, start: 10, end: 10, cola: false };
    // At $40k (4%) the median cycle survives, so the inflow's tax shows up in the
    // ending balance; at the $70k used above nearly every cycle fails and both
    // medians are $0, which would hide any difference.
    var spend40 = { strategy: "constant", initial: 40000 };
    var aDefault = core.runHistorical(plan({ taxRate: 0.3, spending: spend40, adjustments: [inh] }), data);
    var aTaxed = core.runHistorical(plan({ taxRate: 0.3, spending: spend40,
      adjustments: [Object.assign({}, inh, { taxed: true })] }), data);
    assert(aTaxed.endingReal.median < aDefault.endingReal.median,
      "a one-time inflow is untaxed by default and taxed only when marked");

    // Social Security cut: SS rows only, from the cut year on.
    var ssRow = { amount: 30000, start: 1, end: 30, cola: true, ss: true };
    var cut = { fromYear: 7, factor: 0.78 };
    var full = core.runHistorical(plan({ incomes: [ssRow] }), data);
    var cutRun = core.runHistorical(plan({ incomes: [ssRow], ssCut: cut }), data);
    assert(cutRun.successRate <= full.successRate && cutRun.endingReal.median < full.endingReal.median,
      "cutting Social Security to 78% lowers results (" + (full.successRate * 100).toFixed(1) +
      "% -> " + (cutRun.successRate * 100).toFixed(1) + "%)");
    var pensionOnly = core.runHistorical(plan({ incomes: [pension] }), data);
    assert(core.runHistorical(plan({ incomes: [pension], ssCut: cut }), data).successRate === pensionOnly.successRate,
      "the cut leaves non-Social-Security income alone");
    assert(core.runHistorical(plan({ incomes: [ssRow], ssCut: { fromYear: 7, factor: 1 } }), data).successRate === full.successRate,
      "a 100% factor is no cut at all");

    // The trace must reproduce the backtest TO THE CENT, in every start year,
    // because it is the same code path -- and the table is only trustworthy if so.
    var tp = plan({ taxRate: 0.15, feeRate: 0.004, incomes: [ssRow, pension], ssCut: cut,
      adjustments: [{ kind: "expense", amount: 15000, start: 3, end: 8, cola: true }] });
    var bt = core.runHistorical(tp, data), worstDiff = 0, rowsChecked = 0, ranOutSeen = 0;
    bt.sampleSeries.forEach(function (c) {
      var tr = core.traceHistorical(tp, data, c.startYear);
      tr.rows.forEach(function (row) {
        rowsChecked++;
        worstDiff = Math.max(worstDiff, Math.abs(row.end - c.series[row.year]));
        if (row.ranOut) ranOutSeen++;
      });
      if (!c.success) assert(tr.rows[tr.rows.length - 1].ranOut && tr.rows.length === c.failedYear + 1,
        "trace of " + c.startYear + " stops in the year the money ran out");
    });
    assert(rowsChecked > 1000 && worstDiff < 0.005,
      "trace end balances equal the backtest's series in every row (" + rowsChecked +
      " rows, worst diff $" + worstDiff.toFixed(6) + ")");
    assert(ranOutSeen === bt.failed, "one ran-out row per failed cycle (" + ranOutSeen + ")");

    // Each traced year must balance: start - withdrawal - fee, grown, plus bucket = end.
    var one = core.traceHistorical(tp, data, 1966), worstBal = 0;
    one.rows.forEach(function (row) {
      if (row.ranOut) return;
      var expect = (row.start - row.withdrawal - row.fee) * (1 + row.ret) + row.bucket;
      worstBal = Math.max(worstBal, Math.abs(expect - row.end));
    });
    assert(worstBal < 0.005, "every traced year balances (worst $" + worstBal.toFixed(6) + ")");
    assert(core.traceHistorical(tp, data, 1800) === null && core.traceHistorical(tp, data, 3000) === null,
      "out-of-range start years return null rather than a fabricated table");
  })();

  // ---- Guyton: a worse world can raise the success RATE -----------------------
  // Found in the audit. Cutting Social Security on a 60-year Guyton plan RAISED
  // success, because the guardrails cut spending earlier and that protected the
  // portfolio. The retiree is worse off, so the cost has to show up somewhere a
  // reader can see: the rough-case income must fall even if the rate rises.
  (function () {
    // The inversion is path-dependent and configuration-specific: it appears at
    // the audit's 0.1% fee and REVERSES at 0% (95.8% -> 94.8%). So this pins the
    // exact documented case rather than claiming the effect is general.
    var gp = P({ years: 60, taxRate: 0.15, feeRate: 0.001,
      spending: { strategy: "guyton", initial: 60000, guard: 0.2, gkAdjust: 0.1 },
      incomes: [{ amount: 24000, start: 3, end: 40, cola: true, ss: true }, { amount: 15000, start: 1, end: 40, cola: false }],
      adjustments: [{ kind: "expense", amount: 12000, start: 2, end: 6, cola: true },
                    { kind: "income", amount: 80000, start: 9, end: 9, cola: false }] });
    var full = core.runHistorical(gp, data);
    var cut = core.runHistorical(Object.assign({}, gp, { ssCut: { fromYear: 7, factor: 0.78 } }), data);
    assert(cut.successRate > full.successRate,
      "the documented case still occurs: the cut RAISES Guyton's success rate (" +
      (full.successRate * 100).toFixed(1) + "% -> " + (cut.successRate * 100).toFixed(1) + "%)");
    assert(cut.spending.leanestYear.p10 < full.spending.leanestYear.p10,
      "...but the rough-case leanest year FALLS ($" + Math.round(full.spending.leanestYear.p10) +
      " -> $" + Math.round(cut.spending.leanestYear.p10) + "), so the cost is visible");
  })();

  // ---- review #1: using up the money in the FINAL year is not "ran out" -------
  // Floorless VPW spends its last dollar in year N by design; with any fee that
  // year can't quite cover itself. The engine counts that as completing the plan,
  // so the trace must not mark it a failure (it did, in all 126 cycles, under a
  // 100% headline).
  (function () {
    var vp = P({ feeRate: 0.001, spending: { strategy: "vpw", vpwReturn: 0.034 } });
    var s = core.runHistorical(vp, data), bad = 0, depletedFinal = 0;
    s.sampleSeries.forEach(function (c) {
      var last = core.traceHistorical(vp, data, c.startYear).rows.slice(-1)[0];
      if (c.success && last.ranOut) bad++;
      if (last.depleted && !last.ranOut && last.year === vp.years) depletedFinal++;
    });
    assert(bad === 0, "no cycle the engine counts as a success is traced as 'ran out' (" + bad + ")");
    assert(depletedFinal > 0, "...while final-year depletion is still recorded, as depleted (" + depletedFinal + ")");
    // That final year is booked at what was ACTUALLY spent, not at the request
    // the balance could not meet: with fees, tax, an income and an expense in
    // play the row still balances to the cent and ends at exactly $0.
    var vt = P({ feeRate: 0.004, taxRate: 0.15, spending: { strategy: "vpw", vpwReturn: 0.034 },
      incomes: [{ amount: 12000, start: 1, end: 30, cola: true, ss: true }],
      adjustments: [{ kind: "expense", amount: 3000, start: 28, end: 30, cola: true }] });
    var vr = core.traceHistorical(vt, data, 1966), last = vr.rows[vr.rows.length - 1];
    assert(vr.success && last.year === 30 && last.end === 0 && last.shortfall === 0 && last.ranOut === false && last.depleted === true,
      "VPW's final year completes the plan at exactly $0, with no shortfall");
    assert(Math.abs(last.spend + last.expense + last.incomeTax + last.withdrawalTax - last.income - last.withdrawal) < 0.005 &&
           Math.abs(last.start - last.withdrawal - last.fee) < 0.005,
      "...and its row balances: spending + expenses + tax = income + withdrawal, and withdrawal + fee = the whole balance");
    assert(last.spend < last.start - last.fee && last.spend > 0,
      "...at the net amount left after fee and tax ($" + Math.round(last.spend) + " of $" + Math.round(last.start) + ")");
    // With a floor, the final year completes only if the floor itself is
    // affordable; otherwise it is a failure in the final year like any other.
    var vfl = P({ feeRate: 0.001, spending: { strategy: "vpw", vpwReturn: 0.034, floor: 60000 } });
    var sawFinalFail = false, sawFloorPaid = true;
    core.runHistorical(vfl, data).sampleSeries.forEach(function (c) {
      var rows = core.traceHistorical(vfl, data, c.startYear).rows, lr = rows[rows.length - 1];
      if (!c.success && c.failedYear === 29) sawFinalFail = true;
      if (c.success && lr.spend < 60000 * lr.deflStart - 0.01) sawFloorPaid = false;
    });
    assert(sawFloorPaid, "every surviving VPW+floor cycle paid at least its floor in the final year");
    assert(sawFinalFail, "...and a cycle that cannot pay the floor in its final year fails there");
    var fail = core.runHistorical(P({ spending: { strategy: "constant", initial: 70000 } }), data);
    var f = fail.sampleSeries.filter(function (c) { return !c.success; })[0];
    var fl = core.traceHistorical(P({ spending: { strategy: "constant", initial: 70000 } }), data, f.startYear).rows.slice(-1)[0];
    assert(fl.ranOut && fl.year === f.failedYear + 1, "a genuine failure is still traced as 'ran out' in the right year");
  })();

  // ---- T-bill bucket: symmetric in sign --------------------------------------
  // The bucket used to floor a negative rate at $0, so it credited interest in
  // good years and discarded losses in bad ones -- a one-way bet that could only
  // flatter a plan. History never goes negative, but any cash haircut does.
  (function () {
    function brute(S, rf) {
      var m = Math.pow(1 + rf, 1 / 12) - 1, b = S, x = 0;
      for (var k = 0; k < 12; k++) { b -= S / 12; var e = b * m; x += e; b += e; }
      return x;
    }
    [-0.05, -0.01, 0, 0.002, 0.05, 0.15].forEach(function (rf) {
      assert(Math.abs(core.bucketInterest(40000, rf) - brute(40000, rf)) < 1e-6,
        "bucket interest matches month-by-month simulation at rf=" + (rf * 100) + "%");
    });
    assert(core.bucketInterest(40000, -0.01) < 0,
      "a negative rate is a LOSS on the parked cash, not floored at zero");
    // The same must hold on the Monte Carlo path. Its sampler used to carry the
    // T-bill rate as `rate > 0 ? rate : 0`, so a cash haircut reached the
    // historical bucket but was dropped here: interest in good years, losses
    // forgiven. The rates Monte Carlo resamples must be the dataset's own.
    var mcx = self.SWR.mc;
    var mp = P({ feeRate: 0, spending: { strategy: "percent", percent: 0.05, monthly: true } });
    var cut = core.adjustReturns(data, { cash: -0.05 });
    var off = core.validStartOffset(mp, cut), got = mcx.portfolioReturns(mp, cut).csh, neg = 0, same = true;
    got.forEach(function (c, j) {
      var want = cut.cash[off + j]; want = want == null ? 0 : want;
      if (c !== want) same = false;
      if (c < 0) neg++;
    });
    assert(same && neg > 50, "Monte Carlo's T-bill rates are the dataset's, negatives included (" + neg + " negative years)");
    var o5 = { method: "bootstrap", trials: 400, seed: 7 };
    var plain = mcx.run(mp, data, o5), hair = mcx.run(mp, cut, o5);
    assert(hair.endingReal.median < plain.endingReal.median,
      "...so a cash haircut lowers Monte Carlo's bucket-fed ending balance ($" +
      Math.round(plain.endingReal.median) + " -> $" + Math.round(hair.endingReal.median) + ")");
  })();

  // ---- years at the spending floor (percentage of portfolio) --------------
  // Per cycle: the funded years whose spending the floor set. Checked against a
  // count taken straight from each cycle's year-by-year trace -- the same set of
  // cycles the result is built from (complete ones plus ones that ran dry before
  // the data ended; still-solvent truncated ones are not in it).
  (function () {
    function traceCounts(p, floor) {
      var out = [];
      for (var y = core.firstStartYear(p, data); y <= data.years[data.years.length - 1]; y++) {
        var tr = core.traceHistorical(p, data, y);
        if (!tr.complete && tr.success) continue;
        out.push(tr.rows.filter(function (r) { return !r.ranOut && r.spend <= floor * r.deflStart * (1 + 1e-9); }).length);
      }
      return out;
    }
    var fp = P({ feeRate: 0.001, spending: { strategy: "percent", percent: 0.04, floor: 35000 } });
    var s = core.runHistorical(fp, data), counts = traceCounts(fp, 35000);
    var m = stats.mean(counts), sd = stats.stdev(counts);
    assert(counts.length === s.total, "floor-year counts cover every cycle in the result (" + counts.length + " of " + s.total + ")");
    assert(s.spending.floorYears && Math.abs(s.spending.floorYears.mean - m) < 1e-9 && Math.abs(s.spending.floorYears.sd - sd) < 1e-9,
      "average and SD of years at the floor match the trace count (" + m.toFixed(2) + " avg, " + sd.toFixed(2) + " SD)");
    assert(m > 0 && sd > 0 && m < fp.years, "a $35k floor on a 4% plan binds in some years, not all");
    // The year a floored plan runs out is not a year "at the floor": it was not paid.
    var failing = P({ feeRate: 0.001, spending: { strategy: "percent", percent: 0.04, floor: 60000 } });
    var fs = core.runHistorical(failing, data), fc = traceCounts(failing, 60000);
    assert(fs.failed > 0 && Math.abs(fs.spending.floorYears.mean - stats.mean(fc)) < 1e-9,
      "a plan whose floor exhausts it counts only the floor years it paid (" + fs.failed + " failures)");
    // Floor equal to the ceiling: spending IS the floor, every funded year.
    var flat = P({ feeRate: 0.001, spending: { strategy: "percent", percent: 0.04, floor: 40000, ceiling: 40000 } });
    var fl = core.runHistorical(flat, data), funded = [];
    for (var y = core.firstStartYear(flat, data); y <= data.years[data.years.length - 1]; y++) {
      var tr = core.traceHistorical(flat, data, y);
      if (!tr.complete && tr.success) continue;
      funded.push(tr.rows.filter(function (r) { return !r.ranOut; }).length);
    }
    assert(Math.abs(fl.spending.floorYears.mean - stats.mean(funded)) < 1e-9,
      "with floor = ceiling every funded year is at the floor (" + fl.spending.floorYears.mean.toFixed(2) + ")");
    // A floor that never binds: zero years, zero spread.
    var low = core.runHistorical(P({ feeRate: 0.001, spending: { strategy: "percent", percent: 0.04, floor: 1 } }), data);
    assert(low.spending.floorYears.mean === 0 && low.spending.floorYears.sd === 0, "a $1 floor is never the binding amount (0 / 0)");
    // No floor, or a strategy without one: nothing to report.
    assert(core.runHistorical(P({ spending: { strategy: "percent", percent: 0.04 } }), data).spending.floorYears === null,
      "no floor -> no floor-year statistic");
    assert(core.runHistorical(P({}), data).spending.floorYears === null, "constant-dollar plans have no floor-year statistic");
    // Monte Carlo carries it too, from the same per-trial count.
    var ms = self.SWR.mc.run(fp, data, { method: "bootstrap", trials: 800, seed: 3 });
    assert(ms.spending.floorYears && isFinite(ms.spending.floorYears.mean) && ms.spending.floorYears.mean > 0 && isFinite(ms.spending.floorYears.sd),
      "Monte Carlo reports years at the floor too (" + ms.spending.floorYears.mean.toFixed(2) + " avg)");
  })();

  // ---- VPW and Guyton: a LONGER plan can score higher ----------------------
  // Their spending rule depends on the plan length, so a longer plan spends less
  // each year and can pass start years the shorter plan fails. The page and the
  // Help text quote how large that gets, per strategy, rounded up (ui.js
  // LENGTH_DEPENDENT): VPW with a floor "about 5" points where plans fail often
  // and "about 2" where success is 90%+; Guyton-Klinger "about 12" and "about 6".
  // These are the worst cases of the sweep those numbers came from (10-60 years,
  // five allocations, Guyton 4-8% in $2.5k steps, VPW floors $15k-$50k). Each
  // window is (quote - 1, quote]: if the data moves a worst case outside it, the
  // quoted figure has to be re-measured, not left to rot.
  (function () {
    function rate(a, sp, N) { return core.runHistorical(P({ years: N, allocation: a, feeRate: 0.001, spending: sp }), data).successRate * 100; }
    var gk = { strategy: "guyton", initial: 60000, guard: 0.2, gkAdjust: 0.1 }, b = { stocks: 0.25, bonds: 0.75 };
    var gRise = rate(b, gk, 54) - rate(b, gk, 53);
    assert(gRise > 11 && gRise <= 12, "Guyton worst case: a 54-year plan scores about 12 points above a 53-year one (+" + gRise.toFixed(1) + ")");
    var vp = { strategy: "vpw", vpwReturn: 0.05, floor: 30000 }, h = { stocks: 0.5, bonds: 0.5 };
    var vRise = rate(h, vp, 44) - rate(h, vp, 43);
    assert(vRise > 4 && vRise <= 5, "VPW+floor worst case: 44 years scores up to about 5 points above 43 (+" + vRise.toFixed(1) + ")");
    var gk65 = { strategy: "guyton", initial: 65000, guard: 0.2, gkAdjust: 0.1 };
    var gSafe = rate(h, gk65, 60) - rate(h, gk65, 59);
    assert(gSafe > 5 && gSafe <= 6 && rate(h, gk65, 59) >= 90,
      "Guyton where success is 90%+: the worst rise found is about 6 points (+" + gSafe.toFixed(1) + ")");
    var vSafe = rate({ stocks: 0.75, bonds: 0.25 }, vp, 59) - rate({ stocks: 0.75, bonds: 0.25 }, vp, 58);
    assert(vSafe > 1 && vSafe <= 2 && rate({ stocks: 0.75, bonds: 0.25 }, vp, 58) >= 90,
      "VPW where success is 90%+: the worst rise found is about 2 points (+" + vSafe.toFixed(1) + ")");
    // The strategies whose draw depends only on the balance never do this.
    var prev = 101, rises = 0;
    for (var N = 20; N <= 60; N += 2) { var x = rate(b, { strategy: "constant", initial: 45000 }, N); if (x > prev + 1e-9) rises++; prev = x; }
    assert(rises === 0, "a constant-dollar plan never scores higher when it is made longer");
  })();

  // ---- solver precision: fewer bisection steps can only land lower -----------
  // The Monte Carlo solvers trade steps for trials. Each step's `lo` is a
  // spending level that PASSED, so a coarser search must never return more
  // than a finer one, and must stay within its own bracket of it.
  (function () {
    var sp = P({ feeRate: 0.001 });
    var fine = core.solveSpending(sp, data, 0.95), coarse = core.solveSpending(sp, data, 0.95, null, null, 18);
    assert(coarse <= fine + 1e-9 && fine - coarse <= sp.initialValue / Math.pow(2, 18) + 1e-9,
      "an 18-step solve is at or just below the 28-step one ($" + coarse.toFixed(2) + " vs $" + fine.toFixed(2) + ")");
    assert(core.runHistorical(P({ feeRate: 0.001, spending: { strategy: "constant", initial: coarse } }), data).successRate >= 0.95,
      "...and the spending it returns still meets the target");
    // The step count is a work bound (each step is a full engine run), so the
    // engine caps it itself rather than trusting whoever calls it.
    var calls = 0, counting = function (pp, dd) { calls++; return core.runHistorical(pp, dd); };
    core.solveSpending(sp, data, 0.95, counting, null, 1e9);
    assert(calls <= 40, "solveSpending runs at most 40 steps however many are asked for (" + calls + ")");
    calls = 0;
    core.solveGuardrail(P({ feeRate: 0.001, spending: { strategy: "percent", percent: 0.04, ceiling: 60000 } }), data,
      { solveFor: "floor", target: 0.95, runner: counting, iters: 1e9 });
    assert(calls <= 42, "solveGuardrail likewise (" + calls + " runs, two of them the feasibility checks)");
  })();

  // ---- return adjustments (sensitivity haircut) -----------------------------
  (function () {
    var adjust = core.adjustReturns;

    // Identity: no adjustment, or an all-zero one, must return the SAME object,
    // so the untouched path cannot silently copy or perturb the dataset.
    assert(adjust(data, null) === data, "no adjustment returns the dataset itself");
    assert(adjust(data, { stocks: 0, bonds: 0 }) === data, "all-zero adjustment returns the dataset itself");

    // Offsets are arithmetic, per year, and leave other series alone.
    var d = adjust(data, { stocks: -0.0025 });
    var i = data.years.indexOf(1990);
    assert(Math.abs(d.stocks[i] - (data.stocks[i] - 0.0025)) < 1e-12,
      "stocks shifted by exactly -0.25 points");
    assert(d.bonds === data.bonds && d.inflation === data.inflation,
      "untouched series are shared, not copied");
    assert(data.stocks[i] !== d.stocks[i] && Math.abs(data.stocks[i]) > 0,
      "the original dataset is never mutated");

    // nulls (years before a series begins) must stay null, or validStartOffset
    // would think the asset has data back to 1871.
    var g = adjust(data, { gold: 0.01 });
    var pre = data.years.indexOf(1900);
    assert(data.gold[pre] == null && g.gold[pre] == null, "pre-series nulls stay null");
    assert(core.validStartOffset({ allocation: { gold: 1 } }, g) ===
           core.validStartOffset({ allocation: { gold: 1 } }, data),
      "adjusting does not change when an asset's history starts");

    // A return can lose everything but never more: below -100% the balance
    // would go negative, which rebalancing cannot represent.
    var wipe = adjust(data, { stocks: -5 });
    assert(wipe.stocks.every(function (r) { return r == null || r >= -1; }),
      "adjusted returns are floored at -100%");
    var wiped = core.runHistorical(P({ allocation: { stocks: 1 } }), wipe);
    assert(wiped.endingReal.min >= 0 && wiped.successRate === 0,
      "a -500% haircut wipes out every cycle without going negative");

    // Direction: a haircut must lower success, a boost must raise it, and the
    // effect must be monotone in the size of the offset.
    function successWith(a) {
      return core.runHistorical(P({ years: 30, spending: { strategy: "constant", initial: 45000 } }),
        adjust(data, a)).successRate;
    }
    var base = successWith(null);
    var cut25 = successWith({ stocks: -0.0025 });
    var cut100 = successWith({ stocks: -0.01 });
    var up50 = successWith({ stocks: 0.005 });
    console.log("return adj 4.5%/30yr: -1.0% -> " + (cut100 * 100).toFixed(1) +
      "%, -0.25% -> " + (cut25 * 100).toFixed(1) + "%, base " + (base * 100).toFixed(1) +
      "%, +0.5% -> " + (up50 * 100).toFixed(1) + "%");
    assert(cut25 <= base && cut100 <= cut25, "bigger equity haircut, lower success (monotone)");
    assert(up50 >= base, "boosting equity returns raises success");
    assert(cut100 < base, "a 1%/yr haircut measurably changes the outcome");

    // Offsetting two classes in opposite directions -- the stated use case.
    // Note the success RATE need not move: at 75/25 this nets only -0.125%/yr
    // on the portfolio, and with 126 discrete cycles the rate steps in 0.79%
    // increments, so a small shift can leave the failure count untouched.
    // The DISTRIBUTION must move though, so assert on that instead.
    function endingWith(a) {
      return core.runHistorical(P({ years: 30, spending: { strategy: "constant", initial: 45000 } }),
        adjust(data, a)).endingReal.median;
    }
    var tilt = successWith({ stocks: -0.0025, bonds: 0.0025 });
    var tiltEnd = endingWith({ stocks: -0.0025, bonds: 0.0025 });
    var baseEnd = endingWith(null);
    assert(tilt >= 0 && tilt <= 1, "the stocks-down/bonds-up tilt yields a valid rate (" +
      (tilt * 100).toFixed(1) + "%)");
    assert(tiltEnd < baseEnd,
      "...and a net-negative tilt lowers the median ending balance ($" +
      Math.round(tiltEnd) + " vs $" + Math.round(baseEnd) + ")");
    // The reverse tilt must move it the other way.
    assert(endingWith({ stocks: 0.0025, bonds: -0.0025 }) > baseEnd,
      "...and the opposite tilt raises it");

    // Monte Carlo draws from the same series, so it inherits the adjustment.
    if (self.SWR.mc) {
      var mcBase = self.SWR.mc.run(P(), data, { method: "bootstrap", trials: 1200, seed: 4 }).successRate;
      var mcCut = self.SWR.mc.run(P(), adjust(data, { stocks: -0.01 }),
        { method: "bootstrap", trials: 1200, seed: 4 }).successRate;
      assert(mcCut < mcBase, "Monte Carlo inherits the haircut (" +
        (mcBase * 100).toFixed(1) + "% -> " + (mcCut * 100).toFixed(1) + "%)");
    }
  })();

  repOK(H({ spending: { strategy: "percent", percent: 0.04 } }), "historical percent");
  repOK(H(), "historical 4% rule");
  if (self.SWR.mc) repOK(self.SWR.mc.run(P(), data, { method: "bootstrap", trials: 1500, seed: 11 }), "monte carlo");
  // Real and nominal rankings genuinely differ -- without this, the asserts
  // above would pass no matter which basis the engine ranked on. Use a plan
  // that never fails: when cycles run dry they end at exactly $0 in BOTH
  // bases, which ties the two orderings together and hides the difference.
  var rr = H({ spending: { strategy: "percent", percent: 0.04 } });
  var N = rr.years;
  var nomWorst = rr.sampleSeries.reduce(function (a, b) { return a.series[N] < b.series[N] ? a : b; });
  assert(rr.failed === 0 && nomWorst.realSeries[N] > rr.endingReal.min + 1,
    "nominal-worst (" + nomWorst.startYear + ") is NOT the real-worst cycle, so the ranking basis matters");
})();
if (self.SWR.mc) {
  var mLow = self.SWR.mc.run(P(), data, { method: "bootstrap", trials: 2000, seed: 9 });
  assert(mLow.lowestReal && mLow.lowestReal.median <= mLow.endingReal.median + 1e-9 && mLow.lowestReal.max <= 1000000 + 1e-9,
    "Monte Carlo carries the same lowest-balance stats and invariants");
}
var rg = H({ spending: { strategy: "guyton", initial: 40000, guard: 0.2, gkAdjust: 0.1 } });
console.log("Guyton-Klinger 4% start: success=" + (rg.successRate * 100).toFixed(1) + "%");
assert(rg.successRate >= r.successRate, "GK guardrails >= constant success");

// 6) Solver: max 100%-success constant spend (the historical SAFEMAX).
var safe = core.solveSpending(P(), data, 1.0);
console.log("SAFEMAX (100% success, 30yr 75/25)= " + money(safe) +
  " (" + (safe / 1e6 * 100).toFixed(2) + "% SWR)");
assert(safe > 20000 && safe < 50000, "SAFEMAX plausible");

// 6a) Plans that live mainly on income. The search used to stop at the portfolio itself,
// so $50k saved and $60k a year of income was told $49.9k a year instead of $62k.
(function () {
  var income = function (over) { return Object.assign({ amount: 60000, start: 1, end: 30, cola: true, taxed: false }, over || {}); };
  var small = function (over) { return P(Object.assign({ initialValue: 50000, incomes: [income()] }, over || {})); };
  var at = function (p, x) { return core.runHistorical(Object.assign({}, p, { spending: { strategy: "constant", initial: x } }), data).successRate; };
  [["income", small({ feeRate: 0.001 })], ["taxed income", small({ taxRate: 0.15, incomes: [income({ taxed: true })] })],
   ["income among the adjustments", small({ incomes: [], adjustments: [{ kind: "income", amount: 60000, start: 1, end: 30, cola: true }] })],
   ["income from year 5", small({ initialValue: 300000, incomes: [income({ start: 5 })] })]].forEach(function (k) {
    var max = core.solveSpending(k[1], data, 0.95);
    assert(at(k[1], max) >= 0.95 && at(k[1], max + 100) < 0.95,
      k[0] + ": " + money(max) + " a year reaches 95%, $100 more doesn't (" + (100 * at(k[1], max + 100)).toFixed(1) + "%)");
  });
  assert(core.solveSpending(small({ feeRate: 0.001 }), data, 0.95) > 60000, "the income itself can be spent, not just the portfolio");
  // Where the answer IS all the money there is in year one.
  assert(near(core.solveSpending(small({ years: 1 }), data, 1), 110000, 1), "a one-year plan can spend the portfolio and the income");
  assert(near(core.solveSpending(small({ years: 1, taxRate: 0.2, incomes: [income({ taxed: true })] }), data, 1), 88000, 1), "...less the tax on both");
  assert(near(core.solveSpending(small({ years: 2, incomes: [income({ start: 2 })] }), data, 1), 50000, 1), "income that starts in year two doesn't pay for year one");
  // The guardrail solver's limits had the same assumption. This floor is 60 times the
  // portfolio, so the search for a ceiling used to look below it, and called a plan fine
  // without any ceiling that fails without one.
  var saver = small({ initialValue: 1000, years: 23, incomes: [income({ amount: 70000, end: 20 })], spending: { strategy: "percent", percent: 0.5, floor: 60000 } });
  var capped = function (c) { return core.runHistorical(Object.assign({}, saver, { spending: Object.assign({ ceiling: c }, saver.spending) }), data).successRate; };
  var c = core.solveGuardrail(saver, data, { solveFor: "ceiling", target: 0.95 });
  assert(capped(null) < 0.95, "a saver on half the portfolio a year fails without a ceiling (" + (100 * capped(null)).toFixed(1) + "%)");
  assert(c.feasible && !c.unbounded && c.value >= 60000 && capped(c.value) >= 0.95 && capped(c.value + 500) < 0.95,
    "...and is given one, above the floor: " + money(c.value));
  var f = core.solveGuardrail(small({ spending: { strategy: "percent", percent: 0.04 } }), data, { solveFor: "floor", target: 0.95 });
  assert(f.feasible && f.value > 60000, "a floor can be above the portfolio when income pays for it (" + money(f.value) + ")");
})();

// 6b) Solver against Monte Carlo: deterministic (fixed seed) and harsher than historical.
if (self.SWR.mc) {
  var mcRun = function (pp, dd) { return self.SWR.mc.run(pp, dd, { method: "bootstrap", trials: 1500, seed: 99, successOnly: true }); };
  var safeM1 = core.solveSpending(P(), data, 0.95, mcRun);
  var safeM2 = core.solveSpending(P(), data, 0.95, mcRun);
  var safeH95 = core.solveSpending(P(), data, 0.95);
  console.log("solve 95%: historical " + money(safeH95) + " vs MC-bootstrap " + money(safeM1));
  assert(safeM1 === safeM2, "MC solve deterministic with fixed seed");
  assert(safeM1 > 10000 && safeM1 < 60000, "MC-solved spend plausible");
  assert(safeM1 <= safeH95 + 500, "MC-bootstrap solve <= historical (harsher)");
  var so = self.SWR.mc.run(P(), data, { method: "bootstrap", trials: 800, seed: 1, successOnly: true });
  assert(so.successRate != null && so.bands === undefined, "successOnly returns rate without bands");
}

// 6c) Percent-of-portfolio guardrail solver (the floor/ceiling "work back").
(function () {
  var G = core.solveGuardrail;
  // Engine fix: a percentage strategy WITH a floor can now genuinely fail (the
  // floor forces over-spending in bad sequences). Floorless still never fails.
  assert(H({ spending: { strategy: "percent", percent: 0.04 } }).successRate === 1, "floorless percent never fails (baseline)");
  var floored = H({ spending: { strategy: "percent", percent: 0.04, floor: 80000 } });
  console.log("percent 4% + $80k floor: success=" + (floored.successRate * 100).toFixed(1) + "%");
  assert(floored.successRate < 1, "a high floor on percent can fail (" + (floored.successRate * 100).toFixed(1) + "%)");
  var f1 = H({ spending: { strategy: "percent", percent: 0.04, floor: 50000 } }).successRate;
  var f2 = H({ spending: { strategy: "percent", percent: 0.04, floor: 70000 } }).successRate;
  assert(f2 <= f1, "success is non-increasing in the floor (" + (f1 * 100).toFixed(0) + "% -> " + (f2 * 100).toFixed(0) + "%)");

  // Solve the FLOOR given a ceiling + target (3% of portfolio, $60k cap, 95%).
  var rF = G(P({ spending: { strategy: "percent", percent: 0.03, ceiling: 60000 } }), data, { solveFor: "floor", target: 0.95 });
  console.log("solve floor @95% (3%, $60k cap): feasible=" + rF.feasible +
    " floor=" + money(rF.value) + (rF.atCap ? " (atCap)" : ""));
  assert(rF.feasible && rF.solveFor === "floor", "floor solve is feasible");
  assert(rF.value >= 0 && rF.value <= 60000, "solved floor lands within [0, ceiling]");
  var atF = H({ spending: { strategy: "percent", percent: 0.03, ceiling: 60000, floor: rF.value } }).successRate;
  assert(atF >= 0.95 - 1e-9, "at the solved floor the plan meets the 95% target (" + (atF * 100).toFixed(1) + "%)");
  if (!rF.atCap) {
    var hiF = H({ spending: { strategy: "percent", percent: 0.03, ceiling: 60000, floor: rF.value + 8000 } }).successRate;
    assert(hiF < 0.95, "a meaningfully higher floor drops below target (" + (hiF * 100).toFixed(1) + "%)");
  }

  // Solve the CEILING given a floor + target. Invariants hold for both the
  // bounded answer and the "no cap needed" (unbounded) answer.
  var rC = G(P({ spending: { strategy: "percent", percent: 0.06, floor: 40000 } }), data, { solveFor: "ceiling", target: 0.85 });
  console.log("solve ceiling @85% (6%, $40k floor): feasible=" + rC.feasible +
    " ceiling=" + (rC.unbounded ? "none" : money(rC.value)));
  assert(rC.feasible && rC.solveFor === "ceiling", "ceiling solve is feasible");
  var ceilUsed = rC.unbounded ? 1e12 : rC.value;
  var atC = H({ spending: { strategy: "percent", percent: 0.06, floor: 40000, ceiling: ceilUsed } }).successRate;
  assert(atC >= 0.85 - 1e-9, "at the solved ceiling the plan meets the 85% target (" + (atC * 100).toFixed(1) + "%)");
  if (!rC.unbounded) {
    assert(rC.value >= 40000, "solved ceiling is >= the floor");
    var hiC = H({ spending: { strategy: "percent", percent: 0.06, floor: 40000, ceiling: rC.value + 30000 } }).successRate;
    assert(hiC <= atC + 1e-9, "a higher ceiling never raises success (" + (hiC * 100).toFixed(1) + "%)");
  }

  // Infeasible #1: a no-floor plan that already fails the target (a big fixed
  // expense drains it regardless of the floor) => reason "target".
  var badF = G(P({ spending: { strategy: "percent", percent: 0.04 },
    adjustments: [{ amount: 90000, start: 1, end: 30, cola: true }] }), data, { solveFor: "floor", target: 0.95 });
  console.log("solve floor @95% w/ $90k/yr expense: feasible=" + badF.feasible + " reason=" + (badF.reason || "-"));
  assert(badF.feasible === false && badF.reason === "target", "already-failing plan => floor solve infeasible");

  // Infeasible #2: an absurd floor can't hit a high target even capped at it.
  var badC = G(P({ spending: { strategy: "percent", percent: 0.04, floor: 200000 } }), data, { solveFor: "ceiling", target: 0.95 });
  console.log("solve ceiling @95% w/ $200k floor: feasible=" + badC.feasible + " reason=" + (badC.reason || "-"));
  assert(badC.feasible === false && badC.reason === "floorTooHigh", "absurd floor => ceiling solve infeasible");

  // MC runner path (fixed seed) is deterministic, exactly as the bisection needs.
  if (self.SWR.mc) {
    var mcRun = function (pp, dd) { return self.SWR.mc.run(pp, dd, { method: "bootstrap", trials: 800, seed: 7, successOnly: true }); };
    var g1 = G(P({ spending: { strategy: "percent", percent: 0.04, ceiling: 60000 } }), data, { solveFor: "floor", target: 0.9, runner: mcRun });
    var g2 = G(P({ spending: { strategy: "percent", percent: 0.04, ceiling: 60000 } }), data, { solveFor: "floor", target: 0.9, runner: mcRun });
    assert(g1.value === g2.value, "MC guardrail solve is deterministic with a fixed seed");
  }
})();

// 6b) Monthly withdrawal option (T-bill cash bucket), percentage strategy only.
(function () {
  // (a) The closed-form bucket interest matches a literal 12-step drawdown, and
  // a 0% (pre-1928) rate yields exactly 0 interest.
  function refBucket(spend, rf) {
    var m = Math.pow(1 + rf, 1 / 12) - 1, B = spend;
    for (var k = 0; k < 12; k++) { B -= spend / 12; B *= (1 + m); } // start-of-month draw, then grow
    return B;
  }
  assert(core.bucketInterest(50000, 0) === 0, "bucketInterest: 0% rate => 0 interest");
  assert(core.bucketInterest(0, 0.05) === 0, "bucketInterest: $0 spend => 0 interest");
  [0.01, 0.05, 0.1404].forEach(function (rf) {
    assert(near(core.bucketInterest(50000, rf), refBucket(50000, rf), 1e-6),
      "bucketInterest closed form == 12-step loop (rf=" + (rf * 100).toFixed(2) + "%)");
  });
  assert(core.bucketInterest(50000, 0.05) > 0 && core.bucketInterest(50000, 0.05) < 50000 * 0.05,
    "bucketInterest is positive but < a full year at the rate (drained over the year)");

  // (b) With a 0% T-bill series, monthly mode is byte-identical to annual (the
  // annual path must be untouched by this feature).
  var dataNoCash = Object.assign({}, data, { cash: data.years.map(function () { return 0; }) });
  var aZero = core.runHistorical(P({ spending: { strategy: "percent", percent: 0.04 } }), dataNoCash);
  var mZero = core.runHistorical(P({ spending: { strategy: "percent", percent: 0.04, monthly: true } }), dataNoCash);
  assert(mZero.endingReal.median === aZero.endingReal.median &&
         mZero.endingReal.mean === aZero.endingReal.mean &&
         mZero.successRate === aZero.successRate,
    "monthly @0% T-bill is identical to annual");

  // (c) With the real (positive) T-bill history, monthly ends strictly ahead --
  // the spending bucket earns risk-free interest the annual lump never did.
  var aReal = core.runHistorical(P({ spending: { strategy: "percent", percent: 0.045 } }), data);
  var mReal = core.runHistorical(P({ spending: { strategy: "percent", percent: 0.045, monthly: true } }), data);
  console.log("percent 4.5% monthly vs annual: meanRealEnd $" + Math.round(aReal.endingReal.mean) +
    " -> $" + Math.round(mReal.endingReal.mean));
  assert(mReal.endingReal.mean > aReal.endingReal.mean, "monthly ending > annual (T-bill tailwind)");
  assert(mReal.successRate >= aReal.successRate, "monthly success >= annual (never worse)");

  // (d) The guardrail solver still meets its target with monthly mode on
  // (monotonicity preserved: net draw = spend - interest, still rising in spend).
  var gM = core.solveGuardrail(P({ spending: { strategy: "percent", percent: 0.03, ceiling: 60000, monthly: true } }),
    data, { solveFor: "floor", target: 0.95 });
  assert(gM.feasible, "guardrail floor solve works with monthly mode on");
  var atGM = core.runHistorical(P({ spending: { strategy: "percent", percent: 0.03, ceiling: 60000, floor: gM.value, monthly: true } }), data).successRate;
  assert(atGM >= 0.95 - 1e-9, "monthly guardrail solve meets its 95% target (" + (atGM * 100).toFixed(1) + "%)");

  // (e) Monte Carlo carries the T-bill rate: deterministic with a fixed seed, and
  // (same seed => identical return/inflation draws) monthly ends ahead of annual.
  if (self.SWR.mc) {
    var mcA = self.SWR.mc.run(P({ spending: { strategy: "percent", percent: 0.045 } }), data, { method: "bootstrap", trials: 2000, seed: 5 });
    var mcM = self.SWR.mc.run(P({ spending: { strategy: "percent", percent: 0.045, monthly: true } }), data, { method: "bootstrap", trials: 2000, seed: 5 });
    var mcM2 = self.SWR.mc.run(P({ spending: { strategy: "percent", percent: 0.045, monthly: true } }), data, { method: "bootstrap", trials: 2000, seed: 5 });
    assert(mcM.endingReal.mean === mcM2.endingReal.mean, "MC monthly deterministic with a fixed seed");
    assert(mcM.endingReal.mean > mcA.endingReal.mean, "MC monthly ending > annual (same draws + T-bill interest)");
    var mcP = self.SWR.mc.run(P({ spending: { strategy: "percent", percent: 0.045, monthly: true } }), data, { method: "parametric", trials: 1000, seed: 3 });
    assert(mcP.successRate >= 0 && mcP.successRate <= 1, "MC parametric monthly runs (mean-rate bucket)");
  }

  // (f) Only what the portfolio pays goes in the bucket. A pension covering part
  // of the year's spending arrives month by month with the income; it used to
  // earn bucket interest as if the whole year's spending sat in T-bills.
  var rf90 = data.cash[data.years.indexOf(1990)];
  var withPen = P({ spending: { strategy: "percent", percent: 0.04, monthly: true },
    incomes: [{ amount: 25000, start: 1, end: 30, cola: true, taxed: false }] });
  var r90 = core.traceHistorical(withPen, data, 1990).rows[0];
  var paid90 = Math.max(0, Math.min(r90.spend, r90.spend + r90.expense - (r90.income - r90.incomeTax)));
  assert(near(r90.bucket, core.bucketInterest(paid90, rf90), 1e-6) && r90.bucket < core.bucketInterest(r90.spend, rf90),
    "monthly bucket interest is earned only on the spending the portfolio paid ($" + Math.round(paid90) +
    " of $" + Math.round(r90.spend) + ": $" + Math.round(r90.bucket) + ", not $" + Math.round(core.bucketInterest(r90.spend, rf90)) + ")");
  // A year whose income covers all of its spending puts nothing in the bucket.
  // (Not every year of this plan: the surplus is reinvested, the balance grows,
  // and 4% of it eventually outgrows the pension.)
  var allPen = P({ spending: { strategy: "percent", percent: 0.04, monthly: true },
    incomes: [{ amount: 100000, start: 1, end: 30, cola: true, taxed: false }] });
  var covered = core.traceHistorical(allPen, data, 1990).rows.filter(function (r) {
    return r.income - r.incomeTax >= r.spend + r.expense;
  });
  assert(covered.length > 0 && covered.every(function (r) { return r.bucket === 0; }),
    "a year whose income covers all its spending earns no bucket interest (" + covered.length + " such years)");
})();

// 7) Social Security inflow lifts success vs. none.
var rss = H({
  spending: { strategy: "constant", initial: 60000 },
  incomes: [{ amount: 25000, start: 1, end: 30, cola: true }],
});
var rno = H({ spending: { strategy: "constant", initial: 60000 } });
assert(rss.successRate > rno.successRate, "income raises success (" +
  (rno.successRate * 100).toFixed(0) + "% -> " + (rss.successRate * 100).toFixed(0) + "%)");

// 8) Fees lower success.
assert(H({ feeRate: 0.01 }).successRate <= r.successRate, "fees <= no fees");

// 9) Stats primitives.
var a = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
assert(near(stats.percentileSorted(a, 50), 5.5, 1e-9), "median 1..10 = 5.5");
assert(near(stats.mean(a), 5.5, 1e-9), "mean 1..10 = 5.5");

// 10) Monte Carlo: runs, reproducible, and plausible vs. the historical 95.7%.
var mc = self.SWR.mc;
if (mc) {
  var m1 = mc.run(P(), data, { method: "bootstrap", trials: 3000, seed: 42 });
  var m2 = mc.run(P(), data, { method: "bootstrap", trials: 3000, seed: 42 });
  console.log("MC bootstrap 4%/30yr: success=" + (m1.successRate * 100).toFixed(1) +
    "% (trials=" + m1.trials + ", sampling ret mean=" +
    (m1.sampling.retMean * 100).toFixed(1) + "% sd=" + (m1.sampling.retStdev * 100).toFixed(1) + "%)");
  assert(m1.successRate === m2.successRate, "MC reproducible with same seed");
  assert(m1.successRate > 0.5 && m1.successRate < 1.0, "MC bootstrap success plausible");
  assert(m1.bands.median.length === 31, "MC fan has N+1 points");
  assert(m1.bandsReal && m1.bandsReal.median.length === 31, "MC real fan present");
  assert(m1.bandsReal.median[30] < m1.bands.median[30], "real end < nominal end (inflation deflates)");
  assert(m1.sampleSeries[0].realSeries != null, "sample cycles carry real series");
  var mp = mc.run(P(), data, { method: "parametric", trials: 3000, seed: 7 });
  console.log("MC parametric 4%/30yr: success=" + (mp.successRate * 100).toFixed(1) + "%");
  assert(mp.successRate > 0.4 && mp.successRate <= 1.0, "MC parametric plausible");
  var mb = mc.run(P(), data, { method: "block", trials: 3000, seed: 7, block: 5 });
  console.log("MC block(5) 4%/30yr: success=" + (mb.successRate * 100).toFixed(1) + "%");
  assert(mb.successRate > 0.4 && mb.successRate <= 1.0, "MC block plausible");

  // Variable-length block bootstrap (the default method).
  var mv = mc.run(P(), data, { method: "varblock", trials: 3000, seed: 7, blockMin: 2, blockMax: 8 });
  console.log("MC varblock(2-8) 4%/30yr: success=" + (mv.successRate * 100).toFixed(1) + "%");
  assert(mv.successRate > 0.4 && mv.successRate <= 1.0, "MC varblock plausible");
  assert(mv.successRate !== mb.successRate, "varblock differs from fixed block (it is not silently aliasing)");

  // Same seed reproduces; a different seed does not.
  var mv2 = mc.run(P(), data, { method: "varblock", trials: 3000, seed: 7, blockMin: 2, blockMax: 8 });
  var mv3 = mc.run(P(), data, { method: "varblock", trials: 3000, seed: 8, blockMin: 2, blockMax: 8 });
  assert(mv.successRate === mv2.successRate, "varblock is deterministic for a given seed");
  assert(mv.successRate !== mv3.successRate, "varblock responds to the seed");

  // A degenerate range still runs. It will NOT match fixed block(5) trial for
  // trial even though it draws the same lengths: varblock consumes one extra
  // random number per block for the (constant) length, so the streams diverge.
  // Same distribution, different stream -- so assert the distribution, not equality.
  var mvFixed = mc.run(P(), data, { method: "varblock", trials: 3000, seed: 7, blockMin: 5, blockMax: 5 });
  assert(Math.abs(mvFixed.successRate - mb.successRate) < 0.05,
    "varblock(5,5) matches fixed block(5) in distribution (" +
    (mvFixed.successRate * 100).toFixed(1) + "% vs " + (mb.successRate * 100).toFixed(1) + "%)");

  // Streak length must actually MATTER, and the direction is the opposite of the
  // intuitive guess (I got this wrong first): LONGER streaks come out SAFER.
  // Real markets mean-revert -- bad years tend to be followed by recovery -- so
  // resampling single years destroys that recovery and manufactures long bad
  // runs history never produced. IID is therefore more pessimistic than the
  // record itself (93.7% vs the historical 97.6%), and lengthening the streaks
  // walks the result back toward history (12-20yr -> 95.7%). If this assertion
  // ever flips, the sampler has stopped preserving sequence.
  var mvShort = mc.run(P(), data, { method: "varblock", trials: 4000, seed: 11, blockMin: 1, blockMax: 1 });
  var mvLong = mc.run(P(), data, { method: "varblock", trials: 4000, seed: 11, blockMin: 12, blockMax: 20 });
  var mIID = mc.run(P(), data, { method: "bootstrap", trials: 4000, seed: 11 });
  console.log("MC streak effect: 1yr=" + (mvShort.successRate * 100).toFixed(1) +
    "%  IID=" + (mIID.successRate * 100).toFixed(1) +
    "%  12-20yr=" + (mvLong.successRate * 100).toFixed(1) + "%");
  assert(Math.abs(mvShort.successRate - mIID.successRate) < 0.05,
    "varblock(1,1) reproduces the IID bootstrap (single-year blocks ARE resampled years)");
  assert(mvLong.successRate > mvShort.successRate + 0.01,
    "longer streaks move the result toward history, not away (mean reversion is preserved)");
  assert(mv.successRate > mvShort.successRate && mv.successRate < mvLong.successRate,
    "the 2-8 default sits between single-year and long-streak sampling (" +
    (mv.successRate * 100).toFixed(1) + "%)");

  // Bounds are sanitised, not trusted: swapped, zero and absent pairs must all
  // produce a valid run rather than hanging or emitting an empty sample.
  [{ blockMin: 8, blockMax: 2 }, { blockMin: 0, blockMax: 0 }, {}].forEach(function (o) {
    var opts = { method: "varblock", trials: 400, seed: 3 };
    for (var k in o) opts[k] = o[k];
    var r = mc.run(P(), data, opts);
    assert(r.successRate >= 0 && r.successRate <= 1 && r.total === 400,
      "varblock survives bad bounds " + JSON.stringify(o) + " (success=" + r.successRate.toFixed(2) + ")");
  });
}

// 11) Mortality (SSA life table) + Rich/Broke/Dead inputs.
if (self.SWR.mortality && self.SWR_MORTALITY) {
  var surv = self.SWR.mortality.survivalCurve(65, "female", 30);
  var survM = self.SWR.mortality.survivalCurve(65, "male", 30);
  console.log("survival 65->90: female=" + (surv[25] * 100).toFixed(0) + "% male=" + (survM[25] * 100).toFixed(0) + "%");
  assert(surv.length === 31 && surv[0] === 1, "survival curve length N+1, starts at 1");
  assert(surv[30] > 0 && surv[30] < surv[10], "survival decreases with age");
  assert(surv[25] > survM[25], "women outlive men (survival to 90)");
  var le = self.SWR.mortality.lifeExpectancy(65, "female");
  assert(le > 18 && le < 24, "female life expectancy at 65 ~21 (" + le.toFixed(1) + ")");
}
var rb = H();
assert(rb.brokeByYear && rb.brokeByYear.length === 31, "brokeByYear length N+1");
assert(rb.brokeByYear[0] === 0, "nobody broke at year 0");
assert(Math.abs(rb.brokeByYear[30] - (1 - rb.successRate)) < 1e-9, "brokeByYear[N] == 1 - successRate");
assert(rb.brokeByYear[30] >= rb.brokeByYear[15], "brokeByYear non-decreasing");

// 12) Amortization.
if (self.SWR.amortize) {
  var am = self.SWR.amortize.schedule({ principal: 300000, apr: 6, months: 360 });
  console.log("loan 300k/6%/30yr: payment=$" + am.payment.toFixed(2) + " interest=$" + Math.round(am.totalInterest));
  assert(Math.abs(am.payment - 1798.65) < 1, "mortgage payment matches the amortization formula");
  assert(am.payoffMonths === 360 && Math.abs(am.rows[am.rows.length - 1].balance) < 0.01, "pays off to $0 over the term");
  assert(am.totalInterest > 340000 && am.totalInterest < 360000, "total interest plausible");
  var am2 = self.SWR.amortize.schedule({ principal: 300000, apr: 6, months: 360, extra: 200 });
  assert(am2.payoffMonths < 360 && am2.totalInterest < am.totalInterest, "extra payments save time + interest");
  assert(Math.abs(self.SWR.amortize.schedule({ principal: 12000, apr: 0, months: 12 }).payment - 1000) < 1e-6, "0% loan = principal/months");
  assert(self.SWR.amortize.schedule({ principal: 1e9, apr: 5, months: 9999999 }).rows.length <= self.SWR.amortize.MAX_MONTHS, "loan term hard-capped (no hang)");
  // Every loan the page accepts ends with its term, and costs its payments less the
  // principal. Long loans at high rates used to end in month one without any interest,
  // and very large ones a month late, on what rounding had left.
  (function () {
    var wrong = [], n = 0;
    [1000, 350000, 1e12, 1e13].forEach(function (P) {
      [0, 0.5, 6.5, 12, 25, 50, 75, 100].forEach(function (apr) {
        [1, 12, 180, 360, 480, 900, 1200].forEach(function (months) {
          var s = self.SWR.amortize.schedule({ principal: P, apr: apr, months: months }), cost = s.payment * months - P; n++;
          var falls = s.rows.every(function (r, k) { return r.balance <= (k ? s.rows[k - 1].balance : P) && r.principal >= 0; });
          if (s.principal !== P || s.payoffMonths !== months || s.rows[s.rows.length - 1].balance !== 0 || !falls ||
              Math.abs(s.totalInterest - cost) > 1e-9 * s.totalPaid + 0.01) wrong.push("$" + P + " " + apr + "% " + months + " months: ends in " + s.payoffMonths);
        });
      });
    });
    assert(!wrong.length, n + " loans from $1,000 to $10 trillion end with their term and cost what their payments say (" + wrong.slice(0, 3).join("; ") + ")");
  })();
}

// 13) Spending breakdown (real / today's $).
assert(rb.spending && rb.spending.annual, "summary exposes spending stats");
assert(Math.abs(rb.spending.firstYear - 40000) < 1, "first-year real spend = initial $40k");
assert(Math.abs(rb.spending.annual.p10 - rb.spending.annual.p90) < 1, "constant strategy: real spending is flat");
var rpAnn = H({ spending: { strategy: "percent", percent: 0.04 } }).spending.annual;
console.log("constant spend flat @ $" + Math.round(rb.spending.annual.median) +
  "; percent-of-portfolio range $" + Math.round(rpAnn.p10) + "-$" + Math.round(rpAnn.p90));
assert(rpAnn.p90 - rpAnn.p10 > 5000, "percent-of-portfolio spending varies year to year");
assert(rpAnn.min <= rpAnn.median && rpAnn.median <= rpAnn.max, "spending percentiles ordered");

// 14) Log-scaled ending-balance histogram (fixes the right-skew clustering).
if (core.histogramLog) {
  var lv = [];
  for (var li = 0; li < 60; li++) lv.push(0);               // failures -> first bin
  for (var li = 0; li < 900; li++) lv.push(3e5 + li * 5e4); // $300k .. $45.25M body
  lv.push(8e8);                                             // lone huge survivor (long tail)
  lv.sort(function (a, b) { return a - b; });
  var hl = core.histogramLog(lv, 24);
  var hsum = 0; for (var li = 0; li < hl.counts.length; li++) hsum += hl.counts[li];
  assert(hsum === lv.length, "log hist counts sum to N (" + hsum + "/" + lv.length + ")");
  assert(hl.log === true && hl.edges.length === 25 && hl.edges[0] === 0, "log hist exposes edges[nbins+1], edges[0]=0");
  assert(hl.max === 8e8, "log hist max = largest value");
  assert(hl.loEdge === Math.max(3e5, 8e8 * 1e-4), "loEdge = max(minPositive, hi*1e-4)");
  var inc = true; for (var li = 1; li < hl.edges.length; li++) if (!(hl.edges[li] > hl.edges[li - 1])) inc = false;
  assert(inc, "log hist edges strictly increasing (equal-ratio bins)");
  var nonEmpty = 0; for (var li = 0; li < hl.counts.length; li++) if (hl.counts[li] > 0) nonEmpty++;
  console.log("log hist: " + nonEmpty + "/24 bins populated, loEdge=$" + Math.round(hl.loEdge) + ", max=$" + Math.round(hl.max));
  assert(nonEmpty >= 4, "log bins spread the body across >=4 bars (got " + nonEmpty + ", vs ~1-2 for linear)");
  assert(hl.counts[0] >= 60, "first bin captures the $0 failures (" + hl.counts[0] + ")");
  // A single near-zero survivor must not stretch the axis to absurd width.
  var lv2 = [0, 0, 1, 8e8]; lv2.sort(function (a, b) { return a - b; });
  assert(Math.abs(core.histogramLog(lv2, 24).loEdge - 8e8 * 1e-4) < 1, "near-zero survivor: loEdge capped to hi*1e-4");
}

// 15) CAPE-based (Big ERN) dynamic withdrawal rule: WR = a + b / CAPE.
assert(self.SWR_CAPE && Array.isArray(self.SWR_CAPE.capeAnnual), "cape-data loaded (SWR_CAPE.capeAnnual)");
assert(data.cape && data.cape.length === data.years.length, "cape series attached to SWR_DATA, aligned to years");
assert(Math.abs(core.capeRate(0.015, 0.5, 30) - (0.015 + 0.5 / 30)) < 1e-12, "capeRate = a + b/CAPE (3.17% at CAPE 30)");
assert(core.capeRate(0.015, 0.5, 0) === 0.015, "capeRate falls back to intercept when CAPE invalid");
{
  var capeSp = { strategy: "cape", capeA: 0.015, capeB: 0.5, cape0: self.SWR_CAPE.latest.betterCape };
  var rc = H({ spending: capeSp });
  console.log("CAPE rule 75/25 30yr: success=" + (rc.successRate * 100).toFixed(1) + "%, start=" +
    rc.startYears.first + ", firstSpend=$" + Math.round(rc.spending.firstYear));
  // Floorless CAPE rule can never deplete (spends a fraction of the balance), like %-of-portfolio.
  assert(rc.successRate === 1, "floorless CAPE rule never fails (" + (rc.successRate * 100).toFixed(0) + "%)");
  // Backtest starts where the CAPE series does: Jan-1881, Shiller's own first month.
  assert(rc.startYears.first === 1881, "CAPE backtest starts 1881 (" + rc.startYears.first + ")");
  // Look-ahead regression: capeAnnual must hold START-of-year (January) values. If
  // sampling ever regresses to year-END, 1929 turns post-crash (~22) and 2000
  // drops off its January peak (~37) -- both leak the future into the backtest.
  var iy = function (y) { return data.years.indexOf(y); };
  assert(data.cape[iy(1929)] > 24 && data.cape[iy(1929)] < 30,
    "1929 CAPE is the pre-crash January value (" + data.cape[iy(1929)] + ")");
  assert(data.cape[iy(2000)] > 40,
    "2000 CAPE is the January dot-com peak (" + data.cape[iy(2000)] + ")");
  // Spending swings with valuation year to year (unlike constant dollar).
  assert(rc.spending.annual.p90 - rc.spending.annual.p10 > 3000, "CAPE spending varies year to year");
  // Downside must be visible: a rough retirement's leanest year sits well below the typical one.
  assert(rc.spending.leanestYear.p10 < rc.spending.leanestYear.median * 0.9,
    "CAPE rough-case leanest year (p10) is well below the typical leanest year");
  assert(rc.spending.annual.min < rc.spending.firstYear,
    "CAPE min single-year spend drops below the first year (fluctuates with downturns)");
  // A high real floor CAN break the plan -> ruin registers (not silently clamped).
  var rcFloor = H({ initialValue: 500000, spending: { strategy: "cape", capeA: 0.015, capeB: 0.5, cape0: 35, floor: 60000 } });
  assert(rcFloor.successRate < 1, "CAPE rule with too-high floor can fail (" + (rcFloor.successRate * 100).toFixed(0) + "%)");
  // Forward (MC) mode uses cape0 as the starting valuation: higher CAPE (richer)
  // => lower withdrawal rate => lower first-year spend. (Historical mode instead
  // uses each start year's ACTUAL CAPE, so cape0 doesn't move its first-year spend.)
  var loCape = self.SWR.mc.run(P({ spending: { strategy: "cape", capeA: 0.015, capeB: 0.5, cape0: 15 } }), data, { trials: 200, seed: 3 }).spending.firstYear;
  var hiCape = self.SWR.mc.run(P({ spending: { strategy: "cape", capeA: 0.015, capeB: 0.5, cape0: 45 } }), data, { trials: 200, seed: 3 }).spending.firstYear;
  assert(loCape > hiCape, "forward: lower starting CAPE => higher first-year spend (" + Math.round(loCape) + " vs " + Math.round(hiCape) + ")");
  // Monte Carlo path (no CAPE series) evolves a synthetic CAPE and runs without error.
  var mcCape = self.SWR.mc.run(P({ spending: capeSp }), data, { trials: 500, seed: 7 });
  assert(mcCape.successRate >= 0 && mcCape.successRate <= 1 && mcCape.spending, "MC CAPE path runs & summarizes");
  assert(mcCape.spending.annual.p90 - mcCape.spending.annual.p10 > 1000, "MC CAPE spending varies (synthetic CAPE evolves)");
  // First-year spread: historical cycles each read their OWN start-year CAPE, so
  // year-1 spending is a range; Monte Carlo always starts from cape0, so it isn't.
  assert(rc.spending.firstYearMax > rc.spending.firstYearMin + 1000,
    "historical CAPE: first-year spend varies by start year ($" + Math.round(rc.spending.firstYearMin) +
    " – $" + Math.round(rc.spending.firstYearMax) + ")");
  assert(Math.abs(mcCape.spending.firstYearMax - mcCape.spending.firstYearMin) < 1,
    "MC CAPE: every trial has the same first-year spend (starts at cape0)");
  // A spending ceiling caps the high-spend (cheap-market) start years at exactly
  // the ceiling while richer start years stay below it (the user's $50k scenario).
  var rcCeil = H({ initialValue: 1500000, years: 45,
    spending: { strategy: "cape", capeA: 0.01, capeB: 0.5, cape0: 36, ceiling: 50000 } });
  assert(Math.abs(rcCeil.spending.firstYearMax - 50000) < 1, "ceiling caps year-1 in cheap-market cycles at $50k");
  assert(rcCeil.spending.firstYearMin < 45000, "expensive start years spend under the cap (" +
    Math.round(rcCeil.spending.firstYearMin) + ")");
}

// 16) Withdrawal-timing math: VPW annuity-due factor + tax gross-up semantics.
{
  // VPW with returns exactly equal to the assumed rate must produce the textbook
  // annuity-DUE payment (withdrawals at the START of each year) every year, and
  // amortize to exactly $0 -- the defining property of the PMT(r,n,B,0,1) factor.
  var r5 = 0.05, N5 = 5;
  var pv = P({ years: N5, spending: { strategy: "vpw", vpwReturn: r5 } });
  var cvpw = core.simulateCycle(pv, { __port: [r5, r5, r5, r5, r5] }, [0, 0, 0, 0, 0]);
  var pmtDue = 1000000 * r5 / ((1 - Math.pow(1 + r5, -N5)) * (1 + r5)); // $219,975.7/yr
  var vpwConst = true;
  for (var vi = 0; vi < N5; vi++) if (Math.abs(cvpw.realWithdrawals[vi] - pmtDue) > 0.01) vpwConst = false;
  console.log("VPW due-PMT: withdrawals $" + cvpw.realWithdrawals[0].toFixed(2) + " (want $" + pmtDue.toFixed(2) + "), end=$" + cvpw.endValue.toFixed(4));
  assert(vpwConst, "VPW pays the annuity-due PMT every year when returns match the assumed rate");
  assert(Math.abs(cvpw.endValue) < 0.01, "VPW amortizes to exactly $0 in the final year");

  // Tax gross-up: netting $30k under a 25% effective tax on the gross withdrawal
  // requires drawing 30000/(1-0.25) = $40k -- so it must match a $40k no-tax plan
  // exactly, year for year (fees are 0 in P()).
  var tA = H({ taxRate: 0.25, spending: { strategy: "constant", initial: 30000 } });
  var tB = H({ spending: { strategy: "constant", initial: 40000 } });
  assert(tA.successRate === tB.successRate, "tax gross-up: 30k net @ 25% == 40k gross @ 0% (success)");
  assert(Math.abs(tA.endingReal.median - tB.endingReal.median) < 1e-6, "tax gross-up: identical balance paths");
}

// 17) Compound interest (closed-form future value).
if (self.SWR.compound) {
  var G = self.SWR.compound.grow;
  // Screenshot anchor (classic calculator): $1,500 @ 5%, 5 yrs, annual compounding -> $1,914.42.
  var c1 = G({ principal: 1500, annual: 0, years: 5, rate: 0.05, times: 1, timing: "start" });
  console.log("compound $1500 @5% 5yr annual: FV=$" + c1.fv.toFixed(2));
  assert(Math.abs(c1.fv - 1914.42) < 0.005, "FV matches the classic calculator ($" + c1.fv.toFixed(2) + " vs $1,914.42)");
  assert(Math.abs(G({ principal: 1500, annual: 0, years: 5, rate: 0.05, times: 1, timing: "end" }).fv - c1.fv) < 1e-9,
    "timing irrelevant when additions are $0");
  // Textbook annuity anchor: $100/mo ($1,200/yr over 12 periods) @6%/12 for 10 yrs.
  var cEnd = G({ principal: 0, annual: 1200, years: 10, rate: 0.06, times: 12, timing: "end" });
  var cStart = G({ principal: 0, annual: 1200, years: 10, rate: 0.06, times: 12, timing: "start" });
  assert(Math.abs(cEnd.fv - 16387.93) < 0.02, "ordinary annuity: $100/mo @6% 10yr = $16,387.93 (" + cEnd.fv.toFixed(2) + ")");
  assert(Math.abs(cStart.fv - 16469.87) < 0.02, "annuity due = ordinary x (1+i) (" + cStart.fv.toFixed(2) + ")");
  // 0% rate degenerates to plain accumulation.
  assert(G({ principal: 500, annual: 100, years: 8, rate: 0, times: 12, timing: "end" }).fv === 500 + 800,
    "0% rate: FV = principal + total additions");
  // Series + accounting identity.
  assert(c1.series.length === 6 && c1.series[0].balance === 1500, "series has years+1 points, starts at principal");
  assert(Math.abs(cEnd.fv - (cEnd.contributed + cEnd.interest)) < 1e-9, "fv = contributed + interest");
  var mono = true;
  for (var ci = 1; ci < cEnd.series.length; ci++) if (cEnd.series[ci].balance <= cEnd.series[ci - 1].balance) mono = false;
  assert(mono, "balance strictly grows with positive rate + additions");
  // Hostile inputs are clamped, never NaN/Infinity/hang.
  var cH = G({ principal: Infinity, annual: NaN, years: 1e9, rate: 999, times: 1e9, timing: "x" });
  assert(isFinite(cH.fv) && cH.years <= 200 && cH.times <= 365 && cH.rate <= 1,
    "hostile inputs clamped (years=" + cH.years + ", times=" + cH.times + ", fv finite=" + isFinite(cH.fv) + ")");
}

// 18) QR encoder (report share-link QR). The encoder is pure math, so most of
// its correctness is pinned by invariants + published spec anchors; the final
// authority is the real scan-back check done at review time (Vision framework
// decoding an actual rendered PNG).
if (self.SWR.qr) {
  var qr = self.SWR.qr, qi = qr._internals;

  // Geometry <-> spec-table cross-check across ALL 40 versions: leftover bits
  // after whole codewords must equal the spec's per-version remainder bits.
  assert(qi.selfCheck() === "", "QR geometry/table self-check clean (" + (qi.selfCheck() || "ok") + ")");
  // Famous capacity anchors: v1 = 26 total codewords (19 data at L, 16 at M);
  // v40 = 3706 total, 2956 data at L => the published 2,953-byte limit.
  assert(qi.totalCodewords(1) === 26 && qi.dataCodewords(1, "L") === 19 && qi.dataCodewords(1, "M") === 16,
    "v1 codeword counts match the spec (26/19/16)");
  assert(qi.totalCodewords(40) === 3706 && qi.dataCodewords(40, "L") === 2956,
    "v40 codeword counts match the spec (3706/2956)");
  assert(qi.pickVersion(2953) && qi.pickVersion(2953).version === 40 && qi.pickVersion(2954) === null,
    "byte capacity edge: 2953 fits v40, 2954 does not");

  // Published BCH anchors: format info for M/mask0 and L/mask0, version info 7.
  assert(qi.formatInfo("M", 0) === 0x5412, "format info M-0 = 0x5412 (spec anchor)");
  assert(qi.formatInfo("L", 0) === 0x77c4, "format info L-0 = 0x77C4 (spec anchor)");
  assert(qi.versionInfo(7) === 0x07c94, "version info v7 = 0x07C94 (spec anchor)");

  // Reed-Solomon: the published 1-M tutorial vector, then the divisibility
  // invariant (data||EC evaluates to 0 at every generator root a^0..a^(n-1)).
  var rsData = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  var rsWant = [196, 35, 39, 119, 235, 215, 231, 226, 93, 23];
  assert(qi.rsEC(rsData, 10).join(",") === rsWant.join(","), "RS EC matches the published 1-M vector");
  function polyEvalsToZeroAtRoots(cw, nEC) {
    for (var e = 0; e < nEC; e++) {
      var x = qi.EXP[e], acc = 0;
      for (var k = 0; k < cw.length; k++) acc = qi.gfMul(acc, x) ^ cw[k];
      if (acc !== 0) return false;
    }
    return true;
  }
  var okRoots = true;
  [[1, "M"], [5, "L"], [12, "M"], [27, "L"]].forEach(function (ve) {
    var v = ve[0], ec = ve[1];
    var payload = [];
    for (var k = 0; k < qi.dataCodewords(v, ec) - 3; k++) payload.push((k * 37 + v) & 0xff);
    // Rebuild one block's data+EC and verify the root property directly.
    var blockData = payload.slice(0, 10);
    var ecw = qi.rsEC(blockData, 16);
    if (!polyEvalsToZeroAtRoots(blockData.concat(ecw), 16)) okRoots = false;
  });
  assert(okRoots, "RS codewords vanish at all generator roots (divisibility invariant)");

  // Structural checks on a real encode (typical share-link scale).
  var urlish = "https://rosesolutions.work/webswr/#" + new Array(700).join("A");
  var q1 = qr.encode(urlish);
  assert(q1 && q1.size === 17 + 4 * q1.version, "matrix size = 17+4v (v" + q1.version + ", " + q1.size + "px)");
  function finderAt(m, r0, c0) {
    return m[r0][c0] === 1 && m[r0 + 1][c0 + 1] === 0 && m[r0 + 3][c0 + 3] === 1 && m[r0 + 6][c0 + 6] === 1;
  }
  assert(finderAt(q1.mat, 0, 0) && finderAt(q1.mat, 0, q1.size - 7) && finderAt(q1.mat, q1.size - 7, 0),
    "finder patterns at three corners");
  var timingOK = true;
  for (var tc = 8; tc < q1.size - 8; tc++) if (q1.mat[6][tc] !== (tc % 2 === 0 ? 1 : 0)) timingOK = false;
  assert(timingOK, "timing row alternates dark/light");
  assert(q1.mat[4 * q1.version + 9][8] === 1, "dark module present");
  var q2 = qr.encode(urlish);
  assert(JSON.stringify(q1.mat) === JSON.stringify(q2.mat), "encoding is deterministic");
  assert(qr.encode("A").version === 1, "1-byte payload uses version 1");
  assert(qr.encode(new Array(3002).join("x")) === null, "payload beyond v40 capacity returns null (QR skipped)");
}

console.log("\nRESULT: " + pass + " passed, " + fail + " failed");
if (fail > 0) throw new Error(fail + " test(s) failed");
