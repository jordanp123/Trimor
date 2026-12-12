// Runs BEFORE the DOM shim. Plants a hostile share-link hash so we can prove the
// app bounds attacker-controlled input (the URL hash) instead of hanging or
// exhausting memory. atob() in the shim is identity, so the raw JSON is fine here.
var _inc = new Array(100000).fill([1e308, 1, 50, 1]); // must NOT spawn 100k rows; amounts must be clamped
// Hostile NOTE: markup + huge length -> must land as an inert, 24-char-capped input value.
_inc[0] = [1e308, 1, 50, 1, "<img src=x onerror=alert(1)>" + new Array(100000).join("A")];
// Hostile income SOURCE codes (6th element): every one must fall back to Soc. Sec.
// (the conservative source), never index outside the list or reach a prototype.
_inc[1] = [1000, 1, 5, 1, "", "__proto__"];
_inc[2] = [1000, 1, 5, 1, "", 999];
_inc[3] = [1000, 1, 5, 1, "", { valueOf: 1 }];
_inc[4] = [1000, 1, 5, 1, "", -1];
_inc[5] = [1000, 1, 5, 1, "", 1];   // a VALID code: must still be honoured (Pension)
// Values that make String() and unary + THROW (toString isn't a function), and
// a row that isn't a list. Either used to stop the link restore partway: later
// rows were silently dropped and invalid dropdown values were never reset.
_inc[6] = [{ toString: "x" }, 1, 5, 1, "", { toString: "x" }];
_inc[7] = null;
_inc[8] = [1234, 1, 5, 1, "after-junk", 1]; // must still load after both
var _adj = new Array(100000).fill([0, 1e308, 1, 50, 1]);
_adj[0] = [0, 1e308, 1, 50, 1, { evil: 1 }]; // non-string note -> must be dropped, not stringified
this.__SWR_TEST_HASH = "#" + JSON.stringify({
  years: "999999999",          // must be rejected, not used to size arrays
  initialValue: "1e400",       // parses to Infinity -> must be rejected
  initialSpend: "1e308",       // must be clamped (buildParams), not just rejected
  mcTrials: "999999999",       // must be capped
  mcSeed: "424242",            // must SURVIVE init()'s seed randomization (share links replay exactly)
  withdrawFreqVal: "monthly",  // percentage monthly-payout flag must round-trip through the hash
  runMonteCarlo: 0,
  py: "__proto__",          // plan start year: must be ignored, not coerced
  ssCutOn: 1,
  ssCutPct: "1e308",        // must be refused by validate(), never used
  ssCutYear: "-99999",
  partnerOn: 1,
  partnerAge: "1e308",      // must be clamped when the chart reads it
  partnerSex: "<img src=x onerror=alert(1)>", // not an option: must stay inert, and reset to the default
  // Values no dropdown offers. strategy "x" once showed a blank strategy, hid the
  // spending field and ran constant-dollar on an amount nobody could see; each
  // of these must come back as its field's default.
  strategy: "x",
  sex: "unicorn",
  inflationMode: "<b>fixed</b>",
  mcMethod: "__proto__",
  // The LAST field a link restores, holding a value String() throws on: with
  // the reset of invalid dropdowns after the loop, the throw used to skip it.
  gsolveTarget: { toString: "x" },
  longevity: "__proto__",   // not an option: must fall back to the default setback, never the raw table
  inc: _inc,
  adj: _adj,
});
