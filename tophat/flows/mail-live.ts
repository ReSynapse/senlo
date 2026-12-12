import { expect } from "@playwright/test";
import { createForwardingPreview } from "../../src/core/contracts/forwarding-dev.ts";
import { mailLivePath } from "../../src/core/contracts/mail.ts";
import { defineFlow } from "../lib/flow.ts";

export default defineFlow({
  name: "mail-live",
  description:
    "Mail that arrives while the inbox is open appears on its own, through a content-free live signal, without a focus change or manual refresh; a link that died in sleep reconnects when the page comes back.",
  async run({ page, step, uniqueEmail, note }) {
    const frames: string[] = [];
    // Each live socket runs through a proxy that can go silent without closing,
    // as a link does when the laptop sleeps or the network changes underneath it.
    const links: { silent: boolean }[] = [];
    await page.routeWebSocket(
      (url) => url.pathname === mailLivePath,
      (socket) => {
        const link = { silent: false };
        links.push(link);
        const server = socket.connectToServer();
        socket.onMessage((message) => {
          if (!link.silent) server.send(message);
        });
        server.onMessage((message) => {
          if (link.silent) return;
          if (typeof message === "string" && message !== "pong") frames.push(message);
          socket.send(message);
        });
      },
    );

    await step("the open inbox connects to live mail", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Live mail preview");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("mail-live"));
      await page.getByLabel("Password", { exact: true }).fill("mail-live-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible({ timeout: 60_000 });
      await expect.poll(() => links.length, { timeout: 30_000 }).toBeGreaterThan(0);
    });

    await step("a new arrival appears in the open inbox on its own", async () => {
      const mailboxId = (await (await page.request.get("/api/mailboxes")).json()).mailboxes[0].id;
      const started = Date.now();
      const response = await page.request.post(createForwardingPreview.path, {
        data: { mailboxId, mode: "held", spam: "verified" },
      });
      expect(response.status()).toBe(200);
      await expect(
        page.getByText("Verified sender rehearsal", { exact: true }).first(),
      ).toBeVisible({
        timeout: 30_000,
      });
      note(`The arrival was listed ${Date.now() - started} ms after the synthetic delivery.`);
      expect(frames.length).toBeGreaterThan(0);
      // Signals name no message, sender or subject; the page rereads through the API.
      for (const frame of frames) expect(JSON.parse(frame)).toEqual({ type: "mail.changed" });
      note(`${frames.length} live signal(s), each exactly {"type":"mail.changed"}.`);
    });

    await step(
      "a link that died while the laptop slept reconnects when the page comes back",
      async () => {
        const mailboxId = (await (await page.request.get("/api/mailboxes")).json()).mailboxes[0].id;
        const before = links.length;
        links.at(-1)!.silent = true;
        const response = await page.request.post(createForwardingPreview.path, {
          data: { mailboxId, mode: "held", suggest: "existing" },
        });
        expect(response.status()).toBe(200);
        // The signal is lost on the dead link; nothing lists the arrival yet.
        await page.waitForTimeout(2_000);
        await expect(page.getByText("Synthetic project question", { exact: true })).toHaveCount(0);
        // Waking fires `online` (or focus/visibility): the page probes the socket,
        // hears nothing within 5 s, reconnects and rereads, well before a heartbeat.
        const started = Date.now();
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await expect(
          page.getByText("Synthetic project question", { exact: true }).first(),
        ).toBeVisible({ timeout: 15_000 });
        expect(links.length).toBeGreaterThan(before);
        note(`Listed ${Date.now() - started} ms after the page came back, on a new socket.`);
      },
    );
  },
});
