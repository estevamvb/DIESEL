# Publicar na Cloudflare com cadastro aberto

Este guia leva o jogo para a Cloudflare com criação de conta, confirmação por e-mail e troca de senha. O GitHub Pages continua funcionando até você decidir desligá-lo (etapa 5).

## Como funciona

- **`worker/`** é o porteiro. Ele confere a sessão antes de entregar qualquer página, imagem ou script do jogo.
- **`conta/`** é a tela de entrada, a única parte pública. A senha vai do navegador direto para o Supabase.
- **Supabase** guarda as contas e envia os e-mails por meio de um provedor que você configura.

O login controla quem abre o jogo. Quem entra ainda consegue copiar as imagens e o código que o navegador recebe; isso vale para qualquer jogo web.

## Etapa 1: criar o projeto no Supabase

1. Crie a conta e um projeto em [supabase.com/dashboard](https://supabase.com/dashboard). Para o Brasil, prefira a região de São Paulo.
2. Em **Settings > API Keys**, copie a **Publishable key** (`sb_publishable_...`). Copie também a URL do projeto (`https://xxxx.supabase.co`).
3. Em [Settings > JWT Keys](https://supabase.com/dashboard/project/_/settings/jwt), confirme que a chave atual é **ES256**, o padrão dos projetos novos. Com a chave antiga (HS256) o porteiro recusa todos os logins.
4. Preencha `SUPABASE_URL` e `SUPABASE_PUBLISHABLE_KEY` em `wrangler.jsonc`, sem barra no fim da URL. Os dois valores são públicos. A **secret key** nunca deve ir para o repositório, e o projeto não precisa dela.

## Etapa 2: publicar na Cloudflare

1. Em [dash.cloudflare.com](https://dash.cloudflare.com), abra **Workers & Pages > Create application > GitHub** e escolha o repositório `DIESEL`.
2. Use o nome `diesel`, igual ao de `wrangler.jsonc`. Com nome diferente, a publicação falha.
3. Configure:
   - Ramo de produção: `cloudflare-login` (ou `main`, depois que o ramo for incorporado)
   - Comando de build: `npm run build:cloudflare`
   - Comando de deploy: `npx wrangler deploy`
4. Salve. O jogo ficará em `https://diesel.<sua-conta>.workers.dev`.

## Etapa 3: domínio e e-mail

O envio de e-mail embutido no Supabase [só atende a endereços da equipe do projeto, com 2 mensagens por hora](https://supabase.com/docs/guides/auth/auth-smtp). Para o cadastro aberto, é preciso um provedor de e-mail, que normalmente exige um domínio próprio.

1. Registre o domínio em [registro.br](https://registro.br) e adicione-o à Cloudflare.
2. No Worker, em **Settings > Domains & Routes**, adicione `diesel.seudominio.com.br`.
3. Crie a conta em um provedor de e-mail, como o Resend ([plano gratuito: 100 e-mails por dia e 3.000 por mês](https://resend.com/docs/knowledge-base/what-is-resend-pricing)), e valide o domínio nele.
4. No Supabase, em **Authentication**, preencha os dados de SMTP do provedor.

## Etapa 4: configurar o login no Supabase

Em **Authentication**:

1. **URL Configuration > Site URL**: o endereço do jogo, sem barra no fim.
2. **Email Templates > Confirm signup**: troque o link do modelo por

   ```html
   <a href="{{ .SiteURL }}/conta/?token_hash={{ .TokenHash }}&type=email">Confirmar cadastro</a>
   ```

3. **Email Templates > Reset password**: troque o link por

   ```html
   <a href="{{ .SiteURL }}/conta/?token_hash={{ .TokenHash }}&type=recovery">Trocar a senha</a>
   ```

4. Mantenha ligada a confirmação de e-mail e defina 8 caracteres como tamanho mínimo da senha.
5. Recomendado: crie um widget no **Turnstile** da Cloudflare. Ponha a chave do site em `TURNSTILE_SITE_KEY` (`wrangler.jsonc`), publique, e só então ative o CAPTCHA no Supabase com a chave secreta. Na ordem inversa, ninguém consegue entrar.

Em projetos gratuitos novos, os modelos de e-mail [só podem ser editados depois de configurar o SMTP](https://supabase.com/changelog/46599-changes-to-email-template-customisation-on-free-tier).

## Etapa 5: fechar a versão aberta

Enquanto o GitHub Pages estiver no ar e o repositório for público, qualquer pessoa acessa o jogo e as imagens sem login. Depois de testar o endereço novo:

1. Desative o Pages em **Settings > Pages** do repositório e apague `.github/workflows/deploy.yml`.
2. Torne o repositório privado em **Settings > General**. Cópias feitas antes disso continuam existindo.

## Outros jogos

Copie `worker/`, `conta/`, `vite.conta.config.ts`, `wrangler.jsonc` e os scripts `*:cloudflare` do `package.json`. Mude o `name` e o título da tela de entrada, e use o mesmo projeto do Supabase: a conta criada em um jogo vale nos demais.

- **Um só login para todos:** defina `COOKIE_DOMAIN` como `.seudominio.com.br` em cada jogo.
- **Links dos e-mails:** o Site URL é único por projeto do Supabase. Os links de confirmação e de troca de senha levam sempre ao jogo definido ali.

## Limites do plano gratuito

Consultados em 30/12/2026.

| Serviço | Limite | Efeito |
| --- | --- | --- |
| [Cloudflare Workers](https://developers.cloudflare.com/workers/platform/limits/) | 100 mil requisições por dia | Cada arquivo protegido conta uma requisição; a tela de entrada não conta. Acima do limite, o jogo para até a virada do dia (UTC). |
| [Supabase](https://supabase.com/pricing) | 50 mil usuários ativos por mês | O projeto é pausado após 1 semana sem uso, e o login para até ser reativado. |

## Testar no computador

Crie um arquivo `.dev.vars` com `SUPABASE_URL=...` e `SUPABASE_PUBLISHABLE_KEY=...` e execute `npm run dev:cloudflare`. Para testar só o jogo, sem login, `npm run dev` continua igual.
