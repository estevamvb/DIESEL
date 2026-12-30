/**
 * Porteiro do jogo: nenhum arquivo é entregue a quem não entrou na conta.
 * Não depende das regras do D.I.E.S.E.L.; outros jogos podem copiar as pastas
 * worker/ e conta/ e apontar para o mesmo projeto do Supabase.
 */
import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose';

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  SUPABASE_URL: string;
  SUPABASE_PUBLISHABLE_KEY: string;
  TURNSTILE_SITE_KEY?: string;
  COOKIE_DOMAIN?: string;
}

interface Tokens {
  access_token: string;
  refresh_token: string;
}

const ACCESS = 'sessao_acesso';
const REFRESH = 'sessao_renovacao';
const COOKIE_MAX_AGE = 60 * 60 * 24 * 30;
/**
 * Imagens e scripts aceitam um token vencido há até 12 h. Assim, uma partida
 * longa não perde as cartas no meio, e dezenas de imagens não tentam renovar
 * a sessão ao mesmo tempo. Abrir a página sempre exige um token em dia.
 */
const FILE_GRACE_SECONDS = 60 * 60 * 12;

const keySets = new Map<string, JWTVerifyGetKey>();

function keysFor(env: Env): JWTVerifyGetKey {
  const url = `${env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`;
  let keys = keySets.get(url);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(url));
    keySets.set(url, keys);
  }
  return keys;
}

/** `false` = token inválido. Falha de rede ao buscar as chaves vira exceção. */
async function isValid(token: string, env: Env, graceSeconds = 0): Promise<boolean> {
  try {
    const { payload } = await jwtVerify(token, keysFor(env), {
      issuer: `${env.SUPABASE_URL}/auth/v1`,
      audience: 'authenticated',
      algorithms: ['ES256', 'RS256'],
      requiredClaims: ['exp', 'sub'],
      clockTolerance: graceSeconds,
    });
    return payload.is_anonymous !== true;
  } catch (error) {
    if (
      error instanceof errors.JWTExpired ||
      error instanceof errors.JWTClaimValidationFailed ||
      error instanceof errors.JWTInvalid ||
      error instanceof errors.JWSInvalid ||
      error instanceof errors.JWSSignatureVerificationFailed ||
      error instanceof errors.JWKSNoMatchingKey ||
      error instanceof errors.JOSEAlgNotAllowed
    ) {
      return false;
    }
    throw error;
  }
}

/** `null` = sessão recusada. Indisponibilidade do Supabase vira exceção. */
async function refreshSession(refreshToken: string, env: Env): Promise<Tokens | null> {
  const response = await fetch(`${env.SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ refresh_token: refreshToken }),
  });
  if (response.ok) return (await response.json()) as Tokens;
  if (response.status === 429 || response.status >= 500) {
    throw new Error(`Supabase respondeu ${response.status} ao renovar a sessão`);
  }
  return null;
}

function readCookies(request: Request): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0) cookies.set(part.slice(0, at).trim(), part.slice(at + 1).trim());
  }
  return cookies;
}

function cookie(name: string, value: string, maxAge: number, env: Env): string {
  const domain = env.COOKIE_DOMAIN ? `; Domain=${env.COOKIE_DOMAIN}` : '';
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax${domain}`;
}

function setSession(headers: Headers, tokens: Tokens, env: Env): void {
  headers.append('set-cookie', cookie(ACCESS, tokens.access_token, COOKIE_MAX_AGE, env));
  headers.append('set-cookie', cookie(REFRESH, tokens.refresh_token, COOKIE_MAX_AGE, env));
}

function clearSession(headers: Headers, env: Env): void {
  headers.append('set-cookie', cookie(ACCESS, '', 0, env));
  headers.append('set-cookie', cookie(REFRESH, '', 0, env));
}

function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });
}

const isCookieSafe = (value: unknown): value is string =>
  typeof value === 'string' && value.length < 4000 && /^[\w.-]+$/.test(value);

async function handleApi(request: Request, url: URL, env: Env): Promise<Response> {
  if (url.pathname === '/api/config' && request.method === 'GET') {
    return Response.json(
      {
        supabaseUrl: env.SUPABASE_URL,
        publishableKey: env.SUPABASE_PUBLISHABLE_KEY,
        turnstileSiteKey: env.TURNSTILE_SITE_KEY || null,
      },
      { headers: { 'cache-control': 'no-store' } },
    );
  }

  if (request.method !== 'POST') return plain(404, 'Não encontrado.');
  // Outro site não pode abrir nem encerrar a sessão de um jogador.
  if (request.headers.get('origin') !== url.origin) return plain(403, 'Origem não permitida.');

  if (url.pathname === '/api/sessao') {
    const body = (await request.json().catch(() => null)) as Partial<Tokens> | null;
    if (!isCookieSafe(body?.access_token) || !isCookieSafe(body?.refresh_token)) {
      return plain(400, 'Sessão inválida.');
    }
    if (!(await isValid(body.access_token, env))) return plain(401, 'Sessão inválida.');
    const headers = new Headers({ 'cache-control': 'no-store' });
    setSession(headers, body as Tokens, env);
    return new Response(null, { status: 204, headers });
  }

  if (url.pathname === '/api/sair') {
    const token = readCookies(request).get(ACCESS);
    if (token) {
      // Encerra também no Supabase; se falhar, o navegador sai do mesmo jeito.
      await fetch(`${env.SUPABASE_URL}/auth/v1/logout?scope=local`, {
        method: 'POST',
        headers: { apikey: env.SUPABASE_PUBLISHABLE_KEY, authorization: `Bearer ${token}` },
      }).catch(() => undefined);
    }
    const headers = new Headers({ location: '/conta/', 'cache-control': 'no-store' });
    clearSession(headers, env);
    return new Response(null, { status: 303, headers });
  }

  return plain(404, 'Não encontrado.');
}

async function serveFile(request: Request, url: URL, env: Env): Promise<Response> {
  const asset = await env.ASSETS.fetch(request);
  const response = new Response(asset.body, asset);
  // "private": só o navegador do jogador guarda cópia, nunca um cache público.
  response.headers.set(
    'cache-control',
    !asset.ok || isPage(url)
      ? 'private, no-cache'
      : url.pathname.startsWith('/assets/')
        ? 'private, max-age=31536000, immutable'
        : 'private, max-age=86400',
  );
  response.headers.set('x-content-type-options', 'nosniff');
  response.headers.set('x-frame-options', 'DENY');
  return response;
}

/** Página = endereço sem extensão ou .html. O resto é arquivo do jogo. */
function isPage(url: URL): boolean {
  const last = url.pathname.slice(url.pathname.lastIndexOf('/') + 1);
  return !last.includes('.') || last.endsWith('.html');
}

async function handle(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (!env.SUPABASE_URL || !env.SUPABASE_PUBLISHABLE_KEY) {
    return plain(503, 'Login ainda não configurado: preencha SUPABASE_URL e SUPABASE_PUBLISHABLE_KEY.');
  }
  if (url.pathname.startsWith('/api/')) return handleApi(request, url, env);
  if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Método não permitido.');
  if (url.pathname === '/conta') return Response.redirect(`${url.origin}/conta/`, 302);

  const cookies = readCookies(request);
  const access = cookies.get(ACCESS);
  const page = isPage(url);

  if (access && (await isValid(access, env, page ? 0 : FILE_GRACE_SECONDS))) {
    return serveFile(request, url, env);
  }
  if (!page) return plain(401, 'Entre na sua conta para acessar este arquivo.');

  const refresh = cookies.get(REFRESH);
  const renewed = refresh ? await refreshSession(refresh, env) : null;
  if (renewed) {
    const response = await serveFile(request, url, env);
    setSession(response.headers, renewed, env);
    return response;
  }

  const headers = new Headers({ location: '/conta/', 'cache-control': 'no-store' });
  if (access || refresh) clearSession(headers, env);
  return new Response(null, { status: 302, headers });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handle(request, env);
    } catch (error) {
      // Em caso de falha, o porteiro mantém a porta fechada.
      console.error(error);
      return plain(503, 'O login está temporariamente indisponível. Tente de novo em instantes.');
    }
  },
};
