// Stand-ins for the browser's Worker and clock, loaded before ui.js by
// tests/late_answers.js's bundle. A job is only answered when the test says so, and
// timers only go off when it moves the clock on, so events can be played in any order.
var WORKERS = []; // every worker the page has made, oldest first
var Worker = function () { this.jobs = []; this.stopped = false; WORKERS.push(this); };
Worker.prototype.postMessage = function (job) { this.jobs.push(JSON.parse(JSON.stringify(job))); };
Worker.prototype.terminate = function () { this.stopped = true; };
// Does the oldest job, with the real js/worker.js, and delivers what that posts. Also when
// the worker has been stopped: its answer may already have been on its way.
Worker.prototype.answer = function () {
  var out = workerPosts(this.jobs.shift()), w = this;
  out.forEach(function (m) { w.onmessage({ data: m }); });
  return out[out.length - 1];
};
var importScripts = function () {}; // js/worker.js's modules are in the bundle already
function workerPosts(job) {
  var out = [];
  self.postMessage = function (m) { out.push(m); };
  self.onmessage({ data: job });
  return out;
}

var NOW = 0, TIMERS = [];
setTimeout = function (fn, ms) { TIMERS.push({ at: NOW + (ms || 0), fn: fn }); return TIMERS.length; };
clearTimeout = function (id) { if (TIMERS[id - 1]) TIMERS[id - 1].fn = null; };
function wait(ms) {
  NOW += ms;
  for (var i = 0; i < TIMERS.length; i++) { // timers set by a timer are at the end, so they are seen too
    var fn = TIMERS[i].fn;
    if (fn && TIMERS[i].at <= NOW) { TIMERS[i].fn = null; fn(); }
  }
}
