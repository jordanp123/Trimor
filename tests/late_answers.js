// Late answers: Monte Carlo runs and the solvers work in the background, and the user can
// change the plan, press Run or press Print before they are done. Whatever arrives late
// must never end up beside another plan: a $70k plan was once printed with the 95.4% of
// the $30k plan run before it, instead of its own 29.6%. The other tests have no Worker
// (everything is answered at once), so none of them can see this.
var fails = 0;
function A(c, m) { if (c) console.log("  ok: " + m); else { fails++; console.log("  FAIL: " + m); } }
function g(id) { return document.getElementById(id); }
function fire(n, type) { (n._ev[type] || []).forEach(function (fn) { fn({ preventDefault: function () {} }); }); }
function text(n) { return (n.textContent || "") + (n.children || []).map(function (c) { return " " + text(c); }).join(""); }
function type(id, v) { g(id).value = String(v); fire(g(id), "input"); fire(g("inputs"), "input"); }
function press(id) { fire(g(id), "click"); }
function run() { fire(g("inputs"), "submit"); }
function choose(id, k) { fire(g(id).querySelectorAll("button")[k], "click"); }
function newest() { return WORKERS[WORKERS.length - 1]; }
function rate(job) { var out = workerPosts(job); return out[out.length - 1].summary.successRate; }
function mc() { return SWR.ui.__mc(); }
function mcTab() { return !g("trajMode").querySelector('[data-mode="montecarlo"]').disabled; }
function printed() { (window._ev.beforeprint || []).forEach(function (f) { f(); }); return text(g("report")); }
function pct(x) { return (100 * x).toFixed(1) + "%"; }
function monteCarlo(on) { g("runMonteCarlo").checked = on; fire(g("runMonteCarlo"), "change"); }
function calm() { return g("progressWrap").hidden === true; } // no progress bar left behind

A(WORKERS.length === 1 && newest().jobs.length === 1 && newest().jobs[0].type === "montecarlo",
  "opening the page gives one job to one worker");
type("mcTrials", 2000); type("mcSeed", 7); type("years", 50);

console.log("  -- a new run ends the one before it");
(function () {
  type("initialSpend", 30000); run();
  var a = newest(), jobA = a.jobs[0];
  A(WORKERS.length === 2 && WORKERS[0].stopped, "a run started while another is still going replaces its worker");
  monteCarlo(false); type("initialSpend", 70000); run();
  A(a.stopped && calm(), "so does a run without Monte Carlo");
  a.answer();
  A(mc() === null && !mcTab(), "the $30k plan's late answer isn't attached to the $70k plan");
  var paper = printed();
  A(paper.indexOf("$70,000/yr") >= 0 && !/Results — Monte Carlo/.test(paper), "...nor printed with it");

  monteCarlo(true); run();
  var b = newest(), jobB = b.jobs[0];
  A(b !== a && b.jobs.length === 1 && jobB.params.spending.initial === 70000, "a run doesn't wait for the one it replaces");
  type("initialSpend", 75000); type("initialSpend", 70000);
  b.answer();
  A(mc() && mc().successRate === rate(jobB) && rate(jobB) < rate(jobA) - 0.3 && mcTab() && calm(),
    "its own answer is attached (" + pct(rate(jobB)) + "; the $30k plan's is " + pct(rate(jobA)) + ")");
  paper = printed();
  A(paper.indexOf("$70,000/yr") >= 0 && paper.indexOf(pct(rate(jobB)).slice(0, -1)) >= 0, "...and printed");
  var made = WORKERS.length; run();
  A(WORKERS.length === made && newest() === b && b.jobs.length === 1, "an idle worker is used again");
  b.answer();
})();

console.log("  -- inputs that are refused");
(function () {
  type("initialSpend", 40000); run();
  var w = newest(), job = w.jobs[0];
  type("initialValue", 0); run();
  A(/starting portfolio/.test(g("formMsg").textContent) && !w.stopped && w.jobs.length === 1, "a refused run leaves the one before it alone");
  w.answer();
  A(mc() && mc().successRate === rate(job) && g("staleNote").hidden === false,
    "whose answer still belongs to the results on screen, which are marked as out of date");
  type("initialValue", 1000000); run(); newest().answer();
})();

console.log("  -- printing");
(function () {
  var n = _printed;
  press("printBtn");
  A(_printed === n && newest().jobs.length === 1, "Print waits for Monte Carlo");
  newest().answer();
  A(_printed === n + 1 && /Results — Monte Carlo/.test(text(g("report"))), "...and prints when it is done");
  wait(20000);
  A(_printed === n + 1, "...once");
  press("printBtn"); wait(15000);
  A(_printed === n + 2 && !/Results — Monte Carlo/.test(text(g("report"))), "after 15 seconds it prints the historical results alone");
  newest().answer();
  A(_printed === n + 2 && mc() !== null, "...and not again when Monte Carlo is done after all");
  press("printBtn"); type("initialSpend", 60000); run(); newest().answer(); wait(20000);
  A(_printed === n + 2, "Run ends a print that was still waiting: it was for the plan before");
  press("printBtn"); type("initialValue", -5); press("printBtn"); type("initialValue", 1000000); newest().answer();
  A(_printed === n + 3, "a refused Print leaves the one that is waiting alone");
})();

console.log("  -- the solvers");
(function () {
  choose("solveBasis", 1); type("targetSuccess", 90); type("years", 30); type("initialSpend", 60000); run(); newest().answer();
  press("solveBtn");
  var w = newest(), made = WORKERS.length;
  A(w.jobs.length === 1 && w.jobs[0].type === "solve" && /Finding max/.test(g("formMsg").textContent) && !calm(), "a solver works in the background");
  press("solveBtn");
  A(w.jobs.length === 1, "pressing it again changes nothing");
  type("feeRate", 1);
  A(w.stopped && /changed the plan during the search/.test(g("formMsg").textContent) && calm(), "editing the plan stops the search and says so");
  w.answer();
  A(g("initialSpend").value === "60,000" && g("solveResult").hidden && WORKERS.length === made, "...so its late answer changes nothing");
  type("feeRate", 0.1); press("solveBtn"); w = newest();
  type("targetSuccess", 80); type("currentAge", 70); wait(2000);
  A(!w.stopped, "the target and the ages aren't part of the plan: the search goes on");
  w.answer();
  var spend = +g("initialSpend").value.replace(/,/g, "");
  A(spend > 30000 && spend < 50000 && g("solveResult").hidden === false && /Max spending for 90%/.test(text(g("solveResult"))),
    "its answer is filled in, for the target it was asked for ($" + spend + " at 90%)");
  A(newest().jobs.length === 1 && newest().jobs[0].params.spending.initial === spend, "...and run");
  newest().answer();
  A(mc().successRate >= 0.9, "...and holds (" + pct(mc().successRate) + ")");
  press("printBtn"); newest().answer();
  A(g("solveResult").hidden === false, "printing the same plan keeps the solver's answer");
  type("initialSpend", 90000); press("printBtn");
  A(g("solveResult").hidden, "printing another plan takes it away");
  newest().answer();
  A(!/came in at/.test(text(g("solveResult"))), "...and that plan's rate isn't held against the solver");

  type("targetSuccess", 95); press("solveBtn"); w = newest(); run();
  A(w.stopped && newest() !== w && g("formMsg").textContent === "", "Run ends a search");
  w.answer();
  A(g("initialSpend").value === "90,000" && g("solveResult").hidden, "...whose late answer changes nothing");
  newest().answer();

  // A run that is still going when a solver starts belongs to the plan on screen.
  type("initialSpend", 50000); run(); w = newest(); var job = w.jobs[0];
  press("solveBtn");
  A(newest() === w && w.jobs.length === 2, "a solver waits for the run that is still going");
  w.answer();
  A(mc() && mc().successRate === rate(job), "...whose answer is attached to its plan");
  w.answer(); newest().answer();
  A(+g("initialSpend").value.replace(/,/g, "") < 50000 && mc().successRate >= 0.95, "...before the solver changes the plan (" + pct(mc().successRate) + ")");
})();

console.log("  -- the guardrail solver");
(function () {
  g("strategy").value = "percent"; fire(g("strategy"), "change");
  choose("gsolveBasis", 1); type("spendPercent", 5); type("spendFloor", 35000); type("spendCeiling", ""); run(); newest().answer();
  press("gsolveBtn"); var w = newest();
  A(w.jobs.length === 1 && w.jobs[0].type === "gsolve" && /Solving the ceiling/.test(text(g("gsolveResult"))), "it works in the background too");
  choose("withdrawFreq", 1);
  A(w.stopped && /changed the plan during the search/.test(text(g("gsolveResult"))), "...and is stopped by a change made with a button");
  w.answer();
  A(g("spendCeiling").value === "", "...so its late answer changes nothing");
  press("gsolveBtn"); w = newest(); press("printBtn");
  A(w.stopped && g("gsolveResult").hidden, "a new run ends it, and takes its “Solving…” away");
  newest().answer();
  // No answer for the plan: nothing is run again, so what was still going has to go on.
  type("spendFloor", 90000); run(); w = newest(); var job = w.jobs[0];
  press("gsolveBtn"); w.answer(); w.answer();
  A(/Not achievable/.test(text(g("gsolveResult"))) && g("spendCeiling").value === "" && mc() && mc().successRate === rate(job) && calm(),
    "a floor that is too high gets no ceiling, and the plan on screen keeps its Monte Carlo result");
})();

console.log("  -- a worker that fails");
(function () {
  g("strategy").value = "constant"; fire(g("strategy"), "change");
  type("initialSpend", 45000); run(); newest().answer();
  press("solveBtn"); var w = newest(); wait(2999);
  A(!w.stopped && g("solveResult").hidden, "a solver gets three seconds for a sign of life");
  w.onmessage({ data: { type: "progress", value: 0.1 } }); wait(2999);
  A(!w.stopped, "...from each one it gives");
  wait(1);
  A(w.stopped && g("solveResult").hidden === false && +g("initialSpend").value.replace(/,/g, "") < 45000, "then the page does the search itself");
  var spend = g("initialSpend").value; type("initialSpend", 45000);
  w.answer();
  A(g("initialSpend").value === "45,000" && spend !== "45,000", "...and ignores the answer when it comes after all");
  run(); w = newest(); var job = w.jobs[0];
  w.onmessage({ data: { type: "error", message: "out of order" } });
  A(mc() && mc().successRate === rate(job) && calm(), "a run that fails in the worker is done on the page");
  // One that fails there as well is reported, and must not block what comes next.
  var real = SWR.mc.run; SWR.mc.run = function () { throw new Error("no memory"); };
  run(); newest().onmessage({ data: { type: "error", message: "no memory" } });
  A(/Monte Carlo error: no memory/.test(g("formMsg").textContent) && mc() === null && calm(), "...and if it fails there too, the page says so");
  press("solveBtn"); newest().onmessage({ data: { type: "error", message: "no memory" } });
  A(/Monte Carlo error: no memory/.test(g("formMsg").textContent) && calm(), "the same for a solver");
  SWR.mc.run = real; press("solveBtn");
  A(newest().jobs.length > 0 && newest().jobs[newest().jobs.length - 1].type === "solve", "...which can be started again");
  // It can't be loaded at all: everything it owed is done here, and what follows too.
  run(); w = newest(); job = w.jobs[0]; press("solveBtn"); w.onerror(); wait(12);
  A(w.stopped && g("solveResult").hidden === false && mc() && mc().successRate >= 0.95, "a worker that can't be loaded: the page does all it owed, the solver's answer included");
  var made = WORKERS.length;
  type("initialSpend", 30000); run(); type("initialSpend", 70000); run(); wait(12);
  A(WORKERS.length === made && mc() && mc().successRate < 0.6, "...and from then on works without one, still one run at a time (" + pct(mc().successRate) + ")");
})();

console.log("  -- a solver needs valid Monte Carlo settings, even while Monte Carlo is off");
(function () {
  monteCarlo(false); type("initialSpend", 40000); run();
  type("mcBlockMin", 9); type("mcBlockMax", 3);
  press("solveBtn"); wait(12);
  A(/Shortest streak/.test(g("formMsg").textContent) && g("initialSpend").value === "40,000" && !g("runMonteCarlo").checked && g("solveResult").hidden,
    "a contradiction is refused before anything is searched or changed");
  type("mcBlockMin", 2); type("mcBlockMax", 8);
})();

console.log("  -- a share link opened in this tab");
(function () {
  var loads = 0; location.reload = function () { loads++; };
  (window._ev.hashchange || []).forEach(function (f) { f(); });
  A(loads === 1, "the page is loaded afresh, so the link's plan replaces this one");
})();

console.log("\nLATE ANSWERS: " + (fails ? fails + " FAILED" : "all passed"));
if (fails) throw new Error(fails + " late-answer check(s) failed");
