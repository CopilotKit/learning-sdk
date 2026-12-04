const assert = require("node:assert/strict");
const { parseTrajectoryEvent } = require("learning-sdk");
const event = { type: "CUSTOM", name: "task.saved", value: { ok: true }, timestamp: 1 };
assert.deepEqual(parseTrajectoryEvent(event), event);

// ESM subpaths supported by the scoped SDK load through require(esm) on Node 20.19+.
assert.equal(typeof require("learning-sdk/capture").createTrajectoryCapture, "function");
assert.equal(typeof require("learning-sdk/capture/server").createTrajectoryGrantIssuer, "function");
assert.equal(typeof require("learning-sdk/atif").ingestAtif, "function");
