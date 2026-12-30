// Must precede any komodo_client import — see src/index.ts.
import "../utils/polyfills.js";

import { test } from "node:test";
import assert from "node:assert/strict";
import { InvalidTokenError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { AuthInfo } from "mcp-server-framework";
import { AuthenticationError } from "../errors/index.js";
import { ToolScopes } from "../config/scopes.js";
import { acceptApiKeyBearer, parseApiKeyBearer, type ApiKeyPair } from "./api-key-bearer.js";
import { komodoIdentity, type KomodoSessionContext } from "./komodo-identity.js";

const KEY = `K_${"a".repeat(40)}_K`;
const SECRET = `S_${"b".repeat(40)}_S`;
const BEARER = `${KEY}:${SECRET}`;

function session(pair: ApiKeyPair): KomodoSessionContext {
  return {
    scopes: [ToolScopes.READ],
    identity: {
      provider: "api-key",
      komodoUserId: "u1",
      username: "svc",
      credential: { type: "api-key", ...pair },
      isAdmin: false,
      canCreateServers: false,
      canCreateBuilds: false,
    },
  };
}

function setup(verify: (pair: ApiKeyPair) => Promise<KomodoSessionContext>) {
  const state = { calls: 0, clock: 0, forwarded: [] as string[] };
  const login = {
    marker: "login",
    verifyAccessToken(token: string): Promise<AuthInfo> {
      state.forwarded.push(token);
      return Promise.reject(new InvalidTokenError("unknown"));
    },
  };
  const provider = acceptApiKeyBearer(
    login,
    (pair) => {
      state.calls++;
      return verify(pair);
    },
    () => state.clock,
  );
  return { provider, state };
}

test("recognises both generations of Komodo keys and nothing else", () => {
  assert.deepEqual(parseApiKeyBearer(BEARER), { key: KEY, secret: SECRET });
  assert.ok(parseApiKeyBearer(`K-${"a".repeat(40)}:S-${"b".repeat(40)}`));
  for (const other of [KEY, SECRET, `${SECRET}:${KEY}`, `${BEARER}x`, `${KEY}:`, "a:b", ""]) {
    assert.equal(parseApiKeyBearer(other), null, other);
  }
});

test("a valid key acts as its Komodo user and never exposes the key as the token", async () => {
  const { provider, state } = setup((pair) => Promise.resolve(session(pair)));
  const info = await provider.verifyAccessToken(BEARER);

  assert.equal(info.clientId, "u1");
  assert.deepEqual(info.scopes, [ToolScopes.READ]);
  assert.ok(info.expiresAt && info.expiresAt > Date.now() / 1000);
  assert.ok(!info.token.includes(KEY) && !info.token.includes(SECRET));
  const identity = komodoIdentity.read({ extra: info.extra });
  assert.deepEqual(identity?.credential, { type: "api-key", key: KEY, secret: SECRET });
  assert.deepEqual(state.forwarded, []);
  assert.equal(provider.marker, "login");
});

test("other tokens go to the login provider untouched", async () => {
  const { provider, state } = setup((pair) => Promise.resolve(session(pair)));
  await assert.rejects(provider.verifyAccessToken("session-token"), InvalidTokenError);
  assert.deepEqual(state.forwarded, ["session-token"]);
  assert.equal(state.calls, 0);
});

test("asks Komodo once per minute, including for requests that arrive together", async () => {
  const { provider, state } = setup((pair) => Promise.resolve(session(pair)));
  await Promise.all([1, 2, 3].map(() => provider.verifyAccessToken(BEARER)));
  assert.equal(state.calls, 1);
  state.clock = 60_000;
  await provider.verifyAccessToken(BEARER);
  assert.equal(state.calls, 2);
});

test("a refused key is a 401 and is not retried against Komodo within the minute", async () => {
  const { provider, state } = setup(() => Promise.reject(AuthenticationError.invalidCredentials()));
  await assert.rejects(provider.verifyAccessToken(BEARER), InvalidTokenError);
  await assert.rejects(provider.verifyAccessToken(BEARER), InvalidTokenError);
  assert.equal(state.calls, 1);
});

test("a wrong secret never benefits from the right one's verdict", async () => {
  const { provider } = setup((pair) =>
    pair.secret === SECRET ? Promise.resolve(session(pair)) : Promise.reject(AuthenticationError.invalidCredentials()),
  );
  await provider.verifyAccessToken(BEARER);
  await assert.rejects(provider.verifyAccessToken(`${KEY}:S_${"c".repeat(40)}_S`), InvalidTokenError);
});

test("an outage is a server error, not a refusal, and is retried at once", async () => {
  let down = true;
  const { provider } = setup((pair) => (down ? Promise.reject(new Error("offline")) : Promise.resolve(session(pair))));
  await assert.rejects(provider.verifyAccessToken(BEARER), ServerError);
  down = false;
  assert.equal((await provider.verifyAccessToken(BEARER)).clientId, "u1");
});
