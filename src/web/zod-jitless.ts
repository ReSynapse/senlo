import { z } from "zod";

// Imported first: object schemas read this flag when they are constructed. The
// strict CSP blocks eval, and Zod's eval probe would otherwise report a violation.
z.config({ jitless: true });
