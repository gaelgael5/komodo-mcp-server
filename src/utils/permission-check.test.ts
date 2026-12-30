// Must precede any komodo_client import — see src/index.ts.
import "./polyfills.js";

import { test } from "node:test";
import assert from "node:assert/strict";
import { Types } from "komodo_client";
import { permissionLevelOf } from "../auth/komodo-identity.js";
import { effectivePermissionLevel, type PermissionReader } from "./api-helpers.js";

const ID = "6afd290a5b28153b330674e2";
const { None, Read, Execute } = Types.PermissionLevel;

/** Komodo as a non-admin sees it: the grant on `mailbox` only counts when asked by id. */
function reader(granted: Types.PermissionLevelAndSpecifics | Types.PermissionLevel): PermissionReader {
  return {
    getPermission: (target) => Promise.resolve(target.id === ID ? granted : None),
    findResourceId: (_type, name) => Promise.resolve(name === "mailbox" ? ID : undefined),
  };
}

test("reads both forms Komodo writes a permission in", () => {
  assert.equal(permissionLevelOf("Read"), Read);
  assert.equal(permissionLevelOf({ level: "Execute", specific: ["Logs"] }), Execute);
  assert.equal(permissionLevelOf(undefined), None);
});

test("refuses a value that is no permission instead of guessing a level", () => {
  for (const value of [null, {}, "Owner", { level: 3 }, 1]) assert.throws(() => permissionLevelOf(value));
});

test("a per-resource grant counts by id and by name, in either form", async () => {
  for (const granted of [Read, { level: Read, specific: [Types.SpecificPermission.Logs] }]) {
    assert.equal(await effectivePermissionLevel(reader(granted), { type: "Server", id: ID }), Read);
    assert.equal(await effectivePermissionLevel(reader(granted), { type: "Server", id: "mailbox" }), Read);
  }
});

test("a resource the caller cannot see gives no access", async () => {
  assert.equal(await effectivePermissionLevel(reader(Read), { type: "Server", id: "other" }), None);
});
