import * as wppconnect from "@wppconnect-team/wppconnect";
import { MessageType, SocketState, type Message, type Whatsapp } from "@wppconnect-team/wppconnect";
import * as http from "http";
import * as fs from "fs";
import axios from "axios";
import dotenv from "dotenv";
import { createLogger, transports } from "winston";

dotenv.config();

// O wppconnect loga internamente muita coisa (debug/http/info: "Exposing X
// function", "Emitting Y event", etc). Isso não ajuda em produção — só os
// nossos próprios logs ([MSG], [BOT], [API ERROR]...) importam. Passa um
// logger próprio que só deixa passar erro/aviso reais.
const wppconnectLogger = createLogger({
  level: "warn",
  transports: [new transports.Console()],
});

// ── Configurações ──────────────────────────────────────────────────────────

const API_URL   = process.env.API_URL ?? "http://localhost:9000";
const HTTP_PORT  = parseInt(process.env.HTTP_PORT ?? "4000");
const AUTH_DIR   = process.env.AUTH_DIR ?? "./wpp_auth";
const SESSION_NAME = process.env.WPP_SESSION_NAME ?? "bere-ia";
const MODE       = process.env.MODE ?? "DEV";
const DEV_NUMBER = process.env.DEV_NUMBER?.replace(/\D/g, "") ?? "";

// Número que recebe alertas de erro de aplicação — aceita com ou sem sufixo
const ALERT_PHONE_JID = (() => {
  const raw = (process.env.ALERT_PHONE ?? DEV_NUMBER).replace(/@.*$/, "").replace(/\D/g, "");
  return raw ? `${raw}@c.us` : "";
})();

const HEALTH_CHECK_INTERVAL_S = parseInt(process.env.HEALTH_CHECK_INTERVAL_S ?? "60");
const PAUSE_TIMEOUT_MIN       = parseInt(process.env.PAUSE_TIMEOUT_MIN ?? "2880");
const END_WORD  = (process.env.END_WORD  ?? "finalizamos seu atendimento!").trim().toLowerCase();
const PAUSE_WORD = (process.env.PAUSE_WORD ?? "oii").trim().toLowerCase();
const INACTIVITY_WARN_MIN  = parseInt(process.env.INACTIVITY_WARN_MIN  ?? "15");
const INACTIVITY_CLOSE_MIN = parseInt(process.env.INACTIVITY_CLOSE_MIN ?? "10");

// Arquivo de configuração persistente (whitelist DEV + números bloqueados)
const CONFIG_FILE = process.env.CONFIG_FILE ?? "./bot_config.json";

// ── Config persistente em JSON ─────────────────────────────────────────────

interface BotConfig {
  dev_whitelist: string[]; // Números liberados no modo DEV via !dev
  blocked: string[];       // Números com bot desativado permanentemente via !botoff
  greeted: string[];       // Números que já receberam a mensagem padrão de primeiro contato
}

let botConfig: BotConfig = { dev_whitelist: [], blocked: [], greeted: [] };

// Mensagem fixa enviada automaticamente no primeiro contato de cada número —
// não passa pela IA. Deixa claro que orçamento/pedido é pelo site, mas que
// dúvidas de tamanho podem ser tiradas por aqui mesmo.
const FIRST_CONTACT_MESSAGE = `Olá! Tudo bem? 😊

Orçamentos, pedidos e demais informações estão disponíveis direto no nosso site: https://berenicepapelaria.com.br/

Enviamos para todo o Brasil!

Se precisar de ajuda pra escolher o tamanho ideal, é só nos contar o que você vai embalar que a gente te ajuda por aqui.`;

// Enviada logo em seguida da mensagem de primeiro contato — ajuda o cliente
// a direcionar o assunto de cara, já que muitos se perdiam sem saber o que
// perguntar pra IA.
const FIRST_CONTACT_MENU = `Podemos ajudar em alguma dessas coisas? Só nos dizer o tópico:

1. Orçamento de sacolas
2. Já sou cliente / Refazer um Pedido
3. Tive problemas no site
4. Dúvidas em relação à arte
5. Rastrear um pedido
6. Calcular frete
7. Prazos
8. Quantidade mínima
9. Outra dúvida`;

function loadConfig(): void {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, "utf-8");
      botConfig = { dev_whitelist: [], blocked: [], greeted: [], ...JSON.parse(raw) };
      console.log(
        `[CONFIG] Carregado: ${botConfig.dev_whitelist.length} na whitelist, ${botConfig.blocked.length} bloqueados, ${botConfig.greeted.length} já contatados`
      );
    }
  } catch (e) {
    console.error("[CONFIG] Erro ao carregar bot_config.json:", e);
  }
}

function saveConfig(): void {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(botConfig, null, 2), "utf-8");
  } catch (e) {
    console.error("[CONFIG] Erro ao salvar bot_config.json:", e);
  }
}

// ── Estado em memória ──────────────────────────────────────────────────────

const pausedPhones = new Set<string>();
const pauseTimers: Record<string, ReturnType<typeof setTimeout>> = {};

const inactivityTimers: Record<string, ReturnType<typeof setTimeout>> = {};
const inactivityStage: Record<string, 1 | 2> = {};

const lastInteraction: Record<string, { text: string; ts: number }> = {};

const messageBuffer: Record<string, string[]> = {};
const debounceTimers: Record<string, ReturnType<typeof setTimeout>> = {};
const DEBOUNCE_MIN_MS = 4000;
const DEBOUNCE_MAX_MS = 8000;

// IDs de mensagens enviadas automaticamente pelo bot.
// Usados para distinguir, em onAnyMessage, o que o bot mandou (ignorar) do
// que o atendente digitou manualmente (processar comandos).
const botSentIds = new Set<string>();

// O wppconnect às vezes dispara onAnyMessage mais de uma vez pra mesma
// mensagem (ex: numa atualização de status/ack) — sem isso, uma mensagem do
// cliente duplicada entraria duas vezes no buffer e geraria duas respostas.
const recentMessageIds = new Set<string>();
const recentMessageIdsQueue: string[] = [];
const RECENT_MESSAGE_IDS_MAX = 500;

function isDuplicateMessage(id: string): boolean {
  // Logo após reescanear o QR, algumas mensagens chegam com id "undefined"
  // (provavelmente eventos de sincronização inicial) — sem essa checagem,
  // a 2ª mensagem seria tratada como duplicata da 1ª e descartada.
  if (!id || id === "undefined") return false;
  if (recentMessageIds.has(id)) return true;
  recentMessageIds.add(id);
  recentMessageIdsQueue.push(id);
  if (recentMessageIdsQueue.length > RECENT_MESSAGE_IDS_MAX) {
    const oldest = recentMessageIdsQueue.shift();
    if (oldest) recentMessageIds.delete(oldest);
  }
  return false;
}

let apiHealthy = true;
let healthCheckStarted = false;

// Cliente wppconnect ativo (null enquanto desconectado)
let client: Whatsapp | null = null;
let starting = false;
let reconnectScheduled = false;

// Incrementada a cada tentativa de conexão. Se um create() pendente resolver
// "atrasado" (depois que outra reconexão já foi agendada/iniciada), a chamada
// original percebe pela geração e descarta o cliente em vez de duplicar sessão.
let startGeneration = 0;

// Único ponto que agenda reconexão — idempotente, evita agendar duas vezes
// quando statusFind e a rejeição de create() disparam para a mesma falha.
function scheduleReconnect(reason: string): void {
  if (reconnectScheduled) return;
  reconnectScheduled = true;
  startGeneration++;
  client = null;
  starting = false;
  console.log(`[BOT] Conexão encerrada (${reason}). Reconectando em 5s...`);
  setTimeout(() => {
    reconnectScheduled = false;
    startBot().catch(console.error);
  }, 5000);
}

// ── Helpers ────────────────────────────────────────────────────────────────

function normalizePhone(jid: string): string {
  return jid.split("@")[0].replace(/\D/g, "");
}

function phoneToJid(phone: string): string {
  return `${phone}@c.us`;
}

// Contatos "@lid" não têm número @c.us válido para reconstrução — WhatsApp
// rejeita envio com "No LID for user" se tentarmos montar o JID a partir do
// telefone puro. Guardamos o JID real (com o sufixo correto) visto na última
// mensagem recebida de cada telefone, para reutilizar em envios proativos
// (encerramento de atendimento, lembretes de inatividade etc.).
const knownJids: Record<string, string> = {};

function rememberJid(jid: string): string {
  const phone = normalizePhone(jid);
  knownJids[phone] = jid;
  return phone;
}

function resolveJid(phone: string): string {
  return knownJids[phone] ?? phoneToJid(phone);
}

// Identifica mídia que o bot não consegue processar (imagem, áudio, vídeo,
// documento, figurinha) — sempre pelo TIPO da mensagem, nunca por body/caption
// estarem vazios. Para tipos de mídia, `body` pode vir preenchido com dado
// técnico (ex: base64) em vez de texto real — tratar isso como "texto do
// cliente" fazia a IA opinar sobre um "arquivo" que não leu de verdade.
// Retorna null se não for mídia (mensagem de texto normal).
function getUnsupportedMediaType(message: Message): string | null {
  switch (message.type) {
    case MessageType.IMAGE:
      return "imagem";
    case MessageType.VIDEO:
      return "vídeo";
    case MessageType.PTT:
      return "áudio";
    case MessageType.AUDIO:
      return "arquivo de áudio";
    case MessageType.DOCUMENT:
      return "documento";
    case MessageType.STICKER:
      return "figurinha";
    default:
      return null;
  }
}

// Mensagem específica por tipo de mídia — mais natural do que sempre citar
// "imagens e áudios" genericamente quando só um dos dois foi enviado.
function unsupportedMediaReply(mediaType: string): string {
  const cantDo: Record<string, string> = {
    "imagem": "ver imagens",
    "vídeo": "assistir vídeos",
    "áudio": "ouvir áudios",
    "arquivo de áudio": "ouvir áudios",
    "documento": "abrir documentos",
    "figurinha": "ver figurinhas",
  };
  const acao = cantDo[mediaType] ?? "processar esse tipo de arquivo";
  return `Por aqui eu ainda não consigo ${acao} 😊 Pode me contar em texto o que você precisa?`;
}

// Só extrai texto de mensagens que não são mídia — para mídia, o corpo nunca
// é tratado como texto do cliente (ver getUnsupportedMediaType acima).
function extractBody(message: Message): string {
  if (getUnsupportedMediaType(message)) return "";
  return (message.body || message.caption || "").trim();
}

function randomDelay(): number {
  return Math.floor(Math.random() * (DEBOUNCE_MAX_MS - DEBOUNCE_MIN_MS + 1)) + DEBOUNCE_MIN_MS;
}

async function sendText(jid: string, text: string): Promise<void> {
  if (!client) {
    console.warn("[sendText] Envio ignorado — cliente desconectado");
    return;
  }
  try {
    const result = await client.sendText(jid, text);
    if (result?.id) {
      botSentIds.add(result.id);
    }
  } catch (err) {
    console.error("[sendText] Falha ao enviar mensagem:", err);
  }
}

async function callMadieApi(
  phone: string,
  message: string
): Promise<{ response: string; escalated: boolean; closed: boolean; approved: boolean } | null> {
  try {
    const res = await axios.post<{ response: string; escalated: boolean; closed: boolean; approved: boolean }>(
      `${API_URL}/chat`,
      { phone, message },
      { timeout: 30000 }
    );
    return res.data;
  } catch (err) {
    if (axios.isAxiosError(err)) {
      if (err.response) {
        console.error(`[API ERROR] ${err.response.status} – ${JSON.stringify(err.response.data)}`);
      } else {
        // Sem resposta HTTP nenhuma — erro de rede/timeout, não um erro da API em si
        console.error(`[API ERROR] Sem resposta (${err.code ?? "?"}) – ${err.message}`);
      }
    } else {
      console.error("[API ERROR]", err);
    }
    return null;
  }
}

// ── Health check ───────────────────────────────────────────────────────────
// Único tipo de alerta enviado para ALERT_PHONE — erro real de aplicação.

async function checkApiHealth(): Promise<void> {
  try {
    await axios.get(`${API_URL}/health`, { timeout: 5000 });
    if (!apiHealthy) {
      apiHealthy = true;
      console.log("[HEALTH] Serviço voltou ao ar");
      if (ALERT_PHONE_JID) {
        await sendText(ALERT_PHONE_JID, "✅ Atendimento automático restaurado.").catch(() => {});
      }
    }
  } catch {
    if (apiHealthy) {
      apiHealthy = false;
      console.error("[HEALTH] Serviço fora do ar");
      if (ALERT_PHONE_JID) {
        await sendText(
          ALERT_PHONE_JID,
          `🚨 Serviço fora do ar. Verifique o servidor em ${API_URL}`
        ).catch(() => {});
      }
    } else {
      console.warn("[HEALTH] Serviço ainda indisponível...");
    }
  }
}

// ── Inatividade do cliente ─────────────────────────────────────────────────

function clearInactivity(phone: string): void {
  if (inactivityTimers[phone]) {
    clearTimeout(inactivityTimers[phone]);
    delete inactivityTimers[phone];
  }
  delete inactivityStage[phone];
}

function scheduleInactivity(jid: string, phone: string): void {
  if (INACTIVITY_WARN_MIN <= 0) return;

  clearInactivity(phone);
  inactivityStage[phone] = 1;

  inactivityTimers[phone] = setTimeout(async () => {
    delete inactivityTimers[phone];
    if (pausedPhones.has(phone)) return;

    if (inactivityStage[phone] === 1) {
      console.log(`[INATIVIDADE] Primeiro aviso para ${phone}`);
      inactivityStage[phone] = 2;

      const result = await callMadieApi(phone, "__inactivity_warn__");
      const msg =
        result?.response?.trim() ||
        "Ei! Ainda estou por aqui caso precise de ajuda. Posso continuar te auxiliando ou, se preferir, posso transferir para um de nossos atendentes. 😊";

      await sendText(jid, msg).catch((e) => console.error("[INATIVIDADE] Erro ao enviar aviso:", e));

      if (pausedPhones.has(phone)) return;

      if (INACTIVITY_CLOSE_MIN > 0) {
        inactivityTimers[phone] = setTimeout(async () => {
          delete inactivityTimers[phone];
          delete inactivityStage[phone];
          if (pausedPhones.has(phone)) return;

          console.log(`[INATIVIDADE] Encerrando contato com ${phone}`);
          const closeResult = await callMadieApi(phone, "__inactivity_close__");
          const closeMsg =
            closeResult?.response?.trim() ||
            "Encerrando nosso contato por ora. Qualquer dúvida é só chamar! Até mais. 👋";

          await sendText(jid, closeMsg).catch((e) =>
            console.error("[INATIVIDADE] Erro ao encerrar:", e)
          );
        }, INACTIVITY_CLOSE_MIN * 60 * 1000);
      }
    }
  }, INACTIVITY_WARN_MIN * 60 * 1000);
}

// ── Escalação ──────────────────────────────────────────────────────────────
// Pausa as respostas automáticas e agenda o auto-retorno — sem enviar
// nenhum aviso para ALERT_PHONE (só erro de aplicação gera alerta).

function pausePhone(phone: string): void {
  pausedPhones.add(phone);
  clearInactivity(phone);

  if (pauseTimers[phone]) clearTimeout(pauseTimers[phone]);

  if (PAUSE_TIMEOUT_MIN > 0) {
    pauseTimers[phone] = setTimeout(() => {
      resumePhone(phone, true);
      console.log(`[ESC] Pausa expirada para ${phone} — encerrado automaticamente`);
    }, PAUSE_TIMEOUT_MIN * 60 * 1000);
  }
}

function resumePhone(phone: string, silent = false): void {
  const jid = resolveJid(phone);
  pausedPhones.delete(phone);

  if (pauseTimers[phone]) {
    clearTimeout(pauseTimers[phone]);
    delete pauseTimers[phone];
  }

  if (!silent) {
    sendText(
      jid,
      "Atendimento encerrado por aqui! Caso precise de mais alguma coisa, é só chamar. Agradecemos a preferência! 😊"
    ).catch((e) => console.error("[resumePhone] Erro ao enviar mensagem de encerramento:", e));
  }
}

// ── Servidor HTTP ──────────────────────────────────────────────────────────

async function resolveValidPhone(numero: string): Promise<string | null> {
  if (!client) return null;

  const candidates = [numero];
  if (/^55\d{2}9\d{8}$/.test(numero)) {
    candidates.push(numero.replace(/^(55\d{2})9(\d{8})$/, "$1$2"));
  }

  for (const candidate of candidates) {
    try {
      const profile = await client.checkNumberStatus(phoneToJid(candidate));
      // Usa o JID canônico devolvido pela API (pode diferir do candidato,
      // ex: ajuste do 9º dígito) em vez de reconstruir a partir do que enviamos.
      if (profile?.numberExists) return profile.id._serialized;
    } catch {
      // Tenta próximo candidato
    }
  }

  return null;
}

function startHttpServer(): void {
  const server = http.createServer(async (req, res) => {
    const sendJson = (status: number, body: object) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "POST" && req.url === "/send-message") {
      let rawBody = "";
      req.on("data", (chunk) => (rawBody += chunk));
      req.on("end", async () => {
        try {
          const { numero, mensagem } = JSON.parse(rawBody) as {
            numero?: string;
            mensagem?: string;
          };

          if (!numero || !mensagem) {
            return sendJson(400, {
              status: "error",
              message: "Campos 'numero' e 'mensagem' são obrigatórios.",
            });
          }

          if (!client) {
            return sendJson(503, { status: "error", message: "WhatsApp ainda não conectado." });
          }

          const cleanNumber = String(numero).replace(/\D/g, "");
          const destino = await resolveValidPhone(cleanNumber);

          if (!destino) {
            console.warn(`[HTTP] Número inválido no WhatsApp: ${numero}`);
            return sendJson(404, {
              status: "error",
              message: "Número não encontrado no WhatsApp.",
            });
          }

          await sendText(destino, mensagem);
          console.log(`[HTTP] Mensagem enviada para ${destino}`);

          axios
            .post(`${API_URL}/notify`, { phone: cleanNumber, mensagem })
            .catch((e) => console.warn("[HTTP] Falha ao registrar no histórico:", e.message));

          return sendJson(200, { status: "success", message: "Mensagem enviada!", destino });
        } catch (err) {
          console.error("[HTTP] Erro ao processar /send-message:", err);
          return sendJson(500, { status: "error", message: "Erro interno ao enviar mensagem." });
        }
      });
      return;
    }

    sendJson(404, { status: "error", message: "Rota não encontrada." });
  });

  server.listen(HTTP_PORT, () => {
    console.log(`[HTTP] Servidor rodando na porta ${HTTP_PORT}`);
  });
}

// ── Handlers de mensagem ────────────────────────────────────────────────────
// onMessage (wppconnect) só dispara para mensagens recebidas — nunca para o
// que o próprio bot envia, então não precisa de filtro de eco aqui.

// Identifica a conversa (o cliente), não quem enviou a mensagem especificamente.
// `from` costuma ser quem enviou (pode ser o próprio número do bot/atendente
// quando fromMe é true) — `chatId` é o identificador da conversa em si, o
// mesmo dos dois lados independente de quem mandou. Usar `from` no lugar de
// `chatId` pra mensagens do atendente (fromMe) faz o bot tentar pausar o
// número errado (o próprio, não o do cliente).
function getChatJid(message: Message): string {
  const chatId = message.chatId;
  if (typeof chatId === "string") return chatId;
  if (chatId && typeof chatId === "object" && "_serialized" in chatId) {
    return (chatId as { _serialized: string })._serialized;
  }
  return message.from ?? "";
}

function shouldIgnore(message: Message): boolean {
  if (message.isGroupMsg || message.broadcast) return true;
  const jid = getChatJid(message);
  // @lid é um identificador de privacidade que o WhatsApp usa cada vez mais
  // no lugar do número real — precisa ser aceito, senão a mensagem some
  // silenciosamente sem log nenhum.
  if (!jid.endsWith("@c.us") && !jid.endsWith("@lid")) return true;
  return false;
}

async function handleCustomerMessage(message: Message): Promise<void> {
  if (shouldIgnore(message)) return;

  const jid = getChatJid(message);
  const unsupportedMedia = getUnsupportedMediaType(message);
  const body = extractBody(message);
  if (!body && !unsupportedMedia) return;

  const phone = rememberJid(jid);

  // Bloqueado permanentemente via !botoff — ignora silenciosamente
  if (botConfig.blocked.includes(phone)) {
    console.log(`[BLOCKED] Mensagem ignorada de ${phone} — bot desativado permanentemente`);
    return;
  }

  // !dev — adiciona número à whitelist do modo DEV (só funciona quando MODE=DEV)
  if (MODE === "DEV" && body.toLowerCase().trim() === "!dev") {
    if (!botConfig.dev_whitelist.includes(phone)) {
      botConfig.dev_whitelist.push(phone);
      saveConfig();
      console.log(`[DEV] Número ${phone} adicionado à whitelist`);
    }
    await sendText(jid, "✅ Seu número foi liberado no modo de testes!").catch(() => {});
    return;
  }

  // Filtro DEV: aceita DEV_NUMBER (env) OU números na whitelist do JSON
  if (MODE === "DEV" && phone !== DEV_NUMBER && !botConfig.dev_whitelist.includes(phone)) {
    console.log(`[DEV] Ignorando número não autorizado: ${phone}`);
    return;
  }

  // Atendente já assumiu essa conversa (ex: mandou um Oii antes mesmo da
  // cliente escrever) — nunca manda mensagem automática por cima, nem a de
  // primeiro contato.
  if (pausedPhones.has(phone)) {
    console.log(`[ESC] Mensagem ignorada de ${phone} — em atendimento humano`);
    return;
  }

  // Primeiro contato: manda a mensagem padrão direto, sem passar pela IA.
  // As próximas mensagens desse número seguem o fluxo normal (com IA).
  if (!botConfig.greeted.includes(phone)) {
    botConfig.greeted.push(phone);
    saveConfig();
    console.log(`[MSG] ${phone}: <primeiro contato — mensagem padrão enviada>`);
    await sendText(jid, FIRST_CONTACT_MESSAGE).catch(() => {});
    await sendText(jid, FIRST_CONTACT_MENU).catch(() => {});
    // Registra as duas mensagens no histórico da IA — sem isso, quando o
    // cliente responder só com o número do tópico (ex: "1"), a IA não teria
    // contexto nenhum sobre o que esse número significa.
    axios
      .post(`${API_URL}/notify`, { phone, mensagem: `${FIRST_CONTACT_MESSAGE}\n\n${FIRST_CONTACT_MENU}` })
      .catch((e) => console.warn("[MSG] Falha ao registrar primeiro contato no histórico:", e.message));
    return;
  }

  // Protege contra duplicata exata (mesmo texto em menos de 1s)
  const now = Date.now();
  const lastEntry = lastInteraction[phone];
  if (lastEntry && lastEntry.text === body && now - lastEntry.ts < 1000) {
    console.log(`[COOLDOWN] Duplicata ignorada de ${phone}`);
    return;
  }
  lastInteraction[phone] = { text: body, ts: now };

  // Cliente respondeu — cancela qualquer timer de inatividade ativo
  clearInactivity(phone);

  // Mídia sem texto (imagem/áudio/vídeo/documento/figurinha) — o bot não lê
  // esse conteúdo. Avisa direto, sem passar pela IA nem pelo buffer.
  if (unsupportedMedia) {
    console.log(`[MSG] ${phone}: <${unsupportedMedia} sem legenda>`);
    await sendText(jid, unsupportedMediaReply(unsupportedMedia)).catch(() => {});
    return;
  }

  // ── Buffer + debounce ────────────────────────────────────────────────────
  // Acumula mensagens e aguarda o delay antes de chamar a IA.
  // Novas mensagens dentro do intervalo reiniciam o timer e agrupam tudo.
  if (!messageBuffer[phone]) messageBuffer[phone] = [];
  messageBuffer[phone].push(body);
  console.log(`[MSG] ${phone}: ${body} (buffered — ${messageBuffer[phone].length} msg(s))`);

  if (debounceTimers[phone]) clearTimeout(debounceTimers[phone]);

  debounceTimers[phone] = setTimeout(async () => {
    delete debounceTimers[phone];

    const buffered = messageBuffer[phone] ?? [];
    delete messageBuffer[phone];

    const combined = buffered.join("\n");
    if (!combined.trim()) return;

    if (buffered.length > 1) {
      console.log(`[MSG] ${phone}: processando ${buffered.length} mensagens agrupadas`);
    }

    const result = await callMadieApi(phone, combined);

    // O atendente pode ter assumido a conversa (PAUSE_WORD) enquanto a IA
    // ainda gerava essa resposta — nesse caso a resposta chegou atrasada e
    // não deve mais ser enviada por cima do atendente.
    if (pausedPhones.has(phone)) {
      console.log(`[BOT] Resposta da IA descartada para ${phone} — atendente assumiu enquanto gerava`);
      return;
    }

    if (!result) {
      await sendText(jid, "Ops, tive um problema técnico. Tente novamente em instantes! 😅").catch(
        () => {}
      );
      return;
    }

    const { response, escalated, closed } = result;

    if (!response.trim()) {
      console.warn(`[BOT] Resposta vazia da API para ${phone} — envio ignorado`);
      return;
    }

    await sendText(jid, response);

    if (escalated) {
      pausePhone(phone);
      console.log(`[ESC] ${phone} escalado para atendimento humano`);
    } else if (closed) {
      // Cliente se despediu — cancela inatividade e não agenda novos lembretes
      clearInactivity(phone);
      console.log(`[BOT] Conversa encerrada naturalmente com ${phone}`);
    } else {
      scheduleInactivity(jid, phone);
    }
  }, randomDelay());
}

async function handleAttendantMessage(message: Message): Promise<void> {
  if (shouldIgnore(message)) return;

  // Eco de mensagem automática do bot — ignorar
  if (botSentIds.has(message.id)) {
    botSentIds.delete(message.id);
    return;
  }

  const body = extractBody(message);
  if (!body) return;

  const phone = rememberJid(getChatJid(message));
  const bodyLower = body.toLowerCase().trim();

  // !botoff — desativa o bot permanentemente para este número
  if (bodyLower === "!botoff") {
    if (!botConfig.blocked.includes(phone)) {
      botConfig.blocked.push(phone);
      saveConfig();
    }
    pausedPhones.delete(phone);
    if (pauseTimers[phone]) { clearTimeout(pauseTimers[phone]); delete pauseTimers[phone]; }
    clearInactivity(phone);
    console.log(`[BLOCKED] Bot desativado permanentemente para ${phone} pelo atendente`);
    return;
  }

  if (!pausedPhones.has(phone)) {
    // Bot ativo — atendente pode pausar com PAUSE_WORD
    if (bodyLower.startsWith(PAUSE_WORD)) {
      pausePhone(phone);
      console.log(`[ESC] Bot pausado manualmente para ${phone} pelo atendente`);
    }
    return;
  }

  // Bot pausado — atendente encerra com END_WORD
  if (bodyLower.startsWith(END_WORD)) {
    resumePhone(phone);
    console.log(`[ESC] Atendimento encerrado para ${phone} pelo atendente`);
  }
}

// ── Bot principal (wppconnect) ───────────────────────────────────────────────

async function startBot(): Promise<void> {
  if (starting || client) return;
  starting = true;
  const myGeneration = ++startGeneration;

  // Durante o handshake inicial (antes de create() resolver), o wppconnect
  // dispara vários status intermediários que soam como falha (ex:
  // "disconnectedMobile" antes do primeiro pareamento) mas são normais.
  // Só tratamos status como queda real depois de já termos conectado uma vez.
  let connectedThisAttempt = false;

  try {
    const newClient = await wppconnect.create({
      session: SESSION_NAME,
      folderNameToken: AUTH_DIR,
      // Sem isso, o wppconnect usa o Chrome instalado na máquina (se achar um)
      // em vez do Chromium do próprio Puppeteer — e o Chrome "de verdade" pode
      // ignorar headless dependendo de política/perfil, abrindo janela visível.
      useChrome: false,
      // Evita tentar travar numa versão específica do WhatsApp Web que não
      // está no catálogo do wppconnect (gera o aviso inofensivo mas confuso
      // "Version not available... using latest as fallback"). Deixando em
      // branco, ele carrega direto a versão que o WhatsApp Web já serve.
      whatsappVersion: "",
      logQR: false,
      autoClose: 0,
      logger: wppconnectLogger,
      // Puppeteer >= 23.2 troca o modo headless padrão para o novo, que tem
      // um bug confirmado (fechado como "não vamos corrigir" pelos
      // mantenedores) deixando conexão/recebimento de mensagem mais lentos
      // no Windows: https://github.com/puppeteer/puppeteer/issues/13145
      // "shell" força o binário headless antigo, sem esse problema.
      puppeteerOptions: {
        headless: "shell",
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      },
      catchQR: (_base64Qr, asciiQR) => {
        console.log("\n[BOT] Escaneie o QR code abaixo com o WhatsApp:\n");
        console.log(asciiQR);
      },
      statusFind: (status) => {
        console.log(`[BOT] Status da sessão: ${status}`);
        if (!connectedThisAttempt) return;

        const terminalFailures = ["browserClose", "disconnectedMobile", "serverClose", "qrReadError", "autocloseCalled"];
        if (terminalFailures.includes(status)) {
          scheduleReconnect(status);
        }
      },
    });

    // Uma reconexão já foi agendada/iniciada enquanto esse create() estava
    // pendente (ex: statusFind disparou antes dele resolver) — descarta esse
    // cliente "atrasado" em vez de manter duas sessões abertas.
    if (myGeneration !== startGeneration) {
      newClient.close().catch(() => {});
      return;
    }

    client = newClient;
    connectedThisAttempt = true;

    client.onStateChange((state) => {
      console.log(`[BOT] Estado da conexão: ${state}`);
      if (state === SocketState.CONFLICT) {
        console.log("[BOT] Conflito de sessão (outra sessão aberta).");
        client?.close().catch(() => {});
        scheduleReconnect("CONFLICT");
      }
    });

    // onMessage some vezes não dispara pra mensagens de cliente (testado em
    // produção — unificar em onAnyMessage fez o bot parar de receber
    // mensagens por completo). Volta a usar os dois listeners separados;
    // isDuplicateMessage cobre o caso de qualquer um dos dois disparar mais
    // de uma vez para o mesmo id.
    client.onMessage(async (message) => {
      if (isDuplicateMessage(String(message.id))) return;
      await handleCustomerMessage(message).catch((e) => console.error("[onMessage]", e));
    });

    client.onAnyMessage(async (message) => {
      if (!message.fromMe) return;
      if (isDuplicateMessage(String(message.id))) return;
      await handleAttendantMessage(message).catch((e) => console.error("[onAnyMessage]", e));
    });

    starting = false;
    console.log("[BOT] wppBereIa conectado ao WhatsApp! (wppconnect)");
    console.log(`[BOT] Modo: ${MODE} | API: ${API_URL}`);
    console.log(
      `[BOT] Health check a cada ${HEALTH_CHECK_INTERVAL_S}s | Alerta de erro para: ${ALERT_PHONE_JID || "(não configurado)"}`
    );
    console.log(`[BOT] Palavra para pausar bot manualmente: "${PAUSE_WORD}"`);
    console.log(`[BOT] Palavra para encerrar atendimento: "${END_WORD}"`);
    console.log(
      `[BOT] Inatividade: aviso em ${INACTIVITY_WARN_MIN}min, encerramento em +${INACTIVITY_CLOSE_MIN}min`
    );

    if (!healthCheckStarted) {
      healthCheckStarted = true;
      checkApiHealth();
      setInterval(() => checkApiHealth(), HEALTH_CHECK_INTERVAL_S * 1000);
    }
  } catch (err) {
    if (myGeneration !== startGeneration) return; // já tratado por outra via
    console.error("[BOT] Erro ao iniciar conexão:", err);
    scheduleReconnect("erro na inicialização");
  }
}

// ── Entrypoint ─────────────────────────────────────────────────────────────

process.on("unhandledRejection", (reason) => {
  console.error("[UNHANDLED REJECTION] Erro não tratado — processo mantido:", reason);
});

process.on("uncaughtException", (err) => {
  console.error("[UNCAUGHT EXCEPTION] Erro não tratado — processo mantido:", err);
});

loadConfig();
startHttpServer();
startBot().catch(console.error);
