# wppBereIA — Ponte WhatsApp da Berenice Papelaria

Bridge entre o WhatsApp e a API de IA da Berenice (`../IABere`). Conecta ao
WhatsApp via [wppconnect](https://github.com/wppconnect-team/wppconnect)
(Puppeteer/Chromium headless), repassa as mensagens do cliente para a API
Python (`POST /chat`) e envia a resposta de volta — cuidando de todo o fluxo
de atendimento ao redor disso: escalonamento pra humano, inatividade,
debounce, health check da API e comandos manuais do atendente.

Este projeto **não tem lógica de IA nenhuma** — isso vive em `../IABere`. Aqui
só existe orquestração de mensageria e regras operacionais do WhatsApp.

> Já usamos o [Baileys](https://github.com/WhiskeySockets/Baileys) (sem
> navegador) antes, mas voltamos para o wppconnect por instabilidade de sessão
> (mensagens presas em "aguardando", entrega falhando sem motivo aparente).

## Arquitetura

```
Cliente no WhatsApp
      │
      ▼
wppconnect (Puppeteer/Chromium headless)
      │
      ▼
src/index.ts ──POST /chat──► API da IA (../IABere, api.py)
      │                              │
      │◄──────── resposta ───────────┘
      ▼
Cliente no WhatsApp (resposta enviada)
```

Além do fluxo principal, `src/index.ts` também:
- expõe um servidor HTTP próprio (`POST /send-message`) pra outros sistemas
  mandarem mensagem pelo bot (ex: notificação de pedido aprovado)
- faz health check periódico da API da IA e avisa `ALERT_PHONE` só em caso de
  erro de aplicação (serviço fora do ar) — não manda mais avisos de negócio
- gerencia pausa/retomada do bot quando um atendente assume a conversa manualmente

## Setup

### 1. Instalar dependências

```bash
npm install
```

O wppconnect baixa um Chromium via Puppeteer na instalação — a primeira
`npm install` pode demorar um pouco mais que o normal.

### 2. Configurar variáveis de ambiente

```bash
cp .env.example .env
# Editar .env com suas configurações
```

Principais variáveis (ver `.env.example` para a lista completa com defaults):
- `API_URL` — URL da API Python (`../IABere`). A porta precisa bater com
  `API_PORT` configurado lá.
- `MODE` — `DEV` (só responde ao `DEV_NUMBER`/whitelist) ou `PROD` (responde
  a todos). Use `DEV` pra testar sem incomodar clientes reais.
- `ALERT_PHONE` — número que recebe alertas quando a API cai/volta. Não
  recebe mais nada além disso (nem aviso de cliente aguardando, nem de
  aprovação — só erro de aplicação).
- `PAUSE_WORD` / `END_WORD` — palavras que o atendente digita manualmente no
  WhatsApp pra pausar o bot numa conversa e depois devolver o controle a ele.

### 3. Rodar em desenvolvimento

```bash
npm run dev
```

Na primeira vez, um QR code aparece no terminal — escaneie com o WhatsApp
(Aparelhos conectados → Conectar um aparelho). O token da sessão fica salvo
em `AUTH_DIR` (padrão `./wpp_auth`) e não precisa escanear de novo nas
próximas vezes, a menos que desconecte/faça logout.

### 4. Rodar em produção

```bash
npm run build
npm start
```

`npm start` roda `dist/index.js` (compilado) diretamente — não recarrega
sozinho, então reinicie o processo manualmente depois de um `npm run build`.

## Primeiro contato

A primeira mensagem de cada número recebe uma resposta padrão fixa (`FIRST_CONTACT_MESSAGE`
em `src/index.ts`) — não passa pela IA, economiza chamada e padroniza a
recepção. Direciona orçamento/pedido pro site, mas convida o cliente a tirar
dúvida de tamanho por ali mesmo. Da segunda mensagem em diante, o fluxo
normal com IA assume — o agente já foi instruído a não se apresentar de
novo nem perguntar o nome logo de cara, já que a saudação inicial foi essa
mensagem fixa. O controle de quem já recebeu fica em `bot_config.json`
(`greeted`).

## Modo DEV — liberando números de teste

Com `MODE=DEV`, o bot só responde ao `DEV_NUMBER` (fixo no `.env`) e a
números liberados manualmente. Qualquer número pode se autoliberar mandando
**`!dev`** pelo WhatsApp — fica salvo em `bot_config.json` (`dev_whitelist`)
e continua liberado nos próximos reinícios do bot.

## Comandos do atendente (digitados direto na conversa do WhatsApp)

| Comando | Efeito |
|---|---|
| `!botoff` | Desativa o bot permanentemente para aquele número (ignora tudo dali pra frente) |
| `PAUSE_WORD` (padrão: `oii`) | Pausa o bot manualmente numa conversa — o atendente assume |
| `END_WORD` (padrão: `finalizamos seu atendimento!`) | Encerra o atendimento manual e devolve a conversa ao bot |

Essas palavras são configuráveis via `.env` (`PAUSE_WORD`/`END_WORD`).

## Escalonamento automático

Quando a IA decide transferir para um atendente (`##ESC##`), o bot pausa as
respostas automáticas para aquele número (o atendente assume manualmente na
própria conversa) e agenda o auto-retorno: se ninguém encerrar manualmente em
`PAUSE_TIMEOUT_MIN` (padrão: 48h), o atendimento encerra sozinho e o bot volta
a responder. Não é enviado nenhum aviso separado pro número do responsável —
a fila de atendimento é a própria lista de conversas do WhatsApp.

## Mídia não suportada

Imagem, áudio, vídeo, documento ou figurinha sem legenda: o bot avisa
diretamente que só consegue ler texto, sem passar pela IA.

## Inatividade do cliente

Se o cliente para de responder no meio de uma conversa (`INACTIVITY_WARN_MIN`
minutos), o bot manda um aviso perguntando se ainda pode ajudar. Se continuar
sem resposta por mais `INACTIVITY_CLOSE_MIN` minutos, encerra o contato
educadamente. Ambos os avisos passam pela IA (gatilhos internos
`__inactivity_warn__`/`__inactivity_close__`), não são mensagens fixas.

## Servidor HTTP embutido

Além de falar com o WhatsApp, o bot expõe:

| Rota | Descrição |
|---|---|
| `POST /send-message` | Envia uma mensagem pelo bot pra um número (`{ "numero", "mensagem" }`). Usado por sistemas externos (ex: aviso de pedido). Registra a mensagem no histórico da IA via `/notify`. |

Porta configurável via `HTTP_PORT` (padrão: 4000).

## Estrutura

```
wppBere/
├── src/index.ts       # Todo o código do bot (single file)
├── wpp_auth/          # Token da sessão autenticada do WhatsApp (não commitar)
├── bot_config.json    # Whitelist DEV + números bloqueados (persiste entre reinícios)
├── dist/              # Build de produção (gerado por npm run build)
└── .env               # Configuração local (não commitar)
```
