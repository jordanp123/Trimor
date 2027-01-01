// Runs one headless test bundle in Node: node tests/run_bundle.js BUNDLE
// (tests/runjs.sh uses this where macOS's osascript doesn't exist. No packages needed.)
//
// The bundle runs as one plain script in the global scope, as it does in osascript.
// Node's extra globals (fetch, navigator, process and so on) are taken away first.
// JavaScriptCore has none of them, so page code that uses something the shims don't
// provide fails here as well, instead of quietly finding Node's version of it.
//
// A bundle reports a failed check by throwing. Nothing here catches that, so Node
// prints the error and ends with exit code 1.
"use strict";
const fs = require("fs");
const vm = require("vm");

const file = process.argv[2];
const code = fs.readFileSync(file, "utf8");
const standard = new Set(vm.runInNewContext("Object.getOwnPropertyNames(globalThis)")).add("console");
for (const name of Object.getOwnPropertyNames(globalThis)) {
  if (!standard.has(name)) delete globalThis[name];
}
vm.runInThisContext(code, { filename: file });
