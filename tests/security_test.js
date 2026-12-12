// Security: init() has already run with a hostile share-link hash (planted by
// _hostile_hash.js). Reaching this point at all means the app did NOT hang. Now
// confirm the specific bounds held.
var fails = 0;
function A(c, m) { if (c) console.log("  ok: " + m); else { fails++; console.log("  FAIL: " + m); } }

var incRows = document.getElementById("incomeRows").children.length;   // incl. 1 header
var adjRows = document.getElementById("adjustRows").children.length;
A(incRows <= 51, "income rows capped despite 100k in hash (got " + incRows + ")");
A(adjRows <= 51, "adjustment rows capped despite 100k in hash (got " + adjRows + ")");

// Hostile notes: a ~100KB markup string must land as an INERT input value capped
// at 24 chars, and a non-string note must be dropped entirely.
var noteVal = document.getElementById("incomeRows").querySelectorAll(".flowrow")[0].querySelector(".f-note").value;
A(noteVal.length <= 24, "hash-planted note capped to 24 chars (got " + noteVal.length + ")");
A(noteVal.indexOf("<img") === 0, "hostile note stored as an inert value, not parsed");
var adjNote = document.getElementById("adjustRows").querySelectorAll(".flowrow")[0].querySelector(".f-note").value;
A(adjNote === "", "non-string note from the hash dropped (got '" + adjNote + "')");

// New share-link fields (income source, plan start year, Social Security cut,
// partner): attacker-shaped values must fall back safely, never corrupt state.
(function () {
  var rows = document.getElementById("incomeRows").querySelectorAll(".flowrow");
  var srcs = [1, 2, 3, 4].map(function (i) { return rows[i].querySelector(".f-src").value; });
  A(srcs.every(function (v) { return v === "ss"; }),
    "junk income-source codes (__proto__, 999, object, -1) all fall back to Soc. Sec. (" + srcs.join(",") + ")");
  A(rows[5].querySelector(".f-src").value === "pension", "a valid source code from the hash is still honoured");
  var hint = document.getElementById("ssCutHint").textContent, yr = new Date().getFullYear();
  A(hint.indexOf("starts in " + yr) >= 0,
    "a hostile plan start year ('__proto__') is ignored; the plan still starts in " + yr);
  A(!/NaN|undefined|Infinity/.test(hint), "the Social Security hint never shows NaN/undefined/Infinity");
  // The run itself must be refused (years is absurd), so nothing downstream ran
  // on the hostile cut values; and validate() would refuse them on their own.
  A(document.getElementById("formMsg").textContent.length > 0, "the hostile plan is refused rather than run");
  // Partner age is clamped where it is read, even with no run.
  var age = Math.max(18, Math.min(110, Math.round(+document.getElementById("partnerAge").value || 65)));
  A(age === 110, "a 1e308 partner age clamps to 110 at the point of use");
  A(document.getElementById("longevity").value === "2",
    "a hostile longevity value ('__proto__') falls back to the default 2-year setback, never the raw table");
  // Folds: a link that changes a folded setting opens its fold, and the summary
  // lines render hostile values as plain text, never NaN/undefined/markup.
  A(document.getElementById("foldIncome").open === true,
    "the hostile link's Social Security values open Income and expenses on load");
  ["sumIncome", "sumAssumptions", "sumMc", "sumMoreAssets"].forEach(function (id) {
    var t = document.getElementById(id).textContent;
    A(!/NaN|undefined|\[object|<img/.test(t), id + " stays clean text: '" + t.slice(0, 90) + "'");
  });
})();

// A share-link seed must override init()'s load-time randomization (the random
// seed is written BEFORE loadHash), or shared links stop replaying exactly.
A(document.getElementById("mcSeed").value === "424242",
  "hash-restored MC seed survives load-time randomization (got " + document.getElementById("mcSeed").value + ")");

// The monthly-payout flag must round-trip through the share hash and be
// reflected onto the segmented control (hidden input + seg-on button state).
A(document.getElementById("withdrawFreqVal").value === "monthly",
  "hash-restored withdrawal frequency = monthly (got " + document.getElementById("withdrawFreqVal").value + ")");
var _freqBtns = document.getElementById("withdrawFreq").querySelectorAll("button");
A(_freqBtns[1].classList.contains("seg-on") && !_freqBtns[0].classList.contains("seg-on"),
  "restored frequency reflected onto the seg control (Monthly active)");

// A value String() throws on, and a row that isn't a list, must not stop the
// restore partway: the rows after them still load.
(function () {
  var rows = document.getElementById("incomeRows").querySelectorAll(".flowrow"), found = false;
  for (var i = 0; i < rows.length; i++) if (rows[i].querySelector(".f-note").value === "after-junk") found = true;
  A(found, "a row after a poisoned row and a null row still loads (the restore no longer stops partway)");
})();

// Dropdown values the page doesn't offer come back as each field's default,
// so a link can never run a fallback the reader can't see -- even when the link
// also carries a value that used to make the restore throw before this reset.
[["strategy", "constant"], ["sex", "male"], ["partnerSex", "female"], ["inflationMode", "cpi"], ["mcMethod", "varblock"]]
  .forEach(function (pair) {
    var v = document.getElementById(pair[0]).value;
    A(v === pair[1], "a link's unknown " + pair[0] + " is reset to the default " + pair[1] + " (got " + v + ")");
  });

// years=1e9 / portfolio=Infinity must fail validation, so no simulation ran.
A(document.getElementById("formMsg").textContent.length > 0, "hostile numbers rejected by validate() (no compute)");
A(!/%/.test(document.getElementById("successBig").textContent), "no bogus results rendered from hostile input");

// Engine-level hard cap, independent of the UI: absurd trial counts are bounded.
var p = {
  initialValue: 1e6, years: 30, allocation: { stocks: 1 }, feeRate: 0, taxRate: 0,
  spending: { strategy: "percent", percent: 0.04 }, incomes: [], adjustments: [],
};
var mc = self.SWR.mc.run(p, self.SWR_DATA, { method: "bootstrap", trials: 999999999, seed: 1, successOnly: true });
// Asserted against the exported constant, not a literal: the point is that a
// hostile or fat-fingered input CANNOT exceed the engine's own limit, which
// is a property that must survive the limit being retuned.
A(mc.total === self.SWR.mc.MAX_TRIALS,
  "Monte Carlo trials hard-capped at the engine limit " + self.SWR.mc.MAX_TRIALS +
  " (got " + mc.total + ")");
A(self.SWR.mc.MAX_TRIALS > 0 && self.SWR.mc.MAX_TRIALS <= 1000000,
  "the cap itself is sane (" + self.SWR.mc.MAX_TRIALS + ")");

// CAPE rule with absurd constants must stay finite (UI clamps a/b/CAPE; the engine
// clamps spending to the balance, so no input can produce NaN/Infinity or a hang).
var capeP = {
  initialValue: 1e6, years: 30, allocation: { stocks: 1 }, feeRate: 0, taxRate: 0,
  spending: { strategy: "cape", capeA: 999, capeB: 999, cape0: 1 }, incomes: [], adjustments: [],
};
var cr = self.SWR.core.runHistorical(capeP, self.SWR_DATA);
A(isFinite(cr.endingReal.median) && cr.successRate >= 0 && cr.successRate <= 1,
  "CAPE rule stays bounded under absurd a/b (no NaN/Infinity)");

// Recovery run: fix only the fields validate() rejects and re-submit -- the
// hostile initialSpend (1e308, planted by the hash) must be CLAMPED by
// buildParams, and everything rendered must stay finite.
var fire = function (el, type) { (el && el._ev && el._ev[type] || []).forEach(function (fn) { fn({ preventDefault: function () {} }); }); };
document.getElementById("initialValue").value = "1000000";
document.getElementById("years").value = "30";
fire(document.getElementById("inputs"), "submit");
A(document.getElementById("formMsg").textContent.indexOf("Social Security") >= 0,
  "with years fixed, the hostile Social Security cut is what still blocks the run (" +
  document.getElementById("formMsg").textContent + ")");
document.getElementById("initialValue").value = "1000000";
document.getElementById("years").value = "30";
// The hostile Social Security cut is ALSO refused by validate() now, so a
// recovering user has to correct it too -- that refusal is the right behaviour.
document.getElementById("ssCutPct").value = "78";
document.getElementById("ssCutYear").value = "2032";
fire(document.getElementById("inputs"), "submit");
var big = document.getElementById("successBig").textContent;
A(/%$/.test(big), "recovery run renders a success % despite hostile initialSpend (" + big + ")");
function textOf(n) {
  var s = n && n.textContent ? String(n.textContent) : "";
  ((n && n.children) || []).forEach(function (c) { s += textOf(c); });
  return s;
}
var rendered = big + textOf(document.getElementById("headStats")) + textOf(document.getElementById("detailBody"));
A(!/Infinity|NaN/.test(rendered), "no Infinity/NaN anywhere in rendered results");

// Malformed/garbage hashes must be swallowed, never thrown.
A(typeof self.SWR.core.runHistorical === "function", "modules intact after hostile load");

console.log("\nSECURITY: " + (fails ? fails + " FAILED" : "all passed"));
if (fails) throw new Error("security checks failed");
