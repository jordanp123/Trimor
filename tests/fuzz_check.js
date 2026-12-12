// Appended after ui.js by tests/fuzz_links.py: prints one RESULT line saying
// what the page did with the share link planted before it loaded. Defined just
// before this file: __FUZZ_OPTIONS, the values each choice field may hold (read
// from ui.js, so the two can't drift).
(function () {
  var g = function (id) { return document.getElementById(id); };
  function textOf(n) {
    var s = n && n.textContent ? String(n.textContent) : "";
    ((n && n.children) || []).forEach(function (c) { s += textOf(c); });
    return s;
  }
  var msg = g("formMsg").textContent, big = g("successBig").textContent;
  var label = textOf(g("successLabel"));
  // Everything the page itself computed and put on screen. (Not formMsg: a
  // refusal names the offending row by its note, which the link chose.)
  var shown = ["successBig", "successLabel", "headStats", "detailBody", "refreshNote", "dataWarning", "staleNote"]
    .map(function (id) { return textOf(g(id)); }).join(" ");
  var bad = (shown.match(/NaN|Infinity|undefined|\[object/g) || []).slice(0, 3);
  var badSel = Object.keys(__FUZZ_OPTIONS).filter(function (k) {
    return __FUZZ_OPTIONS[k].indexOf(String(g(k).value)) < 0;
  });
  // A complete restore: every plain value the link gave a field reached it (the
  // driver leaves out money and choice fields), and every row that is a list
  // became a row on the page. (__FUZZ_EXPECT and __FUZZ_ROWS come from it too.)
  var notApplied = Object.keys(__FUZZ_EXPECT).filter(function (k) {
    var e = g(k), v = __FUZZ_EXPECT[k];
    return e.type === "checkbox" ? e.checked !== !!(+v) : String(e.value) !== String(v);
  });
  var got = [g("incomeRows").querySelectorAll(".flowrow").length, g("adjustRows").querySelectorAll(".flowrow").length];
  var want = [__FUZZ_ROWS.inc, __FUZZ_ROWS.adj];
  var rows = got.join("/") + (got[0] === want[0] && got[1] === want[1] ? "" : "!=" + want.join("/"));
  var outcome = msg ? "refused"
    : /%$/.test(big) ? "ran"
    : big === "—" && label.indexOf("Not enough historical data") >= 0 ? "insufficient"
    : "neither";
  console.log("RESULT " + outcome + " bad=" + bad.join(",") + " badselect=" + badSel.join(",") +
    " notapplied=" + notApplied.join(",") + " rows=" + rows +
    " | " + (msg ? msg.slice(0, 80) : big + " " + label.slice(0, 60)));
})();
