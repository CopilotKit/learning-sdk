import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createAgUiCapture } from "@learning-sdk/ag-ui";
import { createLearningSdk } from "@learning-sdk/server";

const script = fileURLToPath(import.meta.url);
const read = (path) => JSON.parse(readFileSync(path, "utf8"));

async function runConsumer(mode, dir, apiUrl) {
  // This fixture has one producer and one pending row. Each process uses the same host file.
  const pending = join(dir, "outbox.json");
  const outbox = {
    async append(batch) {
      writeFileSync(pending, JSON.stringify(batch), { flag: "wx" });
    },
    async drain(deliver) {
      if (!existsSync(pending)) return;
      const decision = await deliver(read(pending));
      if (decision !== "retry") rmSync(pending);
    },
    async purge(userId) {
      if (existsSync(pending) && read(pending).userId === userId) rmSync(pending);
    },
  };
  const learning = createLearningSdk({
    apiKey: "synthetic",
    projectId: "1",
    organizationId: "org",
    apiUrl,
    wsUrl: apiUrl.replace("http:", "ws:"),
  });
  const capture = createAgUiCapture({
    learning,
    outbox,
    sourceId: "booking",
    onReceipt(receipt) {
      writeFileSync(join(dir, "ack.json"), JSON.stringify(receipt));
    },
  });
  if (mode === "produce") {
    const threadId = "booking";
    const runId = "seat-change";
    const input = {
      runId,
      threadId,
      messages: [
        { id: "history", role: "user", content: "PRIVATE_HISTORY" },
        { id: "turn", role: "user", content: "Move me to siège 14C." },
      ],
    };
    async function* source() {
      yield { type: "RUN_STARTED", runId, threadId };
      yield { type: "RUN_FINISHED", runId, threadId };
    }
    for await (const _ of capture.observe({
      input,
      events: source(),
      threadId,
      userId: "traveler",
      inputMessageIds: ["turn"],
    }))
      void _;
  }
  await capture.flush();
}

if (process.argv[2] === "--child") {
  await runConsumer(...process.argv.slice(3));
} else {
  test("a fresh Node process recovers the committed batch after the producer is killed before its receipt", {
    timeout: 20_000,
  }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ag-ui-restart-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const journal = join(dir, "committed.json");
    const attempts = [];
    let committed;
    const firstCommit = new Promise((resolve) => {
      committed = resolve;
    });
    const server = createServer(async (request, response) => {
      const body = [];
      for await (const chunk of request) body.push(chunk);
      const bytes = Buffer.concat(body).toString();
      const key = request.headers["idempotency-key"];
      attempts.push({ key, bytes });
      const { content, trajectoryId } = JSON.parse(bytes);
      const rows = existsSync(journal) ? read(journal) : {};
      if (!Object.hasOwn(rows, key)) {
        rows[key] = {
          bytes,
          receipt: {
            sourceId: "booking",
            batchId: key,
            trajectoryId,
            revisionId: "seal-1",
            eventCount: JSON.parse(content).length,
            sha256: createHash("sha256").update(content).digest("hex"),
          },
        };
        writeFileSync(journal, JSON.stringify(rows));
      }
      if (attempts.length === 1) {
        // The first process has received no response, although the revision is durable.
        committed();
        return;
      }
      const row = rows[key];
      response.writeHead(row.bytes === bytes ? 201 : 409, { "content-type": "application/json" });
      response.end(JSON.stringify(row.receipt));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    });
    const url = `http://127.0.0.1:${server.address().port}`;
    function start(mode) {
      const child = spawn(process.execPath, [script, "--child", mode, dir, url], {
        stdio: ["ignore", "ignore", "inherit"],
      });
      t.after(() => child.kill("SIGKILL"));
      return { child, exit: once(child, "exit") };
    }
    const first = start("produce");
    await Promise.race([
      firstCommit,
      first.exit.then(() => {
        throw Error("Producer exited before committing.");
      }),
    ]);
    first.child.kill("SIGKILL");
    const [, signal] = await first.exit;
    assert.equal(signal, "SIGKILL");
    const pending = read(join(dir, "outbox.json"));
    assert.equal(pending.batchId, attempts[0].key);
    assert.equal(pending.content, JSON.parse(attempts[0].bytes).content);
    assert.match(pending.content, /siège 14C/u);
    assert.doesNotMatch(JSON.stringify(pending), /PRIVATE_HISTORY/u);
    assert.equal(existsSync(join(dir, "ack.json")), false);

    const [code] = await start("recover").exit;
    assert.equal(code, 0);
    assert.equal(
      attempts.length,
      2,
      "The restarted SDK must drain the previous producer's pending batch.",
    );
    assert.deepEqual(attempts[1], attempts[0]);
    const rows = read(journal);
    assert.deepEqual(Object.keys(rows), [pending.batchId]);
    assert.deepEqual(read(join(dir, "ack.json")), rows[pending.batchId].receipt);
    assert.equal(existsSync(join(dir, "outbox.json")), false);
  });
}
