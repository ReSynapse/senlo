import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

/** Actual local send_email SDK capture; no MIME generation or external service. */
export async function createNativeEmailCapture() {
  const directory = await mkdtemp(join(tmpdir(), "senlo-native-email-"));
  let forbiddenOutbound = 0;
  let runtime: Miniflare;
  try {
    runtime = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        resourceTmpPath: directory,
        log: new Log(LogLevel.NONE),
        modules: true,
        compatibilityDate: "2026-09-30",
        email: { send_email: [{ name: "EMAIL", destination_address: "owner@example.test" }] },
        outboundService: () => {
          forbiddenOutbound++;
          throw new Error("External network forbidden in native email fixture.");
        },
        script: "export default { fetch() { return new Response(null, { status: 404 }); } };",
      }),
    );
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  try {
    const { EMAIL } = (await runtime.getBindings()) as { EMAIL: SendEmail };
    const messages: EmailMessageBuilder[] = [];
    const binding = {
      async send(message: EmailMessageBuilder) {
        messages.push(message);
        return EMAIL.send(message);
      },
    } as SendEmail;
    return {
      binding,
      messages,
      async files(count: number) {
        // The SDK schedules attachment writes after its acceptance receipt.
        let paths: string[] = [];
        for (let attempt = 0; attempt < 50; attempt++) {
          paths = (await readdir(directory, { recursive: true })).filter((path) =>
            path.includes("/email-attachment/"),
          );
          if (paths.length === count) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        assert.equal(paths.length, count);
        return Promise.all(paths.sort().map((path) => readFile(join(directory, path))));
      },
      async dispose() {
        try {
          await runtime.dispose();
          assert.equal(forbiddenOutbound, 0);
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    try {
      await runtime.dispose();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
    throw error;
  }
}
