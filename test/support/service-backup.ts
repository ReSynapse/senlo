import { seedWholeServiceBackupFixture } from "./service-backup-seed.ts";
export { seedWholeServiceBackupFixture } from "./service-backup-seed.ts";

/** Recovery app exists only to prove that restored rows cannot activate services. */
export async function createWholeServiceBackupFixture(options?: { includeAutomation?: boolean }) {
  const { createTestApp } = await import("./app.ts");
  // Legacy plaintext objects, as staging held them.
  const t = await createTestApp({ SERVICE_MODE: "recovery", MAIL_OBJECT_ENCRYPTION: "lenient" });
  try {
    const fixture = await seedWholeServiceBackupFixture(t.env.DB, t.env.MAIL_FILES!, options);
    return { ...t, ...fixture };
  } catch (error) {
    await t.dispose();
    throw error;
  }
}
