/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_OWNER_SETUP?: string;
  /** product.json displayName, set in vite.config.ts. */
  readonly VITE_PRODUCT_NAME: string;
  /** product.json `mobile.scheme`, set in vite.config.ts. */
  readonly VITE_MOBILE_APP_SCHEME: string;
  /** Build identifier (e.g. git SHA) attached to client error reports. */
  readonly VITE_RELEASE?: string;
  /** product.json `environments.<mode>.legal`, set in vite.config.ts; may be empty. */
  readonly VITE_LEGAL_OPERATOR: string;
  readonly VITE_LEGAL_CONTACT_EMAIL: string;
  readonly VITE_LEGAL_EFFECTIVE_DATE: string;
  /** product.json `environments.<mode>.url` (canonical and share URLs); empty in development. */
  readonly VITE_SITE_URL: string;
  /** "1" in a local development server started to preview hidden surfaces (ADR 0164). */
  readonly VITE_REVEAL_HIDDEN_SURFACES?: string;
}
