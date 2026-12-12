import { z } from "zod";
import { HTTPException } from "hono/http-exception";
import { domainName } from "../core/contracts/domains.ts";
import type { AppBindings } from "./env.ts";
import { assertLiveService } from "./recovery-mode.ts";
import { readBounded } from "./read-bounded.ts";

export interface MailSetupEvidence {
  ownership: boolean;
  sender: boolean;
  mx: boolean;
  addresses: string[];
}
export interface MailSetupInspector {
  domains: readonly string[];
  zoneId: string;
  ownership(name: string, token: string): Promise<boolean>;
  inspect(name: string, token: string): Promise<MailSetupEvidence>;
}
export type MailSetupFactory = (env: AppBindings) => MailSetupInspector | null;

const unavailable = () =>
  new HTTPException(503, {
    message: "External mail setup could not be checked. Try again later.",
  });
const ruleSchema = z.object({
  id: z.string().optional(),
  tag: z.string().optional(),
  enabled: z.boolean(),
  matchers: z
    .array(
      z.object({ type: z.string(), field: z.string().optional(), value: z.string().optional() }),
    )
    .max(10),
  actions: z.array(z.object({ type: z.string(), value: z.array(z.string()).optional() })).max(10),
});
const cfMx = ["route1.mx.cloudflare.net", "route2.mx.cloudflare.net", "route3.mx.cloudflare.net"];

/** This adapter only reads the configured existing parent zone. Its credential
 * may have account-wide sending-metadata read rights under the provider policy. No writes,
 * Registrar, purchases, zone creation or deprecated routing-DNS API are used. */
export const createMailSetupInspector: MailSetupFactory = (env) => {
  assertLiveService(env);
  const domains = z.array(domainName).length(1).safeParse(env.MAIL_SETUP_DOMAINS);
  if (
    !domains.success ||
    !/^[0-9a-f]{32}$/.test(env.MAIL_SETUP_ZONE_ID ?? "") ||
    !env.MAIL_SETUP_READ_TOKEN
  )
    return null;
  const zone = env.MAIL_SETUP_ZONE_ID!;
  const scope = (name: string) => {
    assertLiveService(env);
    if (!domains.data.includes(name))
      throw new HTTPException(404, { message: "External setup is not available for this domain." });
  };
  const readJson = async (url: string, provider: boolean, deadline: number) => {
    if (Date.now() >= deadline) throw unavailable();
    assertLiveService(env);
    await env.securityDispatch?.();
    assertLiveService(env);
    let response: Response;
    try {
      response = await fetch(url, {
        method: "GET",
        // Workers supports manual/follow only. Refuse 3xx below without
        // following it or forwarding a provider credential to another origin.
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(1, Math.min(10_000, deadline - Date.now()))),
        headers: provider
          ? { Authorization: `Bearer ${env.MAIL_SETUP_READ_TOKEN}`, Accept: "application/json" }
          : { Accept: "application/dns-json" },
      });
      if (!response.ok) throw unavailable();
      const bytes = await readBounded(response.body!, 256 * 1024);
      assertLiveService(env);
      return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch {
      throw unavailable();
    }
  };
  const api = async (path: string, deadline: number) => {
    const raw = await readJson(
      `https://api.cloudflare.com/client/v4/zones/${zone}${path}`,
      true,
      deadline,
    );
    const parsed = z
      .object({
        success: z.literal(true),
        result: z.unknown(),
        result_info: z.unknown().optional(),
      })
      .safeParse(raw);
    if (!parsed.success) throw unavailable();
    return parsed.data;
  };
  const dns = async (name: string, type: "TXT" | "MX", deadline: number) => {
    const raw = await readJson(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`,
      false,
      deadline,
    );
    const result = z
      .object({
        Status: z.number().int(),
        Answer: z
          .array(z.object({ type: z.number(), data: z.string().max(8192) }))
          .max(100)
          .optional(),
      })
      .safeParse(raw);
    if (!result.success || ![0, 3].includes(result.data.Status)) throw unavailable();
    return (result.data.Answer ?? [])
      .filter((record) => record.type === (type === "TXT" ? 16 : 15))
      .map((record) => record.data);
  };
  const ownershipWithin = async (name: string, token: string, deadline: number) => {
    scope(name);
    const records = await dns(`_senlo.${name}`, "TXT", deadline);
    return records.some(
      (record) =>
        record.replace(/"\s*"/g, "").replace(/^"|"$/g, "") === `senlo-verification=${token}`,
    );
  };
  return {
    domains: domains.data,
    zoneId: zone,
    ownership: (name, token) => ownershipWithin(name, token, Date.now() + 30_000),
    async inspect(name, token) {
      scope(name);
      const deadline = Date.now() + 30_000;
      const zoneData = z
        .object({ id: z.string(), name: domainName, status: z.string() })
        .safeParse((await api("", deadline)).result);
      if (
        !zoneData.success ||
        zoneData.data.id !== zone ||
        zoneData.data.status !== "active" ||
        name === zoneData.data.name ||
        !name.endsWith(`.${zoneData.data.name}`)
      )
        throw unavailable();
      const senderResult = await api("/email/sending/subdomains", deadline);
      const senders = z
        .array(z.object({ name: z.string().min(1).max(253), enabled: z.boolean() }))
        .max(30)
        .safeParse(senderResult.result);
      if (!senders.success) throw unavailable();
      // This endpoint is documented to list all subdomains and has no page or
      // cursor request parameters. Refuse contradictory/partial metadata if returned.
      if (senderResult.result_info !== undefined) {
        const info = z
          .object({
            page: z.literal(1),
            per_page: z.number().int().positive(),
            count: z.number().int().min(0),
            total_count: z.number().int().min(0),
            total_pages: z.number().int().min(0).max(1),
          })
          .safeParse(senderResult.result_info);
        if (
          !info.success ||
          info.data.count !== senders.data.length ||
          info.data.total_count !== senders.data.length ||
          info.data.per_page < senders.data.length ||
          (senders.data.length > 0 && info.data.total_pages !== 1)
        )
          throw unavailable();
      }
      const matching = senders.data.filter((sender) => sender.name === name);
      const result = await api("/email/routing/rules?page=1&per_page=50", deadline);
      const rows = z.array(ruleSchema).max(50).safeParse(result.result);
      const info = z
        .object({
          page: z.literal(1),
          per_page: z.literal(50),
          count: z.number().int().min(0),
          total_count: z.number().int().min(0).max(50),
          // The live API can omit this optional field; matching total_count
          // already proves that this bounded first page contains every rule.
          total_pages: z.number().int().min(0).max(1).optional(),
        })
        .safeParse(result.result_info);
      if (
        !rows.success ||
        !info.success ||
        info.data.count !== rows.data.length ||
        info.data.total_count !== rows.data.length ||
        (info.data.total_pages !== undefined && rows.data.length > 0 && info.data.total_pages !== 1)
      )
        throw unavailable();
      const routes = rows.data;
      const identities = routes.map((route) => route.id ?? route.tag);
      if (identities.some((id) => !id) || new Set(identities).size !== identities.length)
        throw unavailable();
      // Unknown matcher/precedence semantics may shadow a literal. This pilot
      // accepts only a complete list of enabled, single-recipient literal rules.
      if (
        routes.some(
          (route) =>
            route.enabled &&
            (route.matchers.length !== 1 ||
              route.matchers[0]!.type !== "literal" ||
              route.matchers[0]!.field !== "to" ||
              !z.email().safeParse(route.matchers[0]!.value).success),
        )
      )
        throw unavailable();
      const candidates = new Map<string, z.infer<typeof ruleSchema>[]>();
      for (const route of routes) {
        if (!route.enabled) continue;
        for (const matcher of route.matchers) {
          const address = matcher.value?.toLowerCase();
          if (
            matcher.type !== "literal" ||
            matcher.field !== "to" ||
            !address?.endsWith(`@${name}`) ||
            !z.email().safeParse(address).success
          )
            continue;
          candidates.set(address, [...(candidates.get(address) ?? []), route]);
        }
      }
      const worker = `${env.PRODUCT_NAME}-${env.APP_ENV}`;
      const addresses = [...candidates]
        .filter(([, matches]) => {
          const route = matches[0]!;
          return (
            matches.length === 1 &&
            route.matchers.length === 1 &&
            route.actions.length === 1 &&
            route.actions[0]!.type === "worker" &&
            route.actions[0]!.value?.length === 1 &&
            route.actions[0]!.value[0] === worker
          );
        })
        .map(([address]) => address)
        .sort();
      if (addresses.length > 20) throw unavailable();
      const mx = (await dns(name, "MX", deadline)).map((data) =>
        /^\d+\s+(\S+)\.?$/.exec(data.trim())?.[1]?.replace(/\.$/, "").toLowerCase(),
      );
      return {
        ownership: await ownershipWithin(name, token, deadline),
        sender: matching.length === 1 && matching[0]!.enabled,
        mx: mx.length === cfMx.length && cfMx.every((host) => mx.includes(host)),
        addresses,
      };
    },
  };
};
