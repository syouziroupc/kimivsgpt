import { DurableObject } from "cloudflare:workers";

export const OAUTH_SCOPE = "auditor:review";
const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const REFRESH_REPLAY_TTL_MS = 30 * 1000;
const AUTH_CODE_TTL_MS = 5 * 60 * 1000;
const CLIENT_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export interface RegisteredClient {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none";
  application_type: "native" | "web";
  created_at: number;
  expires_at: number;
}

interface AuthorizationCodeRecord {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string;
  expires_at: number;
}

interface AccessTokenRecord {
  client_id: string;
  scope: string;
  resource: string;
  expires_at: number;
}

interface RefreshTokenRecord {
  client_id: string;
  scope: string;
  resource: string;
  expires_at: number;
}

export interface TokenPair {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

interface RefreshReplayRecord {
  client_id: string;
  resource: string;
  token_pair: TokenPair;
  expires_at: number;
}

function randomToken(bytes = 32): string {
  const data = new Uint8Array(bytes);
  crypto.getRandomValues(data);
  let binary = "";
  for (const byte of data) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function sha256Base64Url(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return bytesToBase64Url(new Uint8Array(digest));
}

async function tokenKey(prefix: string, token: string): Promise<string> {
  return `${prefix}:${await sha256Base64Url(token)}`;
}

function isAllowedRedirectUri(value: string): boolean {
  try {
    const u = new URL(value);
    if (u.username || u.password || u.hash) return false;
    if (u.protocol === "https:") return true;
    if (u.protocol !== "http:") return false;
    return u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]" || u.hostname === "::1";
  } catch {
    return false;
  }
}

export class AuthState extends DurableObject {
  constructor(ctx: any, env: any) {
    super(ctx, env);
  }

  async registerClient(input: {
    client_name?: string;
    redirect_uris: string[];
    token_endpoint_auth_method?: string;
    application_type?: string;
  }): Promise<RegisteredClient> {
    const redirectUris = Array.from(new Set(input.redirect_uris ?? [])).slice(0, 10);
    if (redirectUris.length === 0 || redirectUris.some((uri) => !isAllowedRedirectUri(uri))) {
      throw new Error("invalid_redirect_uris");
    }
    if (input.token_endpoint_auth_method && input.token_endpoint_auth_method !== "none") {
      throw new Error("unsupported_token_endpoint_auth_method");
    }
    const applicationType = input.application_type === "web" ? "web" : "native";
    const now = Date.now();
    const client: RegisteredClient = {
      client_id: `mcp_${randomToken(24)}`,
      client_name: String(input.client_name ?? "MCP Client").slice(0, 120),
      redirect_uris: redirectUris,
      token_endpoint_auth_method: "none",
      application_type: applicationType,
      created_at: now,
      expires_at: now + CLIENT_TTL_MS,
    };
    await this.ctx.storage.put(`client:${client.client_id}`, client);
    return client;
  }

  // DCR public client identifiers are registration metadata, not bearer credentials.
  // Preserve expired registrations so a cached ChatGPT client can authenticate again.
  // Access and refresh tokens retain their original finite lifetimes.
  async getClient(clientId: string): Promise<RegisteredClient | null> {
    return (await this.ctx.storage.get(`client:${clientId}`) as RegisteredClient | undefined) ?? null;
  }

  private async renewValidatedClient(storage: any, clientId: string, now: number): Promise<void> {
    const key = `client:${clientId}`;
    const client = await storage.get(key) as RegisteredClient | undefined;
    if (!client) throw new Error("invalid_client");
    if (client.expires_at - now < CLIENT_TTL_MS - 24 * 60 * 60 * 1000) {
      await storage.put(key, { ...client, expires_at: now + CLIENT_TTL_MS });
    }
  }

  // Called only after successful owner authentication. Never overwrite a registered callback.
  async recoverOwnerAuthenticatedClient(clientId: string, redirectUri: string): Promise<void> {
    if (!/^mcp_[A-Za-z0-9_-]{32}$/.test(clientId) ||
        redirectUri !== "https://chatgpt.com/connector_platform_oauth_redirect") {
      throw new Error("invalid_client");
    }
    await this.ctx.storage.transaction(async (txn: any) => {
      const key = `client:${clientId}`;
      const current = await txn.get(key) as RegisteredClient | undefined;
      if (current) {
        if (!current.redirect_uris.includes(redirectUri)) throw new Error("invalid_redirect_uri");
        return;
      }
      const now = Date.now();
      const client: RegisteredClient = {
        client_id: clientId, client_name: "ChatGPT recovered owner connection",
        redirect_uris: [redirectUri], token_endpoint_auth_method: "none",
        application_type: "web", created_at: now, expires_at: now + CLIENT_TTL_MS,
      };
      await txn.put(key, client);
    });
  }

  async createAuthorizationCode(input: {
    client_id: string;
    redirect_uri: string;
    code_challenge: string;
    scope: string;
    resource: string;
  }): Promise<string> {
    const code = randomToken(32);
    const record: AuthorizationCodeRecord = {
      ...input,
      expires_at: Date.now() + AUTH_CODE_TTL_MS,
    };
    await this.ctx.storage.put(await tokenKey("code", code), record);
    return code;
  }

  private async buildTokenBundle(clientId: string, scope: string, resource: string): Promise<{
    pair: TokenPair;
    access_key: string;
    access_record: AccessTokenRecord;
    refresh_key: string;
    refresh_record: RefreshTokenRecord;
  }> {
    const accessToken = randomToken(32);
    const refreshToken = randomToken(40);
    const now = Date.now();
    const pair: TokenPair = {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
      refresh_token: refreshToken,
      scope,
    };
    const access_record: AccessTokenRecord = {
      client_id: clientId,
      scope,
      resource,
      expires_at: now + ACCESS_TOKEN_TTL_MS,
    };
    const refresh_record: RefreshTokenRecord = {
      client_id: clientId,
      scope,
      resource,
      expires_at: now + REFRESH_TOKEN_TTL_MS,
    };
    const [access_key, refresh_key] = await Promise.all([
      tokenKey("access", accessToken),
      tokenKey("refresh", refreshToken),
    ]);
    return { pair, access_key, access_record, refresh_key, refresh_record };
  }

  async exchangeAuthorizationCode(input: {
    code: string;
    client_id: string;
    redirect_uri: string;
    code_verifier: string;
    resource: string;
  }): Promise<TokenPair> {
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(input.code_verifier)) throw new Error("invalid_grant");
    const key = await tokenKey("code", input.code);
    const challenge = await sha256Base64Url(input.code_verifier);
    const initial = await this.ctx.storage.get(key) as AuthorizationCodeRecord | undefined;
    if (!initial || initial.expires_at <= Date.now() || initial.client_id !== input.client_id ||
        initial.redirect_uri !== input.redirect_uri || initial.resource !== input.resource ||
        initial.code_challenge !== challenge) throw new Error("invalid_grant");
    const bundle = await this.buildTokenBundle(initial.client_id, initial.scope, initial.resource);
    // Consume a valid authorization code and issue tokens atomically. Invalid proofs
    // cannot consume the code or extend the client registration.
    return this.ctx.storage.transaction(async (txn: any) => {
      const now = Date.now();
      const record = await txn.get(key) as AuthorizationCodeRecord | undefined;
      if (!record || record.expires_at <= now || record.client_id !== input.client_id ||
          record.redirect_uri !== input.redirect_uri || record.resource !== input.resource ||
          record.code_challenge !== challenge || record.scope !== initial.scope) {
        throw new Error("invalid_grant");
      }
      await this.renewValidatedClient(txn, record.client_id, now);
      await txn.delete(key);
      await txn.put(bundle.access_key, bundle.access_record);
      await txn.put(bundle.refresh_key, bundle.refresh_record);
      return bundle.pair;
    });
  }

  async refreshAccessToken(input: {
    refresh_token: string;
    client_id: string;
    resource: string;
  }): Promise<TokenPair> {
    const key = await tokenKey("refresh", input.refresh_token);
    const replayKey = await tokenKey("refresh-replay", input.refresh_token);
    const now = Date.now();

    const cachedReplay = await this.ctx.storage.get(replayKey) as RefreshReplayRecord | undefined;
    if (cachedReplay && cachedReplay.expires_at > now) {
      if (cachedReplay.client_id !== input.client_id || cachedReplay.resource !== input.resource) {
        throw new Error("invalid_grant");
      }
      return cachedReplay.token_pair;
    }
    if (cachedReplay) await this.ctx.storage.delete(replayKey);

    const initial = await this.ctx.storage.get(key) as RefreshTokenRecord | undefined;
    if (!initial || initial.expires_at <= now) throw new Error("invalid_grant");
    if (initial.client_id !== input.client_id || initial.resource !== input.resource) throw new Error("invalid_grant");

    const bundle = await this.buildTokenBundle(initial.client_id, initial.scope, initial.resource);

    return this.ctx.storage.transaction(async (txn: any) => {
      const transactionNow = Date.now();
      const replay = await txn.get(replayKey) as RefreshReplayRecord | undefined;
      if (replay && replay.expires_at > transactionNow) {
        if (replay.client_id !== input.client_id || replay.resource !== input.resource) {
          throw new Error("invalid_grant");
        }
        return replay.token_pair;
      }
      if (replay) await txn.delete(replayKey);

      const record = await txn.get(key) as RefreshTokenRecord | undefined;
      if (!record || record.expires_at <= transactionNow) throw new Error("invalid_grant");
      if (record.client_id !== input.client_id || record.resource !== input.resource) throw new Error("invalid_grant");
      if (record.scope !== initial.scope) throw new Error("invalid_grant");

      const replayRecord: RefreshReplayRecord = {
        client_id: record.client_id,
        resource: record.resource,
        token_pair: bundle.pair,
        expires_at: transactionNow + REFRESH_REPLAY_TTL_MS,
      };

      await this.renewValidatedClient(txn, record.client_id, transactionNow);
      await txn.delete(key);
      await txn.put(bundle.access_key, bundle.access_record);
      await txn.put(bundle.refresh_key, bundle.refresh_record);
      await txn.put(replayKey, replayRecord);
      return bundle.pair;
    });
  }

  async validateAccessToken(token: string, resource: string): Promise<boolean> {
    const key = await tokenKey("access", token);
    const record = await this.ctx.storage.get(key) as AccessTokenRecord | undefined;
    if (!record) return false;
    if (record.expires_at <= Date.now()) {
      await this.ctx.storage.delete(key);
      return false;
    }
    return record.resource === resource && record.scope.split(/\s+/).includes(OAUTH_SCOPE);
  }

  async releaseUsage(level: "standard" | "deep"): Promise<{ used: number; day: string }> {
    const day = new Date().toISOString().slice(0, 10);
    const key = `usage:${day}:${level}`;
    const current = Number((await this.ctx.storage.get(key)) ?? 0);
    const next = Math.max(0, current - 1);
    if (next === 0) await this.ctx.storage.delete(key);
    else await this.ctx.storage.put(key, next);
    return { used: next, day };
  }

  async consumeUsage(level: "standard" | "deep", limit: number): Promise<{ allowed: boolean; used: number; limit: number; day: string }> {
    const day = new Date().toISOString().slice(0, 10);
    const key = `usage:${day}:${level}`;
    const current = Number((await this.ctx.storage.get(key)) ?? 0);
    if (current >= limit) return { allowed: false, used: current, limit, day };
    const next = current + 1;
    await this.ctx.storage.put(key, next);
    return { allowed: true, used: next, limit, day };
  }
}
