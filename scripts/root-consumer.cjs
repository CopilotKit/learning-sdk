const assert = require("node:assert/strict");

// The package is ESM only. Node 20.19.6 and 22.12 or later load it through require(esm).
const { parseTrajectoryEvent, LearningError } = require("learning-sdk");
const event = { type: "CUSTOM", name: "task.saved", value: { ok: true }, timestamp: 1 };
assert.deepEqual(parseTrajectoryEvent(event), event);
assert.throws(() => parseTrajectoryEvent({}), LearningError);
assert.equal(typeof require("learning-sdk/capture").createTrajectoryCapture, "function");
assert.equal(typeof require("learning-sdk/capture/server").createTrajectoryGrantIssuer, "function");
assert.equal(typeof require("learning-sdk/atif").ingestAtif, "function");
assert.equal(typeof require("learning-sdk/evidence/server").createEvidenceClient, "function");
