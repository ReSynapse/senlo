import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_TOOL_POLICY,
  agentInstructions,
  agentToolDescriptions,
  agentToolError,
  type AgentToolName,
} from "../../src/core/agent-tools.ts";
import { agentDraftCreateInput, agentForwardInput } from "../../src/core/contracts/agents.ts";

const names = Object.keys(AGENT_TOOL_POLICY) as AgentToolName[];

test("each surface names sibling tools as it registers them", () => {
  for (const surface of ["mcp", "webmcp"] as const) {
    const text = [...Object.values(agentToolDescriptions(surface)), agentInstructions(surface)];
    for (const entry of text)
      for (const name of names)
        for (const match of entry.matchAll(new RegExp(`(\\w*)${name}\\b`, "g")))
          assert.equal(match[1], surface === "webmcp" ? "senlo_" : "", `${surface}: ${entry}`);
  }
});

test("agents learn the composed format and when to use it (ADR 0263)", () => {
  for (const surface of ["mcp", "webmcp"] as const) {
    const instructions = agentInstructions(surface);
    assert.match(instructions, /\[label\]\(https:\/\/…\) links, \*\*bold\*\*, _italic_/);
    assert.match(instructions, /most short replies need none/);
    assert.match(instructions, /never invent one/);
    assert.match(instructions, /keep its existing markup/);
  }
  assert.match(agentDraftCreateInput.shape.text.description ?? "", /light Markdown/);
  assert.match(agentForwardInput.shape.text.description ?? "", /light Markdown/);
});

test("agent errors say whether to retry and which call recovers", () => {
  assert.deepEqual(agentToolError("webmcp", "edit_event", 409, "This event changed."), {
    code: "conflict",
    message: "This event changed.",
    retryable: false,
    next: "Call senlo_read_event for the current revision and review the newer fields before retrying.",
  });
  assert.equal(agentToolError("mcp", "read_email", 503, "Busy.").retryable, true);
  assert.match(
    agentToolError("mcp", "create_draft", "unknown_outcome", "Unconfirmed.").next!,
    /same requestId/,
  );
});
