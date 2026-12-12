import { expect, type Page } from "@playwright/test";
import { createForwardingPreview } from "../../src/core/contracts/forwarding-dev.ts";
import {
  findPushSubscription,
  getPushStatus,
  listDevPushes,
} from "../../src/core/contracts/push.ts";
import { defineFlow } from "../lib/flow.ts";

const HINT = "Shows new mail and calendar reminders on this device.";
const BLOCKED_HINT =
  "Blocked for ReSynapse Mail in this browser. Allow notifications in its site settings.";
const INSTALL_HINT =
  "On iPhone and iPad, add ReSynapse Mail to your Home Screen first: Share, then Add to Home Screen.";

/**
 * The push service is the one part a local run cannot reach: Playwright's
 * Chromium has no push service, and permission prompts cannot be answered. So
 * the browser's subscription is a stand-in with real P-256 keys and a
 * push-service-shaped address, kept across reloads like a real one, and the
 * permission reads as granted. The
 * service worker registration, the Settings control, the server routes, the
 * arrival hook, encryption and signing all run for real; development records
 * the finished notification instead of sending it. A string, because the
 * runner's transpiler adds helpers a serialised function would lack.
 */
const STAND_IN_PUSH_SERVICE = `(() => {
  const KEY = "tophat:push-subscription";
  const encode = (bytes) =>
    btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const decode = (value) =>
    Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (char) => char.charCodeAt(0));
  const subscription = (stored) => ({
    endpoint: stored.endpoint,
    options: { userVisibleOnly: true, applicationServerKey: decode(stored.serverKey).buffer },
    getKey: (name) => decode(name === "p256dh" ? stored.p256dh : stored.auth).buffer,
    async unsubscribe() {
      localStorage.removeItem(KEY);
      return true;
    },
  });
  PushManager.prototype.getSubscription = async () => {
    const raw = localStorage.getItem(KEY);
    return raw ? subscription(JSON.parse(raw)) : null;
  };
  PushManager.prototype.subscribe = async (options) => {
    const keys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const stored = {
      endpoint: "https://fcm.googleapis.com/fcm/send/tophat-" + crypto.randomUUID(),
      serverKey: encode(new Uint8Array(options.applicationServerKey)),
      p256dh: encode(new Uint8Array(await crypto.subtle.exportKey("raw", keys.publicKey))),
      auth: encode(crypto.getRandomValues(new Uint8Array(16))),
    };
    localStorage.setItem(KEY, JSON.stringify(stored));
    return subscription(stored);
  };
  Object.defineProperty(Notification, "permission", { get: () => "granted" });
  Notification.requestPermission = async () => "granted";
})();`;

/** Opens the Settings menu without following an entry; on phones the rail opens first. */
async function openSettings(page: Page) {
  const toggle = page.getByRole("button", { name: "Toggle navigation", exact: true });
  if ((await toggle.isVisible()) && (await toggle.getAttribute("aria-expanded")) !== "true")
    await toggle.click();
  const menu = page.getByRole("navigation", { name: "Settings", exact: true });
  if (!(await menu.isVisible()))
    await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(menu).toBeVisible();
}

const worker = (page: Page) =>
  page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration("/");
    const script = registration?.active ?? registration?.waiting ?? registration?.installing;
    return script ? new URL(script.scriptURL).pathname : null;
  });
const endpoint = (page: Page) =>
  page.evaluate(() => {
    const raw = localStorage.getItem("tophat:push-subscription");
    return raw ? (JSON.parse(raw) as { endpoint: string }).endpoint : null;
  });
async function stored(page: Page, address: string) {
  const response = await page.request.post(findPushSubscription.path, {
    data: { endpoint: address },
  });
  expect(response.status()).toBe(200);
  return findPushSubscription.response.parse(await response.json()).subscription;
}
async function recorded(page: Page) {
  const response = await page.request.get(listDevPushes.path);
  expect(response.status()).toBe(200);
  return listDevPushes.response.parse(await response.json()).notifications;
}

export default defineFlow({
  name: "web-push",
  description:
    "Settings turns new-mail notifications on and off for this browser: the service worker registers, an Inbox arrival is announced with sender and subject only, spam is not, and an iPhone browser tab is told to add ReSynapse Mail to the Home Screen.",
  async run({ page, step, uniqueEmail, note }) {
    const switchControl = page.getByRole("switch", { name: "Notifications", exact: true });

    await step("sign up into an empty inbox", async () => {
      await page.goto("/sign-up");
      await page.getByLabel("Name", { exact: true }).fill("Notification preview");
      await page.getByLabel("Email", { exact: true }).fill(uniqueEmail("web-push"));
      await page.getByLabel("Password", { exact: true }).fill("web-push-1234");
      await page.getByRole("checkbox", { name: /I agree to the Terms/ }).check();
      await page.getByRole("button", { name: "Create account", exact: true }).click();
      await expect(
        page.getByRole("heading", { name: "Your inbox is empty", exact: true }),
      ).toBeVisible({ timeout: 60_000 });
      const status = getPushStatus.response.parse(
        await (await page.request.get(getPushStatus.path)).json(),
      );
      expect(status.available).toBe(true);
      // Nothing is registered until a person turns notifications on.
      expect(await worker(page)).toBeNull();
    });

    if (await page.evaluate(() => /iPhone|iPad|iPod/.test(navigator.userAgent))) {
      await step("an iPhone browser tab explains Add to Home Screen", async () => {
        await openSettings(page);
        await expect(switchControl).toBeDisabled();
        await expect(switchControl).not.toBeChecked();
        await expect(page.getByText(INSTALL_HINT, { exact: true })).toBeVisible();
        expect(await worker(page)).toBeNull();
        note("iPhone emulation: the switch stays off and no service worker is registered.");
      });
      return;
    }

    await step("a browser that blocks notifications says how to allow them", async () => {
      // Headless Chromium reports notifications as blocked: the real denied state.
      await openSettings(page);
      await expect(switchControl).toBeDisabled();
      await expect(switchControl).not.toBeChecked();
      await expect(page.getByText(BLOCKED_HINT, { exact: true })).toBeVisible();
      expect(await worker(page)).toBeNull();
    });

    await step(
      "Settings offers Notifications, off, and says what a notification shows",
      async () => {
        // From here the browser allows notifications and has the stand-in push service.
        await page.addInitScript(STAND_IN_PUSH_SERVICE);
        await page.goto("/app");
        await openSettings(page);
        await expect(switchControl).toBeEnabled();
        await expect(switchControl).not.toBeChecked();
        await expect(page.getByText(HINT, { exact: true })).toBeVisible();
      },
    );

    let address = "";
    await step("turning it on registers the service worker and this browser", async () => {
      await switchControl.check();
      await expect(switchControl).toBeChecked();
      // Registration finishes after the switch flips; a loaded host can take a moment.
      await expect.poll(() => worker(page)).toBe("/sw.js");
      const script = await page.request.get("/sw.js");
      expect(script.headers()["content-type"]).toMatch(/javascript/);
      note(`/sw.js cache-control: ${script.headers()["cache-control"] ?? "(none)"}`);
      await expect.poll(() => endpoint(page)).toMatch(/^https:\/\/fcm\.googleapis\.com\//);
      address = (await endpoint(page)) ?? "";
      expect(await stored(page, address)).not.toBeNull();
    });

    await step(
      "new Inbox mail is announced with its sender and subject, not its text",
      async () => {
        const mailboxId = (await (await page.request.get("/api/mailboxes")).json()).mailboxes[0].id;
        const arrival = await page.request.post(createForwardingPreview.path, {
          data: { mailboxId, mode: "held", spam: "verified" },
        });
        expect(arrival.status()).toBe(200);
        const { mailId } = (await arrival.json()) as { mailId: string };
        await expect(
          page.getByText("Verified sender rehearsal", { exact: true }).first(),
        ).toBeVisible({ timeout: 30_000 });
        await expect.poll(async () => (await recorded(page)).length, { timeout: 30_000 }).toBe(1);
        const [notification] = await recorded(page);
        expect(notification!.payload.body).toBe("Verified sender rehearsal");
        expect(notification!.payload.tag).toBe(mailId);
        expect(notification!.payload.url).toMatch(
          new RegExp(`^/app\\?workspace=.+&mail=${mailId}$`),
        );
        expect(Object.keys(notification!.payload).sort()).toEqual([
          "body",
          "tag",
          "title",
          "url",
          "v",
        ]);
        expect((await stored(page, address))?.lastSuccessAt).not.toBeNull();
        note(
          `Recorded notification: title "${notification!.payload.title}", body "${notification!.payload.body}", TTL ${notification!.ttl} s, urgency ${notification!.urgency}.`,
        );
      },
    );

    await step("the link in the notification opens the message", async () => {
      const [notification] = await recorded(page);
      // What the service worker posts to an open window when the notification is clicked.
      await page.evaluate((url) => {
        navigator.serviceWorker.dispatchEvent(
          new MessageEvent("message", { data: { type: "senlo:open", url } }),
        );
      }, notification!.payload.url);
      await expect(page).toHaveURL(/[?&]mail=/);
      await expect(
        page.getByRole("heading", { name: "Verified sender rehearsal" }).first(),
      ).toBeVisible();
    });

    await step("mail filed as spam announces nothing", async () => {
      const mailboxId = (await (await page.request.get("/api/mailboxes")).json()).mailboxes[0].id;
      const arrival = await page.request.post(createForwardingPreview.path, {
        data: { mailboxId, mode: "held", spam: "model" },
      });
      expect(arrival.status()).toBe(200);
      const { mailId } = (await arrival.json()) as { mailId: string };
      await expect
        .poll(
          async () =>
            (
              (await (await page.request.get(`/api/mail/${mailId}`)).json()) as {
                message?: { folder?: string };
              }
            ).message?.folder,
          { timeout: 30_000 },
        )
        .toBe("spam");
      expect((await recorded(page)).length).toBe(1);
    });

    await step("after a reload Settings still reads on", async () => {
      await page.goto("/app");
      await openSettings(page);
      await expect(switchControl).toBeChecked();
    });

    await step("turning it off removes the subscription and the service worker", async () => {
      await switchControl.uncheck();
      await expect(switchControl).not.toBeChecked();
      // The switch flips at once; the server delete and the unsubscribe finish after it.
      await expect.poll(() => stored(page, address)).toBeNull();
      await expect.poll(() => endpoint(page)).toBeNull();
      await expect.poll(() => worker(page)).toBeNull();
    });
  },
});
