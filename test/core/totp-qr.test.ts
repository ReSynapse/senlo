import assert from "node:assert/strict";
import { test } from "node:test";
import { totpQrMatrix } from "../../src/core/auth/totp-qr.ts";

test("authenticator QR is a local deterministic matrix with the standard finder pattern", () => {
  const uri = "otpauth://totp/senlo:test?secret=JBSWY3DPEHPK3PXP&issuer=senlo";
  const matrix = totpQrMatrix(uri),
    again = totpQrMatrix(uri);
  assert.ok(matrix.length >= 21 && matrix.length <= 177);
  assert.ok(
    matrix.every(
      (row) => row.length === matrix.length && row.every((cell) => typeof cell === "boolean"),
    ),
  );
  assert.deepEqual(matrix, again);
  const finder = ["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"];
  assert.deepEqual(
    matrix.slice(0, 7).map((row) => row.slice(0, 7).map(Number).join("")),
    finder,
  );
});

test("authenticator QR rejects remote-image inputs and oversized payloads", () => {
  assert.throws(
    () => totpQrMatrix("https://example.test/qr?secret=private"),
    /Invalid authenticator/,
  );
  assert.throws(
    () => totpQrMatrix("otpauth://hotp/senlo:test?secret=private"),
    /Invalid authenticator/,
  );
  assert.throws(() => totpQrMatrix("otpauth://totp/" + "a".repeat(2048)), /Invalid authenticator/);
});
