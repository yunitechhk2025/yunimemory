import { pool } from "../../db.ts";

const SCOPES = [
  "https://www.googleapis.com/auth/drive.readonly",
  // Only covers files this app creates: the temporary converted copies it deletes again.
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/spreadsheets.readonly",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/gmail.readonly",
  // Google bundles "send" into the drafts scope. Agent tools still never send.
  // sendLinkedPhoneLogoutMail is the only send, and the recipient is fixed.
  "https://www.googleapis.com/auth/gmail.compose",
];
export const DRIVE = "https://www.googleapis.com/drive/v3";
const TIMEOUT_MS = 30_000;

interface Account {
  generation: string;
  client_id: string;
  client_secret: string;
  refresh_token: string | null;
  email: string | null;
  connected_at: Date | null;
}

async function account(): Promise<Account | undefined> {
  const { rows } = await pool.query(
    "SELECT generation, client_id, client_secret, refresh_token, email, connected_at FROM google_account WHERE id = 1",
  );
  return rows[0];
}

function hint(secret: string): string {
  return secret.length <= 4 ? "••••" : `••••${secret.slice(-4)}`;
}

/** What /admin may show. Never includes the client secret or tokens. */
export async function googleView(): Promise<{
  clientId: string;
  secretHint: string;
  connected: boolean;
  email: string | null;
  connectedAt: Date | null;
}> {
  const row = await account();
  return {
    clientId: row?.client_id ?? "",
    secretHint: row?.client_secret ? hint(row.client_secret) : "",
    connected: Boolean(row?.refresh_token),
    email: row?.email ?? null,
    connectedAt: row?.connected_at ?? null,
  };
}

/** A new client invalidates the old refresh token, so saving one disconnects. */
export async function saveGoogleClient(clientId: string, clientSecret: string): Promise<void> {
  const existing = await account();
  const secret = clientSecret || existing?.client_secret || "";
  if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
    throw new Error("Client ID should end with .apps.googleusercontent.com");
  }
  if (!secret) throw new Error("Client secret is required");
  const sameClient = existing?.client_id === clientId && existing?.client_secret === secret;
  await pool.query(
    `INSERT INTO google_account (id, client_id, client_secret, updated_at)
     VALUES (1, $1, $2, now())
     ON CONFLICT (id) DO UPDATE SET client_id = EXCLUDED.client_id, client_secret = EXCLUDED.client_secret,
       refresh_token = CASE WHEN $3 THEN google_account.refresh_token END,
       email = CASE WHEN $3 THEN google_account.email END,
       connected_at = CASE WHEN $3 THEN google_account.connected_at END,
       updated_at = now()`,
    [clientId, secret, sameClient],
  );
  if (!sameClient) cachedToken = null;
}

export async function googleAuthUrl(redirectUri: string, state: string): Promise<string> {
  const row = await account();
  if (!row) throw new Error("Save the Google OAuth client ID and secret first");
  const params = new URLSearchParams({
    client_id: row.client_id,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

export async function finishGoogleAuth(code: string, redirectUri: string): Promise<string> {
  const row = await account();
  if (!row) throw new Error("Google OAuth client is not configured");
  const token = await tokenRequest({
    code,
    client_id: row.client_id,
    client_secret: row.client_secret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  if (!token.refresh_token) {
    throw new Error("Google did not return a refresh token. Remove this app's access at myaccount.google.com/permissions and connect again.");
  }
  const profile = await fetch(`${DRIVE}/about?fields=user(emailAddress)`, {
    headers: { Authorization: "Bearer " + token.access_token }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect:"error",
  });
  if (!profile.ok) throw new Error("Could not verify the Google account.");
  const about = await profile.json() as { user?: { emailAddress?: string } };
  const email = about.user?.emailAddress ?? null;
  const result = await pool.query(
    "UPDATE google_account SET refresh_token = $1, email = $2, connected_at = now(), updated_at = now() WHERE id = 1 AND generation=$3 RETURNING generation",
    [token.refresh_token, email,row.generation],
  );
  if (!result.rowCount) throw new Error("Google connection changed. Please connect again.");
  cachedToken = { generation:result.rows[0].generation, value: token.access_token, expiresAt: Date.now() + (token.expires_in - 60) * 1000 };
  return email ?? "";
}

export async function disconnectGoogle(): Promise<void> {
  const row = await account();
  cachedToken = null;
  if (!row) return;
  const removed = await pool.query(
    "UPDATE google_account SET refresh_token = NULL, email = NULL, connected_at = NULL, updated_at = now() WHERE id = 1 AND generation=$1",
    [row.generation],
  );
  if (removed.rowCount && row.refresh_token) {
    await fetch("https://oauth2.googleapis.com/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: row.refresh_token }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch((err) => console.error("Google token revoke failed:", err));
  }
}

export async function googleConnected(): Promise<boolean> {
  return Boolean((await account())?.refresh_token);
}

let cachedToken: { generation:string; value: string; expiresAt: number } | null = null;

async function tokenRequest(body: Record<string, string>): Promise<{
  access_token: string;
  expires_in: number;
  refresh_token?: string;
}> {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Google token request failed: ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function accessToken(generation?:string): Promise<string> {
  const row = await account();
  if (!row?.refresh_token) throw new Error("Google is not connected. Connect it in /admin.");
  if (generation && generation!==row.generation) throw new Error("Google account changed");
  if (cachedToken?.generation===row.generation && cachedToken.expiresAt > Date.now()) return cachedToken.value;
  const token = await tokenRequest({
    client_id: row.client_id,
    client_secret: row.client_secret,
    refresh_token: row.refresh_token,
    grant_type: "refresh_token",
  });
  if ((await account())?.generation!==row.generation) throw new Error("Google account changed");
  cachedToken = { generation:row.generation, value: token.access_token, expiresAt: Date.now() + (token.expires_in - 60) * 1000 };
  return token.access_token;
}

export async function googleRaw(url: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${await accessToken()}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`Google API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res;
}

export async function google(url: string, init: RequestInit = {}): Promise<unknown> {
  const res = await googleRaw(url, init);
  return res.status === 204 ? null : res.json();
}

export function googleErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/insufficient authentication scopes|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(message)) {
    return "This Google permission is not granted yet. In /admin click Connect Google again and allow Calendar and Gmail.";
  }
  if (/has not been used in project|it is disabled|accessNotConfigured/i.test(message)) {
    return "That Google API is not enabled. In Google Cloud enable the Google Calendar API and the Gmail API, then try again.";
  }
  return message;
}

export async function customerGoogleReader(generation:string, current:()=>Promise<boolean>) {
  const bearer = await accessToken(generation);
  return async function read<T>(endpoint:string, query:Record<string,string>):Promise<T> {
    if (!/^https:\/\/(?:gmail\.googleapis\.com\/gmail\/v1\/users\/me\/messages(?:\/[\w-]+)?|www\.googleapis\.com\/(?:drive\/v3\/files|calendar\/v3\/calendars\/primary\/events))$/u.test(endpoint)
        || !await current()) throw new Error("Customer source unavailable");
    const res = await fetch(endpoint+"?"+new URLSearchParams(query), {
      headers:{Authorization:"Bearer "+bearer},redirect:"error",signal:AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error("Customer source unavailable");
    return await res.json() as T;
  };
}
