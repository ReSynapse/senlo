const base = process.argv[2];
const expected = process.argv[3];
if (!base || !["development", "production"].includes(expected)) {
  console.error("Usage: npm run smoke -- http://localhost:5173 development");
  process.exit(1);
}
const response = await fetch(new URL("/healthz", base), {
  signal: AbortSignal.timeout(10000),
  redirect: "error",
});
const body = await response.json();
if (!response.ok || body.status !== "ok" || body.environment !== expected) {
  throw new Error(`Health check failed: HTTP ${response.status}, unexpected health/environment`);
}
console.log(
  `Health check passed (${expected}). This does not verify product behavior or payments.`,
);
