import { createCaptureTokenSigner } from "@learning-sdk/core/internal";
import { createLearningSdk } from "@learning-sdk/server";
import { expect, test } from "@playwright/test";
import { build } from "esbuild";

const signer = createCaptureTokenSigner("test-project");
type Frame = [string, string, string, string, { events: EventRecord[] }];
type EventRecord = { name: string; value: { seq: number } };

for (const framework of ["react", "vue", "angular"]) {
  test(`${framework} records automatic and custom events, then resumes the stored trajectory`, async ({
    page,
    context,
  }) => {
    const result = await build({
      entryPoints: [`tests/frameworks/${framework}.ts`],
      bundle: true,
      platform: "browser",
      format: "esm",
      write: false,
      tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
    });
    const script = result.outputFiles[0]?.text ?? "";
    const endpoint = "https://app.example";
    const records = new Map<string, EventRecord[]>();
    let tokenRequests = 0;
    let nextId = 0;
    let resumeBody = "";
    let authenticatedUser = "alice";
    await context.route(`${endpoint}/**`, async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/api/learning-token") {
        tokenRequests++;
        resumeBody = route.request().postData() ?? "";
        const previous = await signer.verify(resumeBody, authenticatedUser);
        const id = previous?.trajectoryId ?? String(++nextId);
        return route.fulfill({
          body: await signer.sign({
            trajectoryId: id,
            user: await signer.userDigest(authenticatedUser),
            joinToken: "token",
            socketUrl: "wss://gateway.example/client",
            issuedAt: Date.now(),
            expiresAt: Date.now() + 30_000,
          }),
        });
      }
      if (path === "/app.js")
        return route.fulfill({ contentType: "text/javascript", body: script });
      return route.fulfill({
        contentType: "text/html",
        body: '<contacts-app></contacts-app><script type="module" src="/app.js"></script>',
      });
    });
    await context.routeWebSocket("wss://gateway.example/**", (socket) => {
      socket.onMessage((message) => {
        const [join, ref, topic, name, payload] = JSON.parse(String(message)) as Frame;
        const events = records.get(topic) ?? [];
        if (name === "phx_join") records.set(topic, events);
        if (name === "events") events.push(...payload.events);
        socket.send(
          JSON.stringify([
            join,
            ref,
            topic,
            "phx_reply",
            {
              status: "ok",
              response:
                name === "events"
                  ? {
                      accepted: payload.events.length,
                      rejected: 0,
                      highestSeq: payload.events.at(-1)?.value.seq,
                    }
                  : name === "finish"
                    ? { status: "sealed" }
                    : {},
            },
          ]),
        );
      });
    });

    const learning = createLearningSdk({
      apiKey: "test-project",
      projectId: "project",
      organizationId: "organization",
      fetch: async (input) => {
        const path = String(input).match(/\/trajectories\/(\d+)\/events/u);
        return Response.json({
          records: (records.get(`trajectory:${path?.[1]}`) ?? []).map((event, index) => ({
            trajectoryId: path?.[1],
            eventId: String(index),
            position: String(index),
            persistedAt: "2026-12-08T00:00:00Z",
            event,
          })),
          nextCursor: null,
          throughCursor: null,
          hasMore: false,
        });
      },
    });
    const readback = async (id = 1) =>
      (await learning.trajectories.listEvents(String(id))).items.map(({ event }) => event.name);
    await page.goto(`${endpoint}/contacts`);
    await page.getByRole("button", { name: "New contact" }).click();
    expect(tokenRequests).toBe(0);
    await page.goto(`${endpoint}/contacts`);

    await page.getByRole("button", { name: "Sign in" }).click();
    await expect.poll(() => readback()).toEqual(["page"]);
    await page.evaluate(() => {
      const privateButton = document.createElement("button");
      privateButton.textContent = "Private control";
      privateButton.setAttribute("data-copilotkit-ignore", "");
      document.body.appendChild(privateButton);
    });
    await page.getByRole("button", { name: "Private control" }).click();
    await page.getByRole("button", { name: "Refresh user" }).click();
    const newContact = page.getByRole("button", { name: "New contact" });
    await newContact.evaluate((el) => el.setAttribute("data-large", "x".repeat(20_000)));
    await newContact.press("Enter");
    await expect
      .poll(() => readback())
      .toEqual(["page", "click", "click", "navigation", "contact.created"]);
    expect(records.get("trajectory:1")?.at(-3)?.value).toMatchObject({
      target: { label: "New contact", input: "keyboard" },
    });
    expect(records.get("trajectory:1")?.at(-2)?.value).toEqual({
      from: "/contacts",
      to: "/contacts/new",
      seq: expect.any(Number),
    });
    expect(tokenRequests).toBe(1);

    await page.reload();
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect.poll(async () => (await readback()).slice(-1)).toEqual(["page"]);
    expect(resumeBody).toMatch(/^v1\./);
    expect(nextId).toBe(1);

    const opened = page.waitForEvent("popup");
    await page.evaluate(() => window.open("/contacts"));
    const popup = await opened;
    await popup.getByRole("button", { name: "Sign in" }).click();
    await expect.poll(() => readback(2)).toEqual(["page"]);
    expect(resumeBody).toBe("");
    await popup.close();

    await page.getByRole("button", { name: "Sign out" }).click();
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect.poll(() => readback(3)).toEqual(["page"]);
    expect(resumeBody).toBe("");

    if (framework === "react") {
      authenticatedUser = "bob";
      await page.getByRole("button", { name: "Switch account" }).click();
      await expect.poll(() => readback(4)).toEqual(["page"]);
      expect(await readback(3)).toEqual(["page", "click"]);
      expect(records.get("trajectory:4")?.[0]?.value).toMatchObject({ pathname: "/bob" });
      expect(tokenRequests).toBe(5);
    }
  });
}
