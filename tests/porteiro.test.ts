import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../worker/index';

const SITE = 'https://diesel.exemplo.dev';
const SUPABASE = 'https://projeto.supabase.co';
const HOUR = 3600;

let key: CryptoKey;
let otherKey: CryptoKey;
let jwks: object;
let refreshStatus = 200;
let env: Env;

const now = () => Math.floor(Date.now() / 1000);

function token(expiresIn = HOUR, options: { signWith?: CryptoKey; claims?: object; issuer?: string } = {}) {
  return new SignJWT({ role: 'authenticated', ...options.claims })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
    .setSubject('jogador')
    .setIssuer(options.issuer ?? `${SUPABASE}/auth/v1`)
    .setAudience('authenticated')
    .setExpirationTime(now() + expiresIn)
    .sign(options.signWith ?? key);
}

const get = (path: string, cookies = '') =>
  worker.fetch(new Request(SITE + path, { headers: { cookie: cookies } }), env);

const post = (path: string, body: unknown, origin = SITE) =>
  worker.fetch(
    new Request(SITE + path, { method: 'POST', headers: { origin }, body: JSON.stringify(body) }),
    env,
  );

beforeAll(async () => {
  const pair = await generateKeyPair('ES256');
  key = pair.privateKey;
  otherKey = (await generateKeyPair('ES256')).privateKey;
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'ES256', use: 'sig' }] };
});

beforeEach(() => {
  refreshStatus = 200;
  env = {
    ASSETS: { fetch: async () => new Response('arquivo do jogo') },
    SUPABASE_URL: SUPABASE,
    SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_teste',
  };
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      if (String(input).endsWith('jwks.json')) return Response.json(jwks);
      if (String(input).includes('grant_type=refresh_token')) {
        return Response.json(
          { access_token: await token(), refresh_token: 'renovado' },
          { status: refreshStatus },
        );
      }
      return new Response(null, { status: 204 });
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('porteiro: sem sessão', () => {
  it('manda a página para a tela de entrada', async () => {
    const response = await get('/');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/conta/');
  });

  it.each(['/cards/military/a.png', '/assets/index.js', '/caixa-do-jogo.jpg'])('bloqueia %s', async (path) => {
    const response = await get(path);
    expect(response.status).toBe(401);
    expect(await response.text()).not.toContain('arquivo do jogo');
  });

  it('fecha tudo quando o Supabase não está configurado', async () => {
    env.SUPABASE_URL = '';
    expect((await get('/')).status).toBe(503);
  });
});

describe('porteiro: com sessão', () => {
  it('entrega página e arquivos, sem permitir cache público', async () => {
    const cookies = `sessao_acesso=${await token()}`;
    for (const path of ['/', '/cards/a.png', '/assets/index.js']) {
      const response = await get(path, cookies);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toMatch(/^private/);
    }
  });

  it('recusa token adulterado, de outro projeto ou anônimo', async () => {
    const bad = [
      await token(HOUR, { signWith: otherKey }),
      await token(HOUR, { issuer: 'https://outro.supabase.co/auth/v1' }),
      await token(HOUR, { claims: { is_anonymous: true } }),
      'lixo',
      `${btoa('{"alg":"none"}').replace(/=/g, '')}.${btoa('{"sub":"x"}').replace(/=/g, '')}.`,
    ];
    for (const value of bad) expect((await get('/cards/a.png', `sessao_acesso=${value}`)).status).toBe(401);
  });

  it('renova a sessão vencida ao abrir a página', async () => {
    const response = await get('/', `sessao_acesso=${await token(-HOUR)}; sessao_renovacao=antigo`);
    expect(response.status).toBe(200);
    const cookies = response.headers.getSetCookie();
    expect(cookies[1]).toContain('sessao_renovacao=renovado');
    for (const value of cookies) expect(value).toMatch(/HttpOnly; Secure; SameSite=Lax/);
  });

  it('mantém as imagens durante uma partida longa, mas não para sempre', async () => {
    expect((await get('/cards/a.png', `sessao_acesso=${await token(-2 * HOUR)}`)).status).toBe(200);
    expect((await get('/cards/a.png', `sessao_acesso=${await token(-13 * HOUR)}`)).status).toBe(401);
  });

  it('encerra a sessão recusada, mas a preserva se o Supabase estiver fora do ar', async () => {
    const cookies = `sessao_acesso=${await token(-HOUR)}; sessao_renovacao=antigo`;
    refreshStatus = 400;
    const refused = await get('/', cookies);
    expect(refused.status).toBe(302);
    expect(refused.headers.getSetCookie()[0]).toContain('Max-Age=0');
    refreshStatus = 500;
    const down = await get('/', cookies);
    expect(down.status).toBe(503);
    expect(down.headers.getSetCookie()).toEqual([]);
  });
});

describe('porteiro: abrir e encerrar a sessão', () => {
  it('só grava uma sessão verdadeira, pedida pelo próprio site', async () => {
    const access_token = await token();
    expect((await post('/api/sessao', { access_token, refresh_token: 'r1' })).status).toBe(204);
    expect((await post('/api/sessao', { access_token, refresh_token: 'r1' }, 'https://mal.dev')).status).toBe(403);
    expect((await post('/api/sessao', { access_token, refresh_token: 'r1; Domain=x' })).status).toBe(400);
    expect((await post('/api/sessao', { access_token: 'a.b.c', refresh_token: 'r1' })).status).toBe(401);
  });

  it('usa o domínio comum quando configurado', async () => {
    env.COOKIE_DOMAIN = '.exemplo.dev';
    const response = await post('/api/sessao', { access_token: await token(), refresh_token: 'r1' });
    expect(response.headers.getSetCookie()[0]).toContain('Domain=.exemplo.dev');
  });

  it('apaga os cookies ao sair', async () => {
    const response = await post('/api/sair', {});
    expect(response.status).toBe(303);
    expect(response.headers.getSetCookie()).toHaveLength(2);
  });
});
