import { z } from "zod";
import { defineEndpoint } from "../api/endpoint.ts";

export const downloadForwardDelivery = defineEndpoint({
  method: "GET",
  path: "/api/mail-forwarding/deliveries/:id/content",
  params: z.object({ id: z.string().min(1).max(64) }),
  response: z.instanceof(Uint8Array),
  responseEncoding: "bytes",
});
