import assert from "node:assert/strict";
import { test } from "node:test";
import { allowedClientIds, checkIntrospection, looksLikeNonAccessToken } from "./oidcGuard";

const own = allowedClientIds("own");
const ok = (data: unknown, allowed = own) => checkIntrospection(data, allowed)[0];

test("guard: own client ok, foreign or missing client_id denied", () => {
  assert.equal(ok({ active: true, client_id: "own" }), true);
  assert.equal(ok({ active: true, client_id: "own", token_use: "access_token" }), true);
  assert.equal(ok({ active: true, client_id: "other" }), false);
  assert.equal(ok({ active: true }), false);
  assert.equal(ok({ active: true, client_id: ["own"] }), false);
});

test("guard: only active access tokens", () => {
  assert.equal(ok({ active: false, client_id: "own" }), false);
  assert.equal(ok({ active: "true", client_id: "own" }), false);
  assert.equal(ok({ active: true, client_id: "own", token_use: "refresh_token" }), false);
  for (const data of [null, "x", [], undefined]) assert.equal(ok(data), false);
});

test("guard: refresh token and authorization code prefixes", () => {
  assert.equal(looksLikeNonAccessToken("authelia_rt_abc"), true);
  assert.equal(looksLikeNonAccessToken("authelia_ac_abc"), true);
  assert.equal(looksLikeNonAccessToken("authelia_at_abc"), false);
});

test("guard: configured list replaces the default, empty list denies", () => {
  const list = allowedClientIds("own", " a, ,b ");
  assert.deepEqual([...list], ["a", "b"]);
  assert.equal(ok({ active: true, client_id: "own" }, list), false);
  assert.equal(ok({ active: true, client_id: "b" }, list), true);
  assert.deepEqual([...allowedClientIds("own", " , ")], ["own"]);
  assert.equal(ok({ active: true, client_id: "own" }, allowedClientIds("")), false);
});
