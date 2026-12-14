import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';
import { toPublicUser, userStore, type PublicUser, type UserRecord } from '../storage/userStore.js';

export interface AuthTokenPayload {
  sub: string;
  email: string;
  iat: number;
  exp: number;
}

export interface GoogleIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  picture?: string;
}

declare global {
  namespace Express {
    interface Request {
      authUser?: UserRecord;
    }
  }
}

const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days
let cachedSecret: string | null = null;

function getAuthSecret(): string {
  const envSecret = process.env.AUTH_SECRET?.trim();
  if (envSecret) return envSecret;
  if (cachedSecret) return cachedSecret;

  const secretFile = path.join(userStore.getDataDir(), '.auth-secret');
  try {
    if (fs.existsSync(secretFile)) {
      const existing = fs.readFileSync(secretFile, 'utf8').trim();
      if (existing.length >= 32) {
        cachedSecret = existing;
        return existing;
      }
    }
  } catch {
    // ignore read error and generate new
  }

  const generated = crypto.randomBytes(48).toString('hex');
  try {
    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    fs.writeFileSync(secretFile, generated, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // non-fatal in read-only test envs
  }
  cachedSecret = generated;
  return generated;
}

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlDecode(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, hexHash] = parts;
  if (!salt || !hexHash) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(hexHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function signAuthToken(user: UserRecord): string {
  const header = base64UrlEncode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const payload: AuthTokenPayload = {
    sub: user.id,
    email: user.email,
    iat: now,
    exp: now + TOKEN_TTL_SECONDS,
  };
  const payloadEnc = base64UrlEncode(JSON.stringify(payload));
  const data = `${header}.${payloadEnc}`;
  const sig = crypto
    .createHmac('sha256', getAuthSecret())
    .update(data)
    .digest();
  return `${data}.${base64UrlEncode(sig)}`;
}

export function verifyAuthToken(token: string): AuthTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerEnc, payloadEnc, sigEnc] = parts;
  const data = `${headerEnc}.${payloadEnc}`;

  try {
    const expectedSig = crypto.createHmac('sha256', getAuthSecret()).update(data).digest();
    const actualSig = base64UrlDecode(sigEnc);
    if (expectedSig.length !== actualSig.length) return null;
    if (!crypto.timingSafeEqual(expectedSig, actualSig)) return null;

    const payload = JSON.parse(base64UrlDecode(payloadEnc).toString('utf8')) as AuthTokenPayload;
    if (!payload.sub || typeof payload.exp !== 'number') return null;
    if (payload.exp <= Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function getConfiguredGoogleClientId(): string {
  return (
    process.env.GOOGLE_CLIENT_ID?.trim() ||
    process.env.VITE_GOOGLE_CLIENT_ID?.trim() ||
    ''
  );
}

export function getConfiguredGoogleClientSecret(): string {
  return process.env.GOOGLE_CLIENT_SECRET?.trim() || '';
}

export function isAllowedRedirectUri(redirectUri: string, allowedOrigins: string[]): boolean {
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return allowedOrigins.includes(parsed.origin);
  } catch {
    return false;
  }
}

export function buildGoogleOAuthUrl(params: {
  redirectUri: string;
  state: string;
}): string {
  const clientId = getConfiguredGoogleClientId();
  if (!clientId) {
    throw new Error('GOOGLE_CLIENT_ID is not configured on the server');
  }
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', params.redirectUri);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('state', params.state);
  url.searchParams.set('access_type', 'online');
  url.searchParams.set('prompt', 'select_account');
  return url.toString();
}

interface GoogleJwk extends crypto.JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

let cachedJwks: { keys: GoogleJwk[]; expiresAt: number } | null = null;

async function fetchGoogleJwks(forceRefresh = false): Promise<GoogleJwk[]> {
  if (!forceRefresh && cachedJwks && Date.now() < cachedJwks.expiresAt) {
    return cachedJwks.keys;
  }
  const res = await fetch('https://www.googleapis.com/oauth2/v3/certs', {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Google public keys (${res.status})`);
  }
  const cacheControl = res.headers.get('cache-control') || '';
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const ttlMs = maxAgeMatch ? Number(maxAgeMatch[1]) * 1000 : 3600_000;
  const body = (await res.json()) as { keys?: GoogleJwk[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  cachedJwks = { keys, expiresAt: Date.now() + ttlMs };
  return keys;
}

export async function verifyGoogleIdToken(idToken: string): Promise<GoogleIdentity> {
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new Error('Invalid Google credential format');
  }
  const [headerEnc, payloadEnc, sigEnc] = parts;
  const header = JSON.parse(base64UrlDecode(headerEnc).toString('utf8')) as {
    alg?: string;
    kid?: string;
  };
  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported Google token algorithm');
  }

  let keys = await fetchGoogleJwks(false);
  let jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) {
    keys = await fetchGoogleJwks(true);
    jwk = keys.find((k) => k.kid === header.kid);
  }
  if (!jwk) {
    throw new Error('Unable to match Google signing key');
  }

  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const sigValid = crypto.verify(
    'RSA-SHA256',
    Buffer.from(`${headerEnc}.${payloadEnc}`, 'utf8'),
    publicKey,
    base64UrlDecode(sigEnc),
  );
  if (!sigValid) {
    throw new Error('Invalid Google token signature');
  }

  const claims = JSON.parse(base64UrlDecode(payloadEnc).toString('utf8')) as {
    iss?: string;
    aud?: string;
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: string;
    exp?: number;
  };

  if (claims.iss !== 'https://accounts.google.com' && claims.iss !== 'accounts.google.com') {
    throw new Error('Invalid Google token issuer');
  }
  if (!claims.exp || claims.exp <= Math.floor(Date.now() / 1000)) {
    throw new Error('Google token has expired');
  }

  const configuredClientId = getConfiguredGoogleClientId();
  if (configuredClientId && claims.aud !== configuredClientId) {
    throw new Error('Google token audience mismatch');
  }
  if (!claims.sub || !claims.email) {
    throw new Error('Google account missing required email or subject');
  }
  if (!claims.email_verified) {
    throw new Error('Google email address is not verified');
  }

  return {
    sub: claims.sub,
    email: claims.email.toLowerCase(),
    emailVerified: true,
    name: claims.name?.trim() || claims.email.split('@')[0],
    picture: claims.picture,
  };
}

export async function verifyGoogleAccessToken(accessToken: string): Promise<GoogleIdentity> {
  const configuredClientId = getConfiguredGoogleClientId();
  if (configuredClientId) {
    const infoRes = await fetch(
      `https://www.googleapis.com/oauth2/v3/tokeninfo?access_token=${encodeURIComponent(accessToken)}`,
    );
    if (!infoRes.ok) {
      throw new Error('Invalid Google access token');
    }
    const info = (await infoRes.json()) as { aud?: string; azp?: string };
    if (info.aud !== configuredClientId && info.azp !== configuredClientId) {
      throw new Error('Google access token client mismatch');
    }
  }

  const userRes = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!userRes.ok) {
    throw new Error('Failed to fetch Google profile');
  }
  const profile = (await userRes.json()) as {
    sub?: string;
    email?: string;
    email_verified?: boolean;
    name?: string;
    picture?: string;
  };
  if (!profile.sub || !profile.email || !profile.email_verified) {
    throw new Error('Google account email is not verified');
  }
  return {
    sub: profile.sub,
    email: profile.email.toLowerCase(),
    emailVerified: true,
    name: profile.name?.trim() || profile.email.split('@')[0],
    picture: profile.picture,
  };
}

export async function signupWithEmail(params: {
  name: string;
  email: string;
  password: string;
}): Promise<{ token: string; user: PublicUser }> {
  const email = params.email.trim().toLowerCase();
  const name = params.name.trim();
  const password = params.password;

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Please enter a valid email address.');
  }
  if (name.length < 2) {
    throw new Error('Please enter your name (at least 2 characters).');
  }
  if (password.length < 6) {
    throw new Error('Password must be at least 6 characters long.');
  }

  const existing = await userStore.findUserByEmail(email);
  if (existing) {
    throw new Error('An account with this email already exists. Try signing in.');
  }

  const now = Date.now();
  const user: UserRecord = {
    id: `usr_${crypto.randomUUID()}`,
    email,
    name,
    authProvider: 'email',
    passwordHash: hashPassword(password),
    createdAt: now,
    updatedAt: now,
  };
  await userStore.createUser(user);
  return { token: signAuthToken(user), user: toPublicUser(user) };
}

export async function loginWithEmail(params: {
  email: string;
  password: string;
}): Promise<{ token: string; user: PublicUser }> {
  const email = params.email.trim().toLowerCase();
  const user = await userStore.findUserByEmail(email);
  if (!user) {
    throw new Error('Invalid email or password.');
  }
  if (!user.passwordHash) {
    throw new Error('This account uses Google Sign-In. Please click Continue with Google.');
  }
  if (!verifyPassword(params.password, user.passwordHash)) {
    throw new Error('Invalid email or password.');
  }
  return { token: signAuthToken(user), user: toPublicUser(user) };
}

async function upsertGoogleIdentity(
  identity: GoogleIdentity,
): Promise<{ token: string; user: PublicUser }> {
  const now = Date.now();
  let user = await userStore.findUserByGoogleSub(identity.sub);
  if (!user) {
    user = await userStore.findUserByEmail(identity.email);
  }

  if (user) {
    const updated = await userStore.updateUser(user.id, (curr) => ({
      ...curr,
      googleSub: identity.sub,
      authProvider: curr.passwordHash ? 'both' : 'google',
      name: curr.name || identity.name,
      avatarUrl: identity.picture ?? curr.avatarUrl,
      updatedAt: now,
    }));
    const finalUser = updated ?? user;
    return { token: signAuthToken(finalUser), user: toPublicUser(finalUser) };
  }

  const newUser: UserRecord = {
    id: `usr_${crypto.randomUUID()}`,
    email: identity.email,
    name: identity.name,
    avatarUrl: identity.picture,
    authProvider: 'google',
    googleSub: identity.sub,
    createdAt: now,
    updatedAt: now,
  };
  await userStore.createUser(newUser);
  return { token: signAuthToken(newUser), user: toPublicUser(newUser) };
}

export async function authenticateWithGoogle(params: {
  credential?: string;
  accessToken?: string;
}): Promise<{ token: string; user: PublicUser }> {
  let identity: GoogleIdentity;
  if (params.credential) {
    identity = await verifyGoogleIdToken(params.credential);
  } else if (params.accessToken) {
    identity = await verifyGoogleAccessToken(params.accessToken);
  } else {
    throw new Error('Google credential or accessToken is required');
  }
  return upsertGoogleIdentity(identity);
}

export async function exchangeGoogleAuthCode(params: {
  code: string;
  redirectUri: string;
}): Promise<{ token: string; user: PublicUser }> {
  const clientId = getConfiguredGoogleClientId();
  const clientSecret = getConfiguredGoogleClientSecret();
  if (!clientId || !clientSecret) {
    throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be configured on the server');
  }

  const form = new URLSearchParams({
    code: params.code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: params.redirectUri,
    grant_type: 'authorization_code',
  });

  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  const tokenData = (await tokenRes.json().catch(() => ({}))) as {
    id_token?: string;
    access_token?: string;
    error?: string;
    error_description?: string;
  };

  if (!tokenRes.ok) {
    throw new Error(
      tokenData.error_description || tokenData.error || 'Failed to exchange Google auth code',
    );
  }

  if (tokenData.id_token) {
    const identity = await verifyGoogleIdToken(tokenData.id_token);
    return upsertGoogleIdentity(identity);
  }
  if (tokenData.access_token) {
    const identity = await verifyGoogleAccessToken(tokenData.access_token);
    return upsertGoogleIdentity(identity);
  }
  throw new Error('Google token response missing id_token and access_token');
}

export function extractBearerToken(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    for (const part of cookieHeader.split(';')) {
      const [k, ...rest] = part.trim().split('=');
      if (k === 'chess_studio_token') {
        const val = decodeURIComponent(rest.join('='));
        if (val) return val;
      }
    }
  }
  return null;
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const token = extractBearerToken(req);
  if (!token) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  const payload = verifyAuthToken(token);
  if (!payload) {
    res.status(401).json({ error: 'Invalid or expired session' });
    return;
  }
  const user = await userStore.findUserById(payload.sub);
  if (!user) {
    res.status(401).json({ error: 'Account no longer exists' });
    return;
  }
  req.authUser = user;
  next();
}
