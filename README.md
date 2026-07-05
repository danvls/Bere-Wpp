# wppBereIA — Ponte WhatsApp da Berenice Papelaria

Bridge entre o WhatsApp e a API de IA da Berenice (`../IABere`). Conecta ao
WhatsApp via [Baileys](https://github.com/WhiskeySockets/Baileys) (multi-device,
sem navegador headless), repassa as mensagens do cliente para a API Python
(`POST /chat`) e envia a resposta de volta — cuidando de todo o fluxo de
atendimento ao redor disso: escalonamento pra humano, inatividade, debounce,
health check da API e comandos manuais do atendente.

Este projeto **não tem lógica de IA nenhuma** — isso vive em `../IABere`. Aqui
só existe orquestração de mensageria e regras operacionais do WhatsApp.

## Arquitetura

```
Cliente no WhatsApp
      │
      ▼
Baileys (multi-device, sem navegador)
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
- faz health check periódico da API da IA e avisa `ALERT_PHONE` se ela cair/voltar
- gerencia pausa/retomada do bot quando um atendente assume a conversa manualmente

## Setup

### 1. Instalar dependências

```bash
npm install
```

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
- `ALERT_PHONE` — número que recebe alertas de queda da API e avisos de
  clientes aguardando atendimento humano.
- `PAUSE_WORD` / `END_WORD` — palavras que o atendente digita manualmente no
  WhatsApp pra pausar o bot numa conversa e depois devolver o controle a ele.

### 3. Rodar em desenvolvimento

```bash
npm run dev
```

Na primeira vez, um QR code aparece no terminal — escaneie com o WhatsApp
(Aparelhos conectados → Conectar um aparelho). A sessão fica salva em
`AUTH_DIR` (padrão `./wpp_auth`) e não precisa escanear de novo nas próximas
vezes, a menos que desconecte/faça logout.

### 4. Rodar em produção

```bash
npm run build
npm start
```

`npm start` roda `dist/index.js` (compilado) diretamente — não recarrega
sozinho, então reinicie o processo manualmente depois de um `npm run build`.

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

Quando a IA decide transferir para um atendente (`##ESC##`), o bot:
1. Pausa as respostas automáticas para aquele número
2. Avisa `ALERT_PHONE` com o contato e o motivo
3. Se ninguém encerrar manualmente em `PAUSE_TIMEOUT_MIN` (padrão: 48h), o
   atendimento encerra sozinho e o bot volta a responder
4. Se ficar pendente por mais de `ESCALATION_REMINDER_MIN`, envia um lembrete
   consolidado com todos os clientes aguardando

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
├── wpp_auth/          # Sessão autenticada do WhatsApp (não commitar)
├── bot_config.json    # Whitelist DEV + números bloqueados (persiste entre reinícios)
├── dist/              # Build de produção (gerado por npm run build)
└── .env               # Configuração local (não commitar)
```
