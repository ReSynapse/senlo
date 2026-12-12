import { eq } from "drizzle-orm";
import { createTestApp } from "./app.ts";
import { createDb } from "../../src/worker/db/client.ts";
import { member, organization, session, user } from "../../src/worker/db/schema/auth.ts";
import { notionConnection } from "../../src/worker/db/schema/notion.ts";
import { createNotionCredentialVault } from "../../src/worker/notion-credentials.ts";
import {
  findNotionConnection,
  type NotionActor,
  type NotionConnectionPorts,
} from "../../src/worker/notion-connection.ts";
import { notionAccess } from "../../src/worker/notion-access.ts";
import type { NotionGrant } from "../../src/worker/notion-oauth-provider.ts";
import { finishFixtureSetup } from "./fixture-setup.ts";
export const notionTestId = (n: number) => `30000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const notionGrant: NotionGrant = {
  accessToken: "PRIVATE-NEW-ACCESS",
  refreshToken: "PRIVATE-NEW-REFRESH",
  workspaceId: notionTestId(4),
  workspaceName: "Synthetic workspace",
  botId: notionTestId(5),
};
export async function notionFixture() {
  const t = await createTestApp();
  return finishFixtureSetup(t, async () => {
    const db = createDb(t.env.DB),
      now = new Date(),
      actor: NotionActor = {
        userId: notionTestId(1),
        organizationId: notionTestId(2),
        sessionId: notionTestId(3),
      };
    await db.insert(user).values({
      id: actor.userId,
      name: "Synthetic member",
      email: "member@example.test",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(organization).values({
      id: actor.organizationId,
      name: "Synthetic organization",
      slug: "refresh-test",
      createdAt: now,
    });
    await db.insert(member).values({
      id: notionTestId(6),
      userId: actor.userId,
      organizationId: actor.organizationId,
      role: "member",
      createdAt: now,
    });
    // The admin who connected Notion. A connection works only while its
    // connector remains a verified owner/admin (PRIV-15).
    const connectorId = notionTestId(880);
    await db.insert(user).values({
      id: connectorId,
      name: "Synthetic connecting admin",
      email: "connector@example.test",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(member).values({
      id: notionTestId(881),
      userId: connectorId,
      organizationId: actor.organizationId,
      role: "admin",
      createdAt: now,
    });
    await db.insert(session).values({
      id: actor.sessionId,
      userId: actor.userId,
      token: "SYNTHETIC-SESSION",
      activeOrganizationId: actor.organizationId,
      expiresAt: new Date(Date.now() + 86_400_000),
      createdAt: now,
      updatedAt: now,
    });
    let refreshCalls = 0;
    let refresh: (token: string) => Promise<NotionGrant> = async () => ({ ...notionGrant });
    const ports: NotionConnectionPorts = {
      vault: createNotionCredentialVault(t.env, Buffer.alloc(32, 14).toString("base64")),
      oauth: {
        authorizeUrl: (state) => `https://api.notion.com/v1/oauth/authorize?state=${state}`,
        exchange: async () => {
          throw new Error("Refresh must not exchange authorization codes.");
        },
        refresh: async (token) => {
          refreshCalls++;
          return refresh(token);
        },
      },
    };
    const context = {
      organizationId: actor.organizationId,
      connectionId: notionTestId(7),
      generation: 1,
    };
    await db.insert(notionConnection).values({
      id: context.connectionId,
      organizationId: actor.organizationId,
      state: "active",
      revision: 2,
      workspaceId: notionGrant.workspaceId,
      workspaceName: notionGrant.workspaceName,
      botId: notionGrant.botId,
      tokenGeneration: 1,
      connectedBy: connectorId,
      accessCiphertext: await ports.vault.seal("PRIVATE-OLD-ACCESS", {
        ...context,
        kind: "access",
      }),
      refreshCiphertext: await ports.vault.seal("PRIVATE-OLD-REFRESH", {
        ...context,
        kind: "refresh",
      }),
      connectedAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    const access = await notionAccess(t.env, actor, ports);
    return {
      ...t,
      db,
      actor,
      ports,
      access,
      calls: () => refreshCalls,
      refresh: (handler: typeof refresh) => {
        refresh = handler;
      },
      connectorId,
      row: () => findNotionConnection(db, actor.organizationId),
      admin: () => db.update(member).set({ role: "owner" }).where(eq(member.userId, actor.userId)),
    };
  });
}
