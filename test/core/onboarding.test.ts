import assert from "node:assert/strict";
import { test } from "node:test";
import { isReservedAlias, publicAlias } from "../../src/core/contracts/onboarding.ts";

test("reserved aliases refuse separator, digit and look-alike variants of brand and staff names", () => {
  for (const alias of [
    "admin",
    "admin1",
    "post.master",
    "mailer.daemon",
    "mailer_daemon",
    "mailer-daemon",
    "no-reply",
    "do.not.reply",
    "senlo-support",
    "senlo.security",
    "senlobilling",
    "support-team",
    "account-security",
    "the.senlo.team",
    "supp0rt",
    "s3curity",
    "t3am",
    "help2",
    "root",
    "r00t",
    "verify-account",
    "official.news",
    "resynapse-ops",
  ])
    assert.equal(publicAlias.safeParse(alias).success, false, alias);
  for (const alias of [
    "alice",
    "groot",
    "rootbeer",
    "steam",
    "helper",
    "teammate",
    "mailbox.jo",
    "a.b-c_1",
  ])
    assert.equal(publicAlias.safeParse(alias).success, true, alias);
  assert.equal(isReservedAlias("SeNLo"), true);
});
