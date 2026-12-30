/**
 * Komodo API key as a bearer credential.
 *
 * Lets a client that can only send a fixed request header authenticate without the browser
 * login: `Authorization: Bearer <api key>:<api secret>`. The key belongs to a Komodo user, so
 * the request acts as that user, with that user's permissions — never with more.
 *
 * Key and secret travel in ONE value because the MCP bearer middleware hands the verifier the
 * token and nothing else; every other token is passed on to the login provider untouched.
 *
 * @module auth/api-key-bearer
 */

import crypto from "node:crypto";
import { InvalidTokenError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { logger as baseLogger, type AuthInfo } from "mcp-server-framework";
import { AuthenticationError } from "../errors/index.js";
import { komodoAuthInfo, type KomodoSessionContext } from "./komodo-identity.js";

const logger = baseLogger.child({ component: "ApiKeyBearer" });

// Komodo 2 mints `K_<random>_K` / `S_<random>_S`; Komodo 1 minted `K-<random>` / `S-<random>`,
// and those keys keep working after an upgrade. The random part's length is configurable in Core.
const API_KEY_BEARER_PATTERN =
  /^(K(?:_[A-Za-z0-9]{16,128}_K|-[A-Za-z0-9]{16,128})):(S(?:_[A-Za-z0-9]{16,128}_S|-[A-Za-z0-9]{16,128}))$/;

/**
 * How long a verdict is reused. Every request carries the key, so without this each one would
 * cost extra Komodo round-trips. It only delays how fast a permission change shows up in the
 * tool list: a deleted key stops working at once, since Komodo checks it on every API call.
 * Refusals are kept too — Komodo rate-limits failed logins by address, and a client retrying a
 * wrong key would otherwise lock everybody else on this server out of the login page.
 */
const VERDICT_TTL_MS = 60_000;
const VERDICT_CACHE_MAX = 1_000;

/** An API key and its secret. */
export interface ApiKeyPair {
  readonly key: string;
  readonly secret: string;
}

/** Split a `<key>:<secret>` bearer value, or `null` when it is not one. */
export function parseApiKeyBearer(token: string): ApiKeyPair | null {
  const match = API_KEY_BEARER_PATTERN.exec(token);
  return match?.[1] && match[2] ? { key: match[1], secret: match[2] } : null;
}

interface CachedVerdict {
  /** Resolves to `null` when Komodo refuses the key. Shared by requests that arrive together. */
  readonly verdict: Promise<KomodoSessionContext | null>;
  readonly expiresAt: number;
}

/** The one method of an OAuth provider this module extends. */
interface TokenVerifier {
  verifyAccessToken(token: string): Promise<AuthInfo>;
}

/**
 * Extend a login provider so it also accepts a Komodo API key as the bearer token.
 *
 * @param provider - The login provider; handles every token that is not an API key
 * @param verify - Resolves the key's Komodo session. An {@link AuthenticationError} means Komodo
 *   refused the key; anything else (e.g. Komodo unreachable) is no verdict and is not cached
 * @param now - Clock, injectable for tests
 */
export function acceptApiKeyBearer<P extends TokenVerifier>(
  provider: P,
  verify: (pair: ApiKeyPair) => Promise<KomodoSessionContext>,
  now: () => number = Date.now,
): P {
  const verdicts = new Map<string, CachedVerdict>();

  function verdictFor(id: string, pair: ApiKeyPair): Promise<KomodoSessionContext | null> {
    const cached = verdicts.get(id);
    if (cached && cached.expiresAt > now()) return cached.verdict;

    const verdict = verify(pair).catch((error: unknown) => {
      if (error instanceof AuthenticationError) return null;
      verdicts.delete(id);
      throw error;
    });

    verdicts.delete(id); // re-insert at the end: Map order is the eviction order
    if (verdicts.size >= VERDICT_CACHE_MAX) {
      const oldest = verdicts.keys().next();
      if (!oldest.done) verdicts.delete(oldest.value);
    }
    verdicts.set(id, { verdict, expiresAt: now() + VERDICT_TTL_MS });
    return verdict;
  }

  return {
    ...provider,
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      const pair = parseApiKeyBearer(token);
      if (!pair) return provider.verifyAccessToken(token);

      // The digest stands in for the credential wherever only an identifier is needed.
      const id = crypto.createHash("sha256").update(token).digest("base64url");
      let context: KomodoSessionContext | null;
      try {
        context = await verdictFor(id, pair);
      } catch (error) {
        logger.warn("Could not check an API key with Komodo: %s", error instanceof Error ? error.message : "error");
        throw new ServerError("Komodo could not be reached to check the API key");
      }
      if (!context) throw new InvalidTokenError("Komodo refused the API key");
      return komodoAuthInfo(context, id);
    },
  };
}
