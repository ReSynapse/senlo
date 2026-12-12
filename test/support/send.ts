/** A new human Send gesture observes the current server draft revision. */
export async function sendInput(t: { env: { DB: D1Database } }, id: string) {
  const row = await t.env.DB.prepare("SELECT send_revision AS revision FROM mail WHERE id = ?")
    .bind(id)
    .first<{ revision: number }>();
  return { intentId: crypto.randomUUID(), revision: row?.revision ?? 0 };
}
