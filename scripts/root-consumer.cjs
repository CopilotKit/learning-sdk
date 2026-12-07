const assert = require("node:assert/strict");

// The packages are ESM only. Node 20.19.6 and 22.12 or later load them through require(esm).
const { createLearningSdk, LearningError, ingestAtif } = require("learning-sdk");
assert.equal(typeof createLearningSdk, "function");
assert.equal(typeof ingestAtif, "function");
assert.throws(() => createLearningSdk({}), LearningError);
assert.equal(typeof require("learning-sdk/browser").createCapture, "function");
assert.equal(typeof require("@learning-sdk/server").createLearningSdk, "function");
