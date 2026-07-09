import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  isJidGroup,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  type WAMessage,
} from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import { Boom } from "@hapi/boom";
import * as http from "http";
import * as fs from "fs";
import axios from "axios";
import dotenv from "dotenv";
import pino from "pino";

dotenv.config();

// ── Silencia ruído do libsignal ──────────────────────────────────────────────
// A lib libsignal (usada internamente pelo Baileys) grava direto no console
// via console.warn/error/info, ignorando o logger "silent" passado ao socket.
// Essas mensagens (Bad MAC, "Closing session", etc.) são normais durante
// renegociação de sessão de criptografia — o Baileys se recupera sozinho,
// então só escondemos o ruído sem esconder erros nossos (que usam prefixo [X]).
const LIBSIGNAL_NOISE = [
  "Closing open session in favor of incoming prekey bundle",
  "Failed to decrypt message with any known session",
  "Session error:",
  "Decrypted message with closed session.",
  "Closing session:",
];

for (const method of ["warn", "error", "info"] as const) {
  const original = console[method].bind(console);
  console[method] = (...args: unknown[]) => {
    const first = typeof args[0] === "string" ? args[0] : "";
    if (LIBSIGNAL_NOISE.some((pattern) => first.startsWith(pattern))) return;
    original(...args);
  };
}

// ── Configurações ──────────────────────────────────────────────────────────

const API_URL  = process.env.API_URL ?? "http://localhost:9000";
const HTTP_PORT = parseInt(process.env.HTTP_PORT ?? "4000");
const AUTH_DIR  = process.env.AUTH_DIR ?? "./wpp_auth";
const MODE      = process.env.MODE ?? "DEV";
const DEV_NUMBER = process.env.DEV_NUMBER?.replace(/\D/g, "") ?? "";

// Número que recebe alertas — aceita com ou sem sufixo (@c.us/@s.whatsapp.net)
const ALERT_PHONE_JID = (() => {
  const raw = (process.env.ALERT_PHONE ?? DEV_NUMBER).replace(/@.*$/, "").replace(/\D/g, "");
  return raw ? `${raw}@s.whatsapp.net` : "";
})();

const HEALTH_CHECK_INTERVAL_S = parseInt(process.env.HEALTH_CHECK_INTERVAL_S ?? "60");
const PAUSE_TIMEOUT_MIN       = parseInt(process.env.PAUSE_TIMEOUT_MIN ?? "2880");
const ESCALATION_REMINDER_MIN = parseInt(process.env.ESCALATION_REMINDER_MIN ?? "45");
const END_WORD  = (process.env.END_WORD  ?? "finalizamos seu atendimento!").toLowerCase();
const PAUSE_WORD = (process.env.PAUSE_WORD ?? "oii").toLowerCase();
const INACTIVITY_WARN_MIN  = parseInt(process.env.INACTIVITY_WARN_MIN  ?? "15");
const INACTIVITY_CLOSE_MIN = parseInt(process.env.INACTIVITY_CLOSE_MIN ?? "10");

// Arquivo de configuração persistente (whitelist DEV + números bloqueados)
const CONFIG_FILE = process.env.CONFIG_FILE ?? "./bot_config.json";

// ── Config persistente em JSON ─────────────────────────────────────────────

interface BotConfig {
  dev_whitelist: string[]; // Números liberados no modo DEV via !dev
  blocked: string[];       // Números com bot desativado permanentemente via !botoff
}

let botConfig: BotConfig = { dev_whitelist: [], blocked: [] };

function loadConfig(): void {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, "utf-8");
      botConfig = { dev_whitelist: [], blocked: [], ...JSON.parse(raw) };
      console.log(
        `[CONFIG] Carregado: ${botConfig.dev_whitelist.length} na whitelist, ${botConfig.blocked.length} bloqueados`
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

// ── Tipo do socket ─────────────────────────────────────────────────────────

type WASocket = ReturnType<typeof makeWASocket>;

// ── Estado em memória ──────────────────────────────────────────────────────

const pausedPhones = new Set<string>();
const pauseTimers: Record<string, ReturnType<typeof setTimeout>> = {};

const escalationTime: Record<string, number> = {};
const reminderSent = new Set<string>();
let consolidatedReminderTimer: ReturnType<typeof setTimeout> | null = null;

const inactivityTimers: Record<string, ReturnType<typeof setTimeout>> = {};
const inactivityStage: Record<string, 1 | 2> = {};

const lastInteraction: Record<string, { text: string; ts: number }> = {};

const messageBuffer: Record<string, string[]> = {};
const debounceTimers: Record<string, ReturnType<typeof setTimeout>> = {};
const DEBOUNCE_MIN_MS = 5000;
const DEBOUNCE_MAX_MS = 10000;

// IDs de mensagens enviadas automaticamente pelo bot.
// Usados para ignorar o eco que o Baileys dispara via messages.upsert
// quando a gente mesmo envia uma mensagem (fromMe: true).
const botSentIds = new Set<string>();

let apiHealthy = true;
let healthCheckStarted = false;

// Socket ativo (null enquanto desconectado)
let sock: WASocket | null = null;

// ── Helpers ────────────────────────────────────────────────────────────────

function normalizePhone(jid: string): string {
  // "5527999999999:12@s.whatsapp.net" → "5527999999999"
  // "68122593738785@lid"             → "68122593738785"
  const user = jid.split("@")[0].split(":")[0];
  return user.replace(/\D/g, "");
}

function phoneToJid(phone: string): string {
  return `${phone}@s.whatsapp.net`;
}

function extractBody(msg: WAMessage): string {
  return (
    msg.message?.conversation ??
    msg.message?.extendedTextMessage?.text ??
    msg.message?.imageMessage?.caption ??
    msg.message?.videoMessage?.caption ??
    msg.message?.buttonsResponseMessage?.selectedButtonId ??
    msg.message?.listResponseMessage?.singleSelectReply?.selectedRowId ??
    ""
  );
}

// Identifica mídia sem texto que o bot não consegue processar (imagem, áudio,
// vídeo, documento, figurinha). Retorna null se não for o caso.
function getUnsupportedMediaType(msg: WAMessage): string | null {
  const m = msg.message;
  if (!m) return null;
  if (m.imageMessage && !m.imageMessage.caption) return "imagem";
  if (m.videoMessage && !m.videoMessage.caption) return "vídeo";
  if (m.audioMessage) return m.audioMessage.ptt ? "áudio" : "arquivo de áudio";
  if (m.documentMessage) return "documento";
  if (m.stickerMessage) return "figurinha";
  return null;
}

function randomDelay(): number {
  return Math.floor(Math.random() * (DEBOUNCE_MAX_MS - DEBOUNCE_MIN_MS + 1)) + DEBOUNCE_MIN_MS;
}

async function sendText(jid: string, text: string): Promise<void> {
  if (!sock) {
    console.warn("[sendText] Envio ignorado — socket desconectado");
    return;
  }
  try {
    const result = await sock.sendMessage(jid, { text });
    if (result?.key?.id) {
      botSentIds.add(result.key.id);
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

function scheduleConsolidatedReminder(): void {
  if (!ALERT_PHONE_JID || ESCALATION_REMINDER_MIN <= 0) return;
  if (consolidatedReminderTimer !== null) return;

  consolidatedReminderTimer = setTimeout(async () => {
    consolidatedReminderTimer = null;

    const pending = [...pausedPhones].filter((p) => !reminderSent.has(p));
    if (pending.length === 0) return;

    pending.forEach((p) => reminderSent.add(p));
    console.warn(`[ESC] Lembrete consolidado — ${pending.length} cliente(s) pendente(s)`);

    const lines = pending.map((p) => `• +${p}`).join("\n");
    const msg =
      pending.length === 1
        ? `Tem 1 cliente aguardando há mais de ${ESCALATION_REMINDER_MIN} minutos.\n\n${lines}`
        : `Tem ${pending.length} clientes aguardando há mais de ${ESCALATION_REMINDER_MIN} minutos.\n\n${lines}`;

    await sendText(ALERT_PHONE_JID, msg).catch((e) => console.error("[ESC] Erro no lembrete:", e));
  }, ESCALATION_REMINDER_MIN * 60 * 1000);
}

function pausePhone(phone: string): void {
  pausedPhones.add(phone);
  escalationTime[phone] = Date.now();
  reminderSent.delete(phone);
  clearInactivity(phone);

  if (pauseTimers[phone]) clearTimeout(pauseTimers[phone]);

  if (PAUSE_TIMEOUT_MIN > 0) {
    pauseTimers[phone] = setTimeout(() => {
      resumePhone(phone, true);
      console.log(`[ESC] Pausa expirada para ${phone} — encerrado automaticamente`);
    }, PAUSE_TIMEOUT_MIN * 60 * 1000);
  }

  scheduleConsolidatedReminder();
}

function resumePhone(phone: string, silent = false): void {
  const jid = phoneToJid(phone);
  pausedPhones.delete(phone);
  reminderSent.delete(phone);
  delete escalationTime[phone];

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
  if (!sock) return null;

  const candidates = [numero];
  if (/^55\d{2}9\d{8}$/.test(numero)) {
    candidates.push(numero.replace(/^(55\d{2})9(\d{8})$/, "$1$2"));
  }

  for (const candidate of candidates) {
    try {
      const [result] = await sock.onWhatsApp(candidate);
      if (result?.exists) return result.jid;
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

          if (!sock) {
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

// ── Handler de mensagens ───────────────────────────────────────────────────

async function handleMessage(msg: WAMessage): Promise<void> {
  const jid = msg.key.remoteJid ?? "";
  if (!jid) return;
  if (isJidGroup(jid) || jid.includes("broadcast")) return;
  if (!jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@c.us") && !jid.endsWith("@lid")) return;
  if (!msg.message) return;

  const fromMe = msg.key.fromMe ?? false;
  const body   = extractBody(msg).trim();
  const unsupportedMedia = !body ? getUnsupportedMediaType(msg) : null;
  if (!body && !unsupportedMedia) return;

  const phone = normalizePhone(jid);

  // ── Mensagens enviadas (atendente ou bot) ────────────────────────────────
  if (fromMe) {
    // Eco de mensagem automática do bot — ignorar
    if (botSentIds.has(msg.key.id ?? "")) {
      botSentIds.delete(msg.key.id!);
      return;
    }

    // Mensagem digitada manualmente pelo atendente no WhatsApp
    const bodyLower = body.toLowerCase().trim();

    // !botoff — desativa o bot permanentemente para este número
    if (bodyLower === "!botoff") {
      if (!botConfig.blocked.includes(phone)) {
        botConfig.blocked.push(phone);
        saveConfig();
      }
      pausedPhones.delete(phone);
      reminderSent.delete(phone);
      delete escalationTime[phone];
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
    } else {
      // Atendente está respondendo — remove do lembrete pendente
      reminderSent.add(phone);
    }
    return;
  }

  // ── Mensagem recebida do cliente ─────────────────────────────────────────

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

  if (pausedPhones.has(phone)) {
    console.log(`[ESC] Mensagem ignorada de ${phone} — em atendimento humano`);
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
    await sendText(
      jid,
      "Por aqui eu ainda não consigo ler imagens nem ouvir áudios 😊 Pode me contar em texto o que você precisa?"
    ).catch(() => {});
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

    if (!result) {
      await sendText(jid, "Ops, tive um problema técnico. Tente novamente em instantes! 😅").catch(
        () => {}
      );
      return;
    }

    const { response, escalated, closed, approved } = result;

    if (!response.trim()) {
      console.warn(`[BOT] Resposta vazia da API para ${phone} — envio ignorado`);
      return;
    }

    await sendText(jid, response);

    if (approved && ALERT_PHONE_JID) {
      await sendText(
        ALERT_PHONE_JID,
        `✅ Cliente aprovou!\n\n📱 +${phone}\n💬 _${combined}_`
      ).catch(() => {});
      console.log(`[APROVADO] Alerta enviado para ${phone}`);
    }

    if (escalated) {
      pausePhone(phone);
      console.log(`[ESC] ${phone} escalado para atendimento humano`);

      if (ALERT_PHONE_JID) {
        await sendText(
          ALERT_PHONE_JID,
          `Novo cliente aguardando atendimento.\n\n📱 +${phone}\n💬 _${combined}_\n\nPara encerrar o atendimento e retomar o automático, envie *${END_WORD}* na conversa.`
        ).catch(() => {});
      }
    } else if (closed) {
      // Cliente se despediu — cancela inatividade e não agenda novos lembretes
      clearInactivity(phone);
      console.log(`[BOT] Conversa encerrada naturalmente com ${phone}`);
    } else {
      scheduleInactivity(jid, phone);
    }
  }, randomDelay());
}

// ── Bot principal (Baileys) ────────────────────────────────────────────────

async function startBot(): Promise<void> {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();
  const logger = pino({ level: "silent" });

  sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    logger,
    browser: ["Bere IA", "Chrome", "10.0"],
    markOnlineOnConnect: false,
    shouldIgnoreJid: (jid) => isJidGroup(jid) || jid.includes("broadcast"),
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log("\n[BOT] Escaneie o QR code abaixo com o WhatsApp:\n");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "close") {
      const reason = (lastDisconnect?.error as Boom)?.output?.statusCode;

      if (reason === DisconnectReason.loggedOut) {
        console.log(
          "[BOT] Sessão encerrada (logout). Delete a pasta de auth e escaneie o QR novamente."
        );
        sock = null;
        return;
      }

      console.log(`[BOT] Conexão encerrada (código: ${reason}). Reconectando em 5s...`);
      sock = null;
      setTimeout(() => startBot().catch(console.error), 5000);
    }

    if (connection === "open") {
      console.log("[BOT] wppBereIa conectado ao WhatsApp! (Baileys)");
      console.log(`[BOT] Modo: ${MODE} | API: ${API_URL}`);
      console.log(
        `[BOT] Health check a cada ${HEALTH_CHECK_INTERVAL_S}s | Alerta para: ${ALERT_PHONE_JID || "(não configurado)"}`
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
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      await handleMessage(msg).catch((e) => console.error("[messages.upsert]", e));
    }
  });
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