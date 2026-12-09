import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";

// Exercise actual Worker auth code with isolated Durable Object storage and a fake clock.
// Tests never call Workers AI or external services.
const source = readFileSync(new URL("../src/auth.ts", import.meta.url), "utf8")
  .replace('import { DurableObject } from "cloudflare:workers";', 'class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
const { AuthState, OAUTH_SCOPE } = await import("data:text/javascript;base64," + Buffer.from(stripTypeScriptTypes(source)).toString("base64"));
class FakeStorage {
  map = new Map();
  tail = Promise.resolve();
  async get(key) { return structuredClone(this.map.get(key)); }
  async put(key, value) { this.map.set(key, structuredClone(value)); }
  async delete(key) { return this.map.delete(key); }
  async transaction(fn) {
    const previous = this.tail; let release;
    this.tail = new Promise(resolve => { release = resolve; });
    await previous;
    const backup = structuredClone(this.map);
    try { return await fn(this); } catch (error) { this.map = backup; throw error; } finally { release(); }
  }
}
// Exercise the actual authorization handlers without loading MCP or inference dependencies.
const worker = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const extract = (start, end) => worker.slice(worker.indexOf(start), worker.indexOf(end));
const handlers = [
  'const OAUTH_SCOPE = "auditor:review"; const mcpResource = origin => origin + "/mcp"; const getAuthState = env => env.state; const errorText = error => error instanceof Error ? error.message : String(error);',
  extract('async function sha256Bytes(', 'async function handleOAuthRegister('),
  extract('async function handleOAuthAuthorize(', 'async function handleOAuthToken('),
  'export { handleOAuthAuthorize };',
].join("\n");
const {handleOAuthAuthorize} = await import("data:text/javascript;base64," + Buffer.from(stripTypeScriptTypes(handlers)).toString("base64"));
const realNow = Date.now;
const day = 86400000;
const start = Date.UTC(2026, 8, 8);
let now = start;
Date.now = () => now;
const storage = new FakeStorage();
const server = new AuthState({storage}, {});
const redirect = "https://client.example/callback";
const resource = "https://worker.example/mcp";
const verifier = "a".repeat(43);
const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
const register = (uri = redirect) => server.registerClient({redirect_uris:[uri],token_endpoint_auth_method:"none"});
const code = (client) => server.createAuthorizationCode({client_id:client.client_id,redirect_uri:redirect,code_challenge:challenge,scope:OAUTH_SCOPE,resource});
const exchange = (client, c, overrides = {}) => server.exchangeAuthorizationCode({code:c,client_id:client.client_id,redirect_uri:redirect,code_verifier:verifier,resource,...overrides});
const refresh = (client, token) => server.refreshAccessToken({client_id:client.client_id,refresh_token:token,resource});
try {
  const idle = await register();
  const active = await register();
  assert.equal((await server.getClient(idle.client_id)).expires_at, start + 90*day);
  assert.equal(await server.getClient("mcp_missing"), null);
  await assert.rejects(register("https://a.example/cb#x"), /invalid_redirect_uris/);
  await assert.rejects(register("https://u:p@a.example/cb"), /invalid_redirect_uris/);
  now += 2*day;
  const origin = "https://worker.example";
  const authEnv = {state:server, OWNER_AUTH_SECRET:"test-only-owner-secret"};
  const baseParams = new URLSearchParams({client_id:active.client_id,redirect_uri:redirect,response_type:"code",code_challenge:challenge,code_challenge_method:"S256",scope:OAUTH_SCOPE,resource,state:"test-state"});
  const authorize = (overrides={}) => handleOAuthAuthorize(new Request(origin+"/oauth/authorize?"+new URLSearchParams({...Object.fromEntries(baseParams),...overrides})),authEnv,origin);
  assert.equal((await authorize()).status,200);
  assert.equal((await authorize({client_id:"mcp_missing"})).status,400);
  assert.equal((await authorize({redirect_uri:"https://other.example/callback"})).status,400);
  assert.equal((await authorize({code_challenge:"invalid"})).status,400);
  const login = (secret) => handleOAuthAuthorize(new Request(origin+"/oauth/authorize",{method:"POST",body:new URLSearchParams({...Object.fromEntries(baseParams),owner_secret:secret})}),authEnv,origin);
  const wrong = await login("wrong-secret");
  assert.equal(wrong.status,200);
  assert.match(await wrong.text(),/認証に失敗/);
  assert.equal((await server.getClient(active.client_id)).expires_at,start+90*day);
  const approved = await login("test-only-owner-secret");
  assert.equal(approved.status,302);
  const callback = new URL(approved.headers.get("location"));
  assert.equal(callback.origin,"https://client.example");
  assert.equal(callback.searchParams.get("state"),"test-state");
  assert.equal(callback.searchParams.get("iss"),origin);
  const c = callback.searchParams.get("code");
  assert.ok(c);
  await assert.rejects(exchange(active,c,{code_verifier:"b".repeat(43)}), /invalid_grant/);
  await assert.rejects(exchange(active,c,{redirect_uri:"https://bad.example/cb"}), /invalid_grant/);
  assert.equal((await server.getClient(active.client_id)).expires_at, start + 90*day);
  const results = await Promise.allSettled([exchange(active,c),exchange(active,c)]);
  assert.equal(results.filter(x=>x.status==="fulfilled").length,1);
  let tokens = results.find(x=>x.status==="fulfilled").value;
  assert.equal((await server.getClient(active.client_id)).expires_at, now+90*day);
  assert.equal(await server.validateAccessToken(tokens.access_token,resource),true);
  // Active clients rotate their refresh token before its unchanged 14-day expiry.
  for(let i=0;i<9;i++){
    now += 10*day;
    const previous = tokens;
    tokens = await refresh(active,tokens.refresh_token);
    assert.equal((await server.getClient(active.client_id)).expires_at,now+90*day);
    assert.equal(await server.validateAccessToken(tokens.access_token,resource),true);
    assert.equal(await server.validateAccessToken(previous.access_token,resource),false);
  }
  assert.ok(await server.getClient(idle.client_id));
  assert.ok(await storage.get("client:"+idle.client_id));
  assert.ok(await server.getClient(active.client_id));
  // Refresh replay protection remains bounded; no owner authentication is bypassed.
  const previous = tokens;
  const first = await refresh(active,previous.refresh_token);
  assert.deepEqual(await refresh(active,previous.refresh_token),first);
  now += 31_000;
  await assert.rejects(refresh(active,previous.refresh_token), /invalid_grant/);
  await assert.rejects(refresh(active,"bogus"), /invalid_grant/);
  // Deleted legacy IDs are recoverable only after owner authentication and only at the exact stable OpenAI callback.
  const legacy = "mcp_" + "x".repeat(32);
  const stable = "https://chatgpt.com/connector_platform_oauth_redirect";
  const recoverParams = {...Object.fromEntries(baseParams),client_id:legacy,redirect_uri:stable};
  const recoveryLogin = (secret,overrides={}) => handleOAuthAuthorize(new Request(origin+"/oauth/authorize",{method:"POST",body:new URLSearchParams({...recoverParams,...overrides,owner_secret:secret})}),authEnv,origin);
  assert.equal(await server.getClient(legacy),null);
  assert.equal((await recoveryLogin("test-only-owner-secret",{state:""})).status,400);
  assert.equal(await server.getClient(legacy),null);
  assert.equal((await recoveryLogin("wrong-secret")).status,200);
  assert.equal(await server.getClient(legacy),null);
  assert.equal((await recoveryLogin("test-only-owner-secret",{redirect_uri:stable+"/"})).status,400);
  assert.equal(await server.getClient(legacy),null);
  const recovered = await recoveryLogin("test-only-owner-secret");
  assert.equal(recovered.status,302);
  assert.deepEqual((await server.getClient(legacy)).redirect_uris,[stable]);
  const recoveredCode = new URL(recovered.headers.get("location")).searchParams.get("code");
  const recoveredTokens = await exchange({client_id:legacy},recoveredCode,{redirect_uri:stable});
  assert.equal(await server.validateAccessToken(recoveredTokens.access_token,resource),true);
  assert.equal((await recoveryLogin("test-only-owner-secret",{client_id:active.client_id,redirect_uri:stable})).status,400);
  assert.deepEqual((await server.getClient(active.client_id)).redirect_uris,[redirect]);
  // New registrations continue working independently.
  const replacement = await register();
  assert.notEqual(replacement.client_id,idle.client_id);
  const replacementTokens = await exchange(replacement,await code(replacement));
  assert.equal(await server.validateAccessToken(replacementTokens.access_token,resource),true);
  now += 91*day;
  assert.ok(await server.getClient(active.client_id));
  assert.ok(await server.getClient(replacement.client_id));
  console.log("OAuth lifecycle: cached-client preservation, authenticated recovery, owner login, exact redirect, PKCE, one-use code, refresh rotation/replay, fresh registration PASS");
} finally { Date.now = realNow; }
