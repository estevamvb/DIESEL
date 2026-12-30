/**
 * Tela de entrada. As senhas vão direto do navegador para o Supabase; o
 * porteiro (worker/) recebe só a sessão pronta e a guarda em cookies que o
 * JavaScript não consegue ler.
 */
type Mode = 'entrar' | 'cadastrar' | 'recuperar' | 'confirmar' | 'nova-senha';

interface Config {
  supabaseUrl: string;
  publishableKey: string;
  turnstileSiteKey: string | null;
}
interface Session {
  access_token: string;
  refresh_token: string;
}
interface Turnstile {
  render(el: HTMLElement, options: Record<string, unknown>): string;
  reset(id: string): void;
}

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const form = el<HTMLFormElement>('formulario');
const email = form.elements.namedItem('email') as HTMLInputElement;
const password = form.elements.namedItem('senha') as HTMLInputElement;
const submit = el<HTMLButtonElement>('enviar');
const notice = el('aviso');

const VIEWS: Record<Mode, { title: string; button: string; text?: string; links: [Mode, string][] }> = {
  entrar: {
    title: 'Entrar',
    button: 'Entrar',
    links: [['cadastrar', 'Criar conta'], ['recuperar', 'Esqueci a senha']],
  },
  cadastrar: {
    title: 'Criar conta',
    button: 'Criar conta',
    text: 'Use uma senha com pelo menos 8 caracteres. Você receberá um e-mail para confirmar o cadastro.',
    links: [['entrar', 'Já tenho conta']],
  },
  recuperar: {
    title: 'Recuperar senha',
    button: 'Enviar link',
    text: 'Informe o e-mail da conta para receber um link de troca de senha.',
    links: [['entrar', 'Voltar']],
  },
  confirmar: {
    title: 'Confirmar cadastro',
    button: 'Confirmar e jogar',
    text: 'Falta só confirmar o seu e-mail.',
    links: [],
  },
  'nova-senha': {
    title: 'Nova senha',
    button: 'Salvar e entrar',
    text: 'Escolha uma senha com pelo menos 8 caracteres.',
    links: [],
  },
};

const MESSAGES: Record<string, string> = {
  invalid_credentials: 'E-mail ou senha incorretos.',
  email_not_confirmed: 'Confirme o cadastro pelo link enviado ao seu e-mail antes de entrar.',
  user_already_exists: 'Já existe uma conta com esse e-mail. Tente entrar.',
  email_exists: 'Já existe uma conta com esse e-mail. Tente entrar.',
  weak_password: 'Senha fraca. Use uma senha mais longa, com letras e números.',
  same_password: 'A nova senha precisa ser diferente da anterior.',
  otp_expired: 'Este link venceu ou já foi usado. Peça um novo.',
  over_email_send_rate_limit: 'Muitos e-mails enviados. Aguarde alguns minutos e tente de novo.',
  over_request_rate_limit: 'Muitas tentativas. Aguarde alguns minutos e tente de novo.',
  signup_disabled: 'O cadastro está fechado no momento.',
  email_address_invalid: 'Informe um e-mail válido.',
  captcha_failed: 'A verificação contra robôs falhou. Tente de novo.',
};

class AuthError extends Error {}

let mode: Mode = 'entrar';
let config: Config;
let captchaToken: string | undefined;
let captchaId: string | undefined;
/** Sessão do link de recuperação; o link só vale uma vez, então é reaproveitada. */
let recovery: Session | undefined;

const params = new URLSearchParams(location.search);
const tokenHash = params.get('token_hash');

function show(next: Mode): void {
  mode = next;
  const view = VIEWS[next];
  el('titulo').textContent = view.title;
  el('texto').textContent = view.text ?? '';
  submit.textContent = view.button;
  notice.textContent = '';

  const needsEmail = next === 'entrar' || next === 'cadastrar' || next === 'recuperar';
  const needsPassword = next === 'entrar' || next === 'cadastrar' || next === 'nova-senha';
  el('campo-email').hidden = !needsEmail;
  email.disabled = !needsEmail;
  el('campo-senha').hidden = !needsPassword;
  password.disabled = !needsPassword;
  password.autocomplete = next === 'entrar' ? 'current-password' : 'new-password';
  el('turnstile').hidden = !needsEmail;

  el('links').replaceChildren(
    ...view.links.map(([target, label]) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = label;
      button.addEventListener('click', () => show(target));
      return button;
    }),
  );
}

async function auth(path: string, body: object, options: { method?: string; token?: string } = {}) {
  const response = await fetch(`${config.supabaseUrl}/auth/v1/${path}`, {
    method: options.method ?? 'POST',
    headers: {
      apikey: config.publishableKey,
      'content-type': 'application/json',
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const fallback =
      response.status === 429
        ? MESSAGES.over_request_rate_limit
        : 'Não foi possível concluir. Tente de novo em instantes.';
    throw new AuthError(MESSAGES[data.error_code] ?? fallback);
  }
  return data;
}

async function enterGame(session: Session): Promise<void> {
  const response = await fetch('/api/sessao', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ access_token: session.access_token, refresh_token: session.refresh_token }),
  });
  if (!response.ok) throw new AuthError('Não foi possível abrir a sessão. Tente de novo.');
  location.replace('/');
}

async function send(): Promise<void> {
  const captcha = captchaToken ? { gotrue_meta_security: { captcha_token: captchaToken } } : {};
  const credentials = { email: email.value.trim(), password: password.value };

  switch (mode) {
    case 'entrar':
      return enterGame(await auth('token?grant_type=password', { ...credentials, ...captcha }));
    case 'cadastrar': {
      const result = await auth('signup', { ...credentials, ...captcha });
      if (result.access_token) return enterGame(result);
      show('entrar');
      notice.textContent = 'Enviamos um link de confirmação para o seu e-mail. Se já tiver conta, basta entrar.';
      return;
    }
    case 'recuperar':
      await auth('recover', { email: credentials.email, ...captcha });
      show('entrar');
      notice.textContent = 'Se houver uma conta com esse e-mail, o link de troca de senha chegará em instantes.';
      return;
    case 'confirmar':
      return enterGame(await auth('verify', { type: 'email', token_hash: tokenHash }));
    case 'nova-senha':
      recovery ??= (await auth('verify', { type: 'recovery', token_hash: tokenHash })) as Session;
      await auth('user', { password: password.value }, { method: 'PUT', token: recovery.access_token });
      return enterGame(recovery);
  }
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  notice.textContent = '';
  if (config.turnstileSiteKey && !el('turnstile').hidden && !captchaToken) {
    notice.textContent = 'Aguarde a verificação contra robôs e tente de novo.';
    return;
  }
  submit.disabled = true;
  try {
    await send();
  } catch (error) {
    notice.textContent =
      error instanceof AuthError ? error.message : 'Sem conexão com o servidor. Tente de novo.';
  } finally {
    submit.disabled = false;
    // Cada verificação do Turnstile vale para um único envio.
    if (captchaId) {
      captchaToken = undefined;
      (window as unknown as { turnstile: Turnstile }).turnstile.reset(captchaId);
    }
  }
});

function loadTurnstile(siteKey: string): void {
  const script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  script.addEventListener('load', () => {
    captchaId = (window as unknown as { turnstile: Turnstile }).turnstile.render(el('turnstile'), {
      sitekey: siteKey,
      theme: 'dark',
      language: 'pt-br',
      callback: (token: string) => (captchaToken = token),
      'expired-callback': () => (captchaToken = undefined),
    });
  });
  document.head.append(script);
}

async function start(): Promise<void> {
  // O botão evita que leitores automáticos de e-mail gastem o link sozinhos.
  if (tokenHash) show(params.get('type') === 'recovery' ? 'nova-senha' : 'confirmar');
  else show('entrar');
  if (tokenHash) history.replaceState(null, '', '/conta/');

  submit.disabled = true;
  const response = await fetch('/api/config').catch(() => null);
  if (!response?.ok) {
    notice.textContent = 'O login está temporariamente indisponível. Tente de novo em instantes.';
    return;
  }
  config = await response.json();
  if (config.turnstileSiteKey) loadTurnstile(config.turnstileSiteKey);
  submit.disabled = false;
}

void start();
