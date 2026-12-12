import qrcode from "qrcode-generator";

/** Local matrix only: no external image service or secret-bearing data URL. */
export function totpQrMatrix(uri: string): boolean[][] {
  const parsed = new URL(uri);
  if (parsed.protocol !== "otpauth:" || parsed.hostname !== "totp" || uri.length > 2048)
    throw new Error("Invalid authenticator setup URI.");
  const value = parsed.href;
  if (!/^[\x21-\x7e]+$/.test(value)) throw new Error("Unsupported authenticator setup URI.");
  const qr = qrcode(0, "M");
  qr.addData(value, "Byte");
  qr.make();
  return Array.from({ length: qr.getModuleCount() }, (_, row) =>
    Array.from({ length: qr.getModuleCount() }, (_, column) => qr.isDark(row, column)),
  );
}
