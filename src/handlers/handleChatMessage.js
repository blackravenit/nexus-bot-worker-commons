// =============================================================================
// handlers/handleChatMessage.js - Config-driven Nexus chat callback entry point
//
// handleChatMessage(request, env, ctx, config) -> Promise<Response>
//
// This is the main exported function. Per-bot workers import this and wire
// it to POST /api/internal/chat-message. The bot-specific behavior (persona,
// tools, commands, trigger matching) is expressed entirely through the config
// object. See SPEC.md for the full config schema.
//
// Pipeline (in order):
//   1. Read raw body.
//   2. Verify HMAC (verifyNexusSignature). Reject 401 on failure.
//   3. Parse JSON payload. Reject 400 on failure.
//   4. Validate required fields (user_id, body, channel_slug). Reject 400.
//   5. Strip @mention tokens to produce userText. Reject 400 if empty.
//   6. !cmd dispatch (BEFORE the ambient gate).
//      Build foundation handlers (remember/forget/facts/clear/status) per-request
//      so they close over env + userId. Merge with config.commands. Dispatch
//      matching verb and return 200. Unknown !cmd falls through to LLM.
//   7. Ambient gate. If trigger_type="ambient" and config.triggers.ambient
//      returns false, return 200 { skipped: true }.
//   8. Return 202 immediately and push the LLM pipeline into ctx.waitUntil.
//      (Nexus aborts the inbound request at 8s; the tool loop takes 30+ seconds.)
//
// Hard rules:
//   - No module-level I/O. All fetch/crypto/Response calls are inside functions.
//   - Tool handler signature is (input, env, ctx). Always.
//   - No em dashes or en dashes.
//   - ES modules only.
// =============================================================================

import { verifyNexusSignature } from "../lib/callbackSign.js";
import { parseCommand } from "../lib/commandParser.js";
import { loadHistory, appendHistory } from "../lib/history.js";
import { buildFactsBlock } from "../lib/memory.js";
import { persistTurnPair, resolveEntity, getEntityContext, assertFact } from "../lib/memoryService.js";
import { buildMemoryRecallBlock } from "../lib/memoryRecallBlock.js";
import { resolveContextBudget, applyHistoryBudget, fitNewestLines } from "../lib/contextBudget.js";
import { buildHistoryFoldBlock, clearFolds } from "../lib/historyFold.js";
import { buildMemoryCommandHandlers } from "./memoryCommands.js";
import { callAnthropicWithTools, callAnthropic } from "../lib/anthropic.js";
import { postToNexus, sendTyping, fetchChannelMessages, fetchThreadMessages } from "../lib/nexus.js";
import { postApprovalCard } from "../lib/hitl.js";
import { withProvenance } from "../lib/provenanceContext.js";
import { bangReport } from "../lib/embedCard.js";
import { reportFleetError } from "../lib/fleetError.js";
import { buildAttachmentContentBlocks, buildBlock } from "../lib/attachments.js";
import { transcodeToJpeg } from "../lib/imageTranscode.js";
import { phoenixToday } from "../lib/format.js";
import { buildActionBreadcrumb } from "../lib/actionTrace.js";
import { applyRelayToolPolicy, relayModeSystemNote, mirrorRelayReply } from "../lib/fleetRelay.js";
import { isFleetViewSource, deliverFleetViewReply, fleetViewSurfaceNote } from "../lib/fleetviewDelivery.js";
import { injectFleetviewReport, shouldInjectFleetviewReport, FLEETVIEW_REPORT_PROMPT } from "../lib/fleetviewReport.js";
import { injectBotsPageRead, BOTS_PAGE_READ_PROMPT } from "../lib/botsPageRead.js";
import {
  isSpokenRequest, pickTurnModel, pickMaxTokens, raceRecallBudget, laneTimings,
  SPOKEN_ADDENDUM, SPOKEN_TOOL_BUDGET, SPOKEN_RECALL_BUDGET_MS, FLEETVIEW_RECALL_BUDGET_MS, raceTypedRecall,
} from "../lib/spokenLane.js";

// Detect GIF-only messages so bots receive "[GIF image: <url>]" instead of
// a bare CDN URL they cannot interpret.
// A model call on a media turn used to be blamed on the media unconditionally,
// so ANY unrelated failure (a cache-breakpoint 400, a gateway flake, an auth
// error) made the bot tell the user their image was unreadable and to re-post
// it, while the real error was only console.warn-ed and never raised. Brian
// caught this 2026-09-24 when Jacob told a prospect their referral screenshot
// errored on read. Only an error that actually names an image or document
// block earns the text-only retry; everything else rethrows so the turn
// reports a real failure instead of libelling the attachment.
const MEDIA_REJECTION_RE = /\b(image|images|document|documents|media|attachment)\b/i;

/**
 * True when the model call failed BECAUSE of an attached image or document,
 * rather than for an unrelated reason on a turn that happened to carry one.
 * @param {Error} err - the error thrown by the model call
 * @returns {boolean}
 */
export function isMediaRejection(err) {
  const msg = String(err && err.message ? err.message : err || "");
  // Anthropic reports a malformed or oversized block as a 4xx. A 5xx, a
  // timeout or a gateway failure is never the attachment's fault, whatever
  // words the body happens to contain.
  if (!/API error 4\d\d/.test(msg)) return false;
  return MEDIA_REJECTION_RE.test(msg);
}
const GIF_URL_RE = /^https:\/\/(?:media\d*|i)\.giphy\.com\/|^https:\/\/media\.tenor\.com\//i;

// Re-arm the "<bot> is typing..." indicator on a fixed clock for the whole
// turn. The Nexus ChatRoom DO expires a bot typing entry after 90s
// (BOT_TYPING_EXPIRY_MS), and the only other re-arm point is the
// onTurnStart hook, which fires per Anthropic POST, so a single slow
// iteration (long model call plus a stack of tool executions: CRM writes,
// vision, API retries) blows past 90s and the indicator vanishes while the
// bot is still working, which reads as "the bot is broken" (Brian,
// 2026-08-13, Jacob in #sales). 45s gives 2x margin under the DO's TTL and
// also restores the entry within one beat if the ChatRoom DO hibernates
// mid-turn and drops its in-memory typing map.
const TYPING_HEARTBEAT_MS = 45_000;

/**
 * Hand a chat-message job to the bot's LlmRoom Durable Object so the LLM
 * tool loop runs outside the calling worker's 30s waitUntil ceiling. Falls
 * back to inline withProvenance + runLlmPipeline when the DO binding is
 * absent (legacy bots that haven't migrated yet).
 *
 * @param {object} env - worker bindings (DO binding read via config.llmRoomBinding)
 * @param {string} historyKey - "nexus:<user_id>", used as DO instance name suffix
 * @param {object} job - serializable payload (no functions); pipeline args + provenance
 * @param {object} config - bot config (NOT serialized; the DO subclass imports it itself)
 * @returns {Promise<void>}
 */
async function dispatchLlmJob(env, historyKey, job, config) {
  const bindingName = config.llmRoomBinding || "LLM_ROOM";
  const ns = env[bindingName];

  // Only a SPOKEN FleetView turn skips the Durable Object and runs inline.
  //
  // The DO exists to escape the ~30s waitUntil ceiling for long tool loops, and
  // it pays for that with an alarm hop: roughly a second of queue wait before
  // the pipeline starts, which is a second of silence on a spoken answer.
  // Spoken questions are short, so they take the inline path. A typed FleetView
  // turn (a report, a research ask) routinely runs past 30 s and was being cut
  // off with no reply at all (Jacob 2026-10-24: report filed, reply cancelled),
  // so it goes through the DO like a Nexus turn.
  if (isFleetViewSource(job.source) && job.spoken && ns && typeof ns.idFromName === "function") {
    try {
      await withProvenance(job.provenance || "mention-reply", () =>
        runLlmPipeline({ env, ...job, config })
      );
    } catch (err) {
      console.error("[handleChatMessage] fleetview inline pipeline error:", err?.message);
    }
    return;
  }

  if (!ns || typeof ns.idFromName !== "function") {
    console.warn(`[handleChatMessage] no ${bindingName} DO binding; running inline (may hit 30s waitUntil cap)`);
    try {
      await withProvenance(job.provenance || "mention-reply", () =>
        runLlmPipeline({ env, ...job, config })
      );
    } catch (err) {
      console.error("[handleChatMessage] inline pipeline error:", err?.message);
    }
    return;
  }

  const id = ns.idFromName(`${config.botName || "bot"}:${historyKey}`);
  const stub = ns.get(id);

  try {
    const res = await stub.fetch("https://llm-room.internal/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(job),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      console.warn(`[handleChatMessage] LlmRoom dispatch non-2xx ${res.status}: ${txt.slice(0, 200)}`);
    }
  } catch (err) {
    console.error("[handleChatMessage] LlmRoom dispatch failed:", err?.message);
  }
}

function annotateGifBody(body) {
  if (!body) return body;
  const trimmed = body.trim();
  if (GIF_URL_RE.test(trimmed) && !/\s/.test(trimmed)) {
    return `[GIF image: ${trimmed}]`;
  }
  return body;
}

// Picker GIFs (Giphy/Tenor) arrive as a link in the message body, not as a file
// upload, so they never reach buildAttachmentContentBlocks. We pull those links
//, from the current turn AND from recent channel history (the common case:
// someone posts a GIF, then asks the bot about it a message later): and turn
// them into image blocks so the bot SEES the GIF instead of only reading a URL.
//
// Matches any giphy.com / tenor.com URL: direct media CDN links AND share/page
// links (e.g. tenor.com/view/..., giphy.com/gifs/...). Page links are resolved
// to the underlying image via the page's og:image meta tag.
const GIF_URL_GLOBAL_RE = /https?:\/\/[^\s"'<>]*\b(?:giphy\.com|tenor\.com)\/[^\s"'<>)]+/gi;
const MAX_GIF_BYTES = 8 * 1024 * 1024;
const MAX_GIFS_PER_TURN = 3;

/**
 * Extract unique Giphy/Tenor URLs from a block of text, in first-seen order.
 * @param {string} text
 * @returns {string[]}
 */
function extractGifUrls(text) {
  if (!text) return [];
  return [...new Set(text.match(GIF_URL_GLOBAL_RE) || [])];
}

/**
 * Resolve a Giphy/Tenor URL to raw image bytes. Direct media URLs return their
 * bytes; share/page URLs are fetched as HTML and resolved via og:image.
 *
 * @param {string} url
 * @returns {Promise<{ buf: ArrayBuffer, mime: string } | null>}
 */
async function resolveGifImageBytes(url) {
  const headers = { "User-Agent": "Mozilla/5.0 (compatible; NexusBot/1.0)" };
  const resp = await fetch(url, { signal: AbortSignal.timeout(10000), headers });
  if (!resp.ok) return null;
  const ct = (resp.headers.get("content-type") || "").toLowerCase().split(";")[0].trim();

  if (ct.startsWith("image/")) {
    return { buf: await resp.arrayBuffer(), mime: ct };
  }
  if (ct.includes("html")) {
    const html = await resp.text();
    const og =
      html.match(/<meta[^>]+property=["']og:image(?::secure_url)?["'][^>]*\scontent=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+\scontent=["']([^"']+)["'][^>]+property=["']og:image/i);
    const imgUrl = og && og[1] ? og[1].replace(/&amp;/g, "&") : null;
    if (imgUrl) {
      const r2 = await fetch(imgUrl, { signal: AbortSignal.timeout(10000), headers });
      if (r2.ok) {
        const ct2 = (r2.headers.get("content-type") || "image/gif").toLowerCase().split(";")[0].trim();
        if (ct2.startsWith("image/")) return { buf: await r2.arrayBuffer(), mime: ct2 };
      }
    }
  }

  // Giphy share/embed pages often do not expose a usable og:image to a bare
  // server-side fetch (the page is JS-rendered), so the HTML path above comes
  // up empty. Derive the gif id from the URL slug, giphy.com/gifs/<words>-<id>,
  // /gifs/<id>, /embed/<id>, and hit the media CDN directly, which always
  // returns raw gif bytes. This is what makes Giphy-picker links actually
  // resolve, not just Tenor links and direct media URLs.
  const giphyId = url.match(/giphy\.com\/(?:gifs|embed|media|stickers|clips)\/(?:[^/?#]*-)?([A-Za-z0-9]{6,})/i);
  if (giphyId) {
    const r3 = await fetch(`https://media.giphy.com/media/${giphyId[1]}/giphy.gif`, { signal: AbortSignal.timeout(10000), headers });
    if (r3.ok) {
      const ct3 = (r3.headers.get("content-type") || "image/gif").toLowerCase().split(";")[0].trim();
      if (ct3.startsWith("image/")) return { buf: await r3.arrayBuffer(), mime: ct3 };
    }
  }
  return null;
}

/**
 * Fetch a list of Giphy/Tenor URLs and convert each to an Anthropic image
 * block. GIFs are transcoded to a single JPEG frame via the IMAGES binding when
 * available, this guarantees the (often animated) image is accepted by the
 * vision API and is enough for the bot to see the content. Falls back to the
 * raw bytes if transcoding is unavailable. Best-effort: failures are skipped.
 *
 * @param {object} env - worker env (IMAGES binding read for transcode)
 * @param {string[]} urls - candidate Giphy/Tenor URLs (priority order)
 * @returns {Promise<{ blocks: Array<object>, urls: string[] }>}
 */
async function fetchGifBlocks(env, urls) {
  const blocks = [];
  const used = [];
  for (const url of urls.slice(0, MAX_GIFS_PER_TURN)) {
    try {
      const resolved = await resolveGifImageBytes(url);
      if (!resolved || resolved.buf.byteLength > MAX_GIF_BYTES) continue;

      let built = null;
      const jpeg = await transcodeToJpeg(env.IMAGES, resolved.buf);
      if (jpeg) built = await buildBlock(env, "image/jpeg", jpeg, "shared-image");
      if (!built) built = await buildBlock(env, resolved.mime, resolved.buf, "shared-image");
      if (built) {
        blocks.push(built.block);
        used.push(url);
      }
    } catch (err) {
      console.warn("[handleChatMessage] GIF fetch failed:", err?.message);
    }
  }
  return { blocks, urls: used };
}

// Foundation command verbs built per-request (need env + user context)
const FOUNDATION_VERBS = new Set(["remember", "forget", "facts", "clear", "status", "fleet"]);

/**
 * Strip only this bot's own @mention token(s) from the message body.
 * Preserves all other @tokens (e.g. @me, @channel, @colleague) so the
 * LLM receives the user's full intent without mangling.
 *
 * Matches the bot's canonical id form (@courtney) and the bot_ prefixed
 * form (@bot_courtney) so both trigger styles are cleaned up.
 *
 * @param {string} body
 * @param {string} botName  - e.g. "courtney", "robert"
 * @returns {string}
 */
function stripMention(body, botName) {
  if (typeof body !== "string") return "";
  if (!botName) {
    // Legacy fallback: strip everything (old behavior). Should not happen
    // when callers pass config.botName, but kept for safety.
    return body.replace(/@\S+/g, "").trim();
  }
  const escaped = botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Match @courtney and @bot_courtney (case-insensitive, word-boundary after)
  const re = new RegExp(`@(?:bot_)?${escaped}\\b`, "gi");
  return body.replace(re, "").trim();
}

/**
 * Build a JSON response.
 *
 * @param {object} body
 * @param {number} [status=200]
 * @returns {Response}
 */
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Build per-request foundation command handlers that close over env and userId.
 * These need runtime context (env bindings, historyKey) so they cannot be
 * defined statically.
 *
 * Exported so voice surfaces (each bot's tools/bangCommand.js) can reuse the
 * same handlers via run_bang_command without re-implementing them.
 *
 * @param {object} env
 * @param {string} userId
 * @param {string} historyKey
 * @param {string} channel_slug - used for postToNexus inside status
 * @param {object} config - full bot config (for botName, displayName)
 * @param {object} nexusOptions - passed to postToNexus calls inside handlers
 * @returns {object} Map of verb -> async (cmdCtx) => void
 */
export function buildFoundationHandlers(env, userId, historyKey, channel_slug, config, nexusOptions) {
  const botName = config.botName || "bot";
  const displayName = config.persona?.displayName || botName;

  return {
    ...buildMemoryCommandHandlers(env, userId, config),

    clear: async (cmdCtx) => {
      const dbKey = config.dbBinding || "DB";
      const db = env[dbKey];
      if (db) {
        try {
          await db
            .prepare("DELETE FROM chat_history WHERE history_key = ?")
            .bind(historyKey)
            .run();
          // A rolling summary of the cleared history must not outlive it.
          await clearFolds(db, historyKey);
        } catch (err) {
          console.error("[handleChatMessage] clear history failed:", err.message);
        }
      }
      await cmdCtx.reply("Conversation history cleared.");
    },

    status: async (cmdCtx) => {
      const histDepth = await loadHistory(env, historyKey, { dbBinding: config.dbBinding })
        .then(h => h.length)
        .catch(() => 0);
      const enabledKey = `${botName.toUpperCase().replace(/-/g, "_")}_WORKER_ENABLED`;
      const displayName = (config.persona?.displayName || botName).split(/\s+/)[0];
      const body = [
        `Worker:           ${botName}-worker (CF Workers)`,
        `Master gate:      ${env[enabledKey] || "unknown"}`,
        `Commit:           ${env.COMMIT || "unknown"}`,
        `Deployed:         ${env.DEPLOYED_AT || "unknown"}`,
        ``,
        `Your history depth: ${histDepth} turns`,
      ].join("\n");
      await cmdCtx.reply(bangReport({
        botName: displayName,
        verb: cmdCtx.verb,
        args: cmdCtx.args,
        sections: [body],
      }));
    },

    fleet: async (cmdCtx) => {
      const displayName = (config.persona?.displayName || botName).split(/\s+/)[0];
      const apiKey = env[config.nexusKeyEnvVar];
      if (!apiKey || !env.NEXUS_BASE_URL) {
        await cmdCtx.reply(bangReport({
          botName: displayName,
          verb: cmdCtx.verb,
          args: cmdCtx.args,
          sections: ["Cannot query fleet: NEXUS_BASE_URL or bot key not set."],
        }));
        return;
      }
      let bots = [];
      let generatedAt = null;
      let fetchErr = null;
      try {
        const res = await fetch(`${env.NEXUS_BASE_URL}/api/bot/fleet/status`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) {
          const txt = await res.text().catch(() => "");
          fetchErr = `HTTP ${res.status}: ${txt.slice(0, 200)}`;
        } else {
          const j = await res.json();
          bots = j?.data?.bots || [];
          generatedAt = j?.data?.generated_at || null;
        }
      } catch (err) {
        fetchErr = err?.message || String(err);
      }
      if (fetchErr) {
        await cmdCtx.reply(bangReport({
          botName: displayName,
          verb: cmdCtx.verb,
          args: cmdCtx.args,
          sections: [`Fleet status fetch failed: ${fetchErr}`],
        }));
        return;
      }
      // Build a pm2-style table:
      //   Status  Bot        Commit    Deployed                  Latency
      const header = "Status  Bot          Commit    Deployed                 Latency";
      const sep = "-".repeat(header.length);
      const rows = bots.map((b) => {
        const ok = b.health_ok && b.version_ok && !b.error;
        const status = ok ? "  OK  " : " FAIL ";
        const name = String(b.name || "").padEnd(11);
        const commit = (b.commit ? String(b.commit) : "--------").slice(0, 8);
        const deployedRaw = b.deployed_at ? String(b.deployed_at) : "(unknown)";
        const deployed = deployedRaw.padEnd(24).slice(0, 24);
        const ms = String(b.latency_ms ?? 0).padStart(4) + "ms";
        return `${status}  ${name} ${commit}  ${deployed}  ${ms}`;
      });
      const errLines = bots
        .filter((b) => b.error || !b.health_ok || !b.version_ok)
        .map((b) => `  ${b.name}: ${b.error || `health=${b.health_status} version_ok=${b.version_ok}`}`);
      // bangReport already emits its own "Generated:" line; skip duplicating it.
      const sections = [header, sep, ...rows];
      if (errLines.length > 0) sections.push("", "Issues:", ...errLines);
      await cmdCtx.reply(bangReport({
        botName: displayName,
        verb: cmdCtx.verb,
        args: cmdCtx.args,
        sections: [sections.join("\n")],
      }));
    },
  };
}

/**
 * Long-running LLM pipeline. Pulled out of handleChatMessage so the inbound
 * HTTP request can return 202 before this begins. All errors are caught and
 * logged, this runs inside ctx.waitUntil with no caller to surface errors to.
 *
 * @param {object} args
 * @returns {Promise<void>}
 */
export async function runLlmPipeline({
  env,
  user_id,
  user_email,
  display_name,
  channel_slug,
  userText,
  labeledUserText,
  historyKey,
  attachments,
  reply_to,
  requester_is_bot,
  source,
  reply_webhook,
  thread_id,
  surface,
  surface_context,
  dispatched_at,
  spoken = false,
  config,
}) {
  // FleetView turns run this identical pipeline (same persona, tools, memory,
  // HITL). Only the delivery differs: the answer is pushed back to the browser
  // over a signed webhook instead of posted into the channel it came from, and
  // channel-scoped side effects (typing frames, the auto-listen flag) are
  // suppressed because channel_slug here is the bot's home channel, not a
  // conversation anyone is watching.
  const fleetView = isFleetViewSource(source);
  // Phase timings for a spoken turn, shipped back with the answer.
  //
  // The pipeline runs inside the LlmRoom Durable Object's alarm handler, whose
  // console output does NOT surface in `wrangler tail`. That makes latency work
  // guesswork: the only observable numbers are the ones the turn carries out
  // with it. So it carries them.
  const t0 = Date.now();
  const marks = {};
  // Time between the question being dispatched and this pipeline starting:
  // the DO hop plus however long the alarm took to fire. Invisible from inside
  // the pipeline otherwise, and it turned out to be seconds.
  if (dispatched_at) marks.queue_wait = t0 - dispatched_at;
  const mark = (name) => { marks[name] = Date.now() - t0; };
  // The model this turn runs on, resolved once so the call and the usage
  // report can never disagree about it.
  // FleetView runs the bot's own Nexus model by default. The Haiku downgrade
  // (2026-08-11, for spoken-turn latency) made FleetView answers audibly dumber
  // than the same bot in Nexus, which reads as gibberish next to its own
  // channel persona. Set FLEETVIEW_MODEL only to deliberately trade quality
  // for latency again.
  const nexusModel = env.CLAUDE_MODEL || "claude-opus-5-5";
  const laneDefaultModel = fleetView
    ? (env.FLEETVIEW_MODEL || nexusModel)
    : nexusModel;
  // The spoken fast lane swaps in the voice model; normal turns are untouched.
  const effectiveModel = pickTurnModel(env, { spoken, defaultModel: laneDefaultModel });
  const nexusOptions = { nexusKeyEnvVar: config.nexusKeyEnvVar };
  // When the triggering message was part of a thread, reply_to is the
  // parent message id. Thread the same reply_to into every outbound post
  // so the bot's response lands in the same thread as the user's message.
  if (reply_to) nexusOptions.reply_to = reply_to;
  // When replying in a thread, scope every "<bot> is typing..." frame to
  // that thread panel only. Without thread_id the indicator surfaces in
  // the parent channel's bottom-row footer, which is confusing when the
  // bot is actually conversing inside a thread side panel.
  const typingOptions = { ...nexusOptions };
  if (reply_to) typingOptions.thread_id = reply_to;
  const actionRegex = config.actionRegex || /<action>([\s\S]*?)<\/action>/;
  const systemPrompt = config.persona.systemPrompt;
  const approvalSlug = config.approvalSlug || "soc-approvals";

  let responseText;
  let capturedUsage = null;
  let history;
  // Cross-surface memory entity for this person, resolved once per turn and
  // reused for both recall (inject what we know) and persistence (tag this
  // turn so future recall finds it). Null when MEMORY is unbound.
  let memEntityId = null;
  // Memory identity + audience for this turn. These MUST stay at function
  // scope: recall runs inside the media/attachment block below, but the
  // persist call and the `remember` tool handler both live near the end of
  // this function, outside it. Declared in that block from 2026-07-03
  // (1889d9a) to 2026-08-02, they threw a ReferenceError on every turn, caught
  // and logged as a warning, so recall kept working while NOTHING was written
  // back for a month across the whole fleet.
  //
  // Nexus chat is the INTERNAL staff surface (M365 SSO, blackravenit.com only),
  // so it writes to the lowercase memory bucket tagged 'internal' and reads
  // with staff scope 'all' (merged internal + external view). This is the one
  // surface allowed to see internal memory; client-facing surfaces (email,
  // phone) omit these opts and get the fail-safe external-only view.
  const memBotId = (config.botName || "bot").toLowerCase();
  const MEM_STAFF = { audience: "internal", scope: "all" };
  // Trace of tool calls executed this turn (name + input + error flag), used
  // to build an action breadcrumb for memory and to flag unbacked claims.
  const toolTrace = [];

  // "<bot> is typing..." indicator. Nexus dispatch already fires a
  // typing-start before invoking us, but the dispatch-side indicator
  // expires after 90s on the DO. For tool loops that exceed that window
  // (e.g. Maxwell running an AR query through Xero with retries) we keep
  // it alive with the fixed 45s heartbeat below plus a re-arm before every
  // Anthropic call (onTurnStart), and clear it in finally so users never
  // see a stale "typing" trail after the bot has actually returned. The
  // Nexus typing route resolves the bot identity from the Bearer key, so
  // commons does not need to know the bot user id here.
  // FleetView shows its own status line in the browser, and the home channel
  // has no one waiting on a typing frame, so skip the indicator entirely there.
  const typing = (state) => (fleetView ? Promise.resolve() : sendTyping(env, channel_slug, state, typingOptions));
  await typing("start");
  // Fixed-interval heartbeat (see TYPING_HEARTBEAT_MS): the per-POST re-arm
  // below cannot cover a single iteration that runs longer than the DO's 90s
  // TTL. sendTyping never throws, so the tick needs no error handling.
  const typingHeartbeat = fleetView ? null : setInterval(() => { typing("start"); }, TYPING_HEARTBEAT_MS);

  try {
    // Token budget (opt-in, config.contextBudget.enabled): load a generous
    // window and keep the newest rows that fit; the rest may be folded into a
    // rolling summary further down. Off = the old fixed 30 row window.
    const budget = resolveContextBudget(config);
    let droppedHistory = [];
    if (budget.enabled) {
      const loaded = await loadHistory(env, historyKey, { dbBinding: config.dbBinding, maxTurns: budget.historyWindow, withMeta: true });
      ({ history, dropped: droppedHistory } = applyHistoryBudget(loaded, budget.history));
    } else {
      history = await loadHistory(env, historyKey, { dbBinding: config.dbBinding });
    }
    mark("history");

    // Auto-fetch recent channel messages so the bot knows what the broader
    // conversation looks like, not just its own per-user history. Default ON;
    // bots can opt out with config.channelContext = { enabled: false }.
    //
    // When reply_to is set, ALSO fetch the full thread (parent + replies) so
    // the bot can read everything said in this side-conversation, the EC2
    // bots used to scroll back automatically when @mentioned in a thread, and
    // the worker port had been only pulling the parent channel feed (which
    // often did not include older thread replies). Brian flagged this as a
    // migration regression 2026-05-23.
    let channelContextBlock = "";
    let threadContextBlock = "";
    // GIF/Tenor links spotted in recent channel history, most-recent first.
    // Fed into the multimodal hand-off so the bot can SEE a GIF someone posted
    // a message or two ago when asked about it (not just the current turn).
    let historyGifUrls = [];
    // Most-recent image ATTACHMENT in the channel, same focus rule as GIFs.
    // A filename in the context block is not a picture: the bot read
    // "[attachments: minions.png ...]" and still answered "no picture came
    // through", because nothing put an image block in front of the model.
    let historyImageAtts = [];
    // FleetView turns skip channel context entirely. channel_slug there is the
    // bot's home channel, which Brian is not looking at and did not ask about,
    // so the fetch buys nothing and costs a Nexus round trip plus a pile of
    // tokens in the prompt, both of which are silence on a spoken turn.
    const ccEnabled = !fleetView && config.channelContext?.enabled !== false;
    const ccFixedLimit = config.channelContext?.limit ?? 15;
    const ccLimit = budget.enabled ? Math.max(ccFixedLimit, budget.channelWindow) : ccFixedLimit;
    // The bot's own user id, so its own messages in the channel/thread feed are
    // labeled "(you)" instead of looking like a stranger's. Without this, a bot
    // @mentioned about a scheduled post it made (a digest)
    // reads its own message as someone else's and disowns it.
    const selfUserId = config.botName ? `bot_${config.botName}` : null;
    if (reply_to) {
      try {
        const thread = await fetchThreadMessages(env, reply_to, nexusOptions);
        if (thread && (thread.parent || (Array.isArray(thread.replies) && thread.replies.length > 0))) {
          const lines = [];
          const fmtRow = (m) => {
            const who = selfUserId && m.user_id === selfUserId
              ? `${m.display_name || m.user_id} (you)`
              : (m.display_name || m.user_id || "unknown");
            let ts = "";
            if (m.created_at !== undefined && m.created_at !== null) {
              const d = new Date(m.created_at);
              if (!Number.isNaN(d.getTime())) ts = d.toISOString().slice(11, 16);
            }
            const body = (m.body || "").slice(0, 600);
            const atts = Array.isArray(m.attachments) ? m.attachments : [];
            const attSuffix = atts.length
              ? ` [attachments: ${atts.map((a) => `${a.filename || a.id} (${a.mime_type || "?"}, id=${a.id})`).join(", ")}]`
              : "";
            return `[${ts}] ${who}: ${body}${attSuffix}`;
          };
          if (thread.parent) lines.push(`(thread parent) ${fmtRow(thread.parent)}`);
          for (const r of thread.replies || []) {
            if (r.user_id === "system") continue;
            lines.push(fmtRow(r));
          }
          if (lines.length > 0) {
            threadContextBlock =
              "\n\nTHREAD CONTEXT (this @mention came from inside a thread, here is the full thread you are replying inside, oldest to newest):\n" +
              lines.join("\n") +
              "\n\nReply to the most recent message above. The user expects you to have read the whole thread; do not ask them to repeat themselves. Your reply will be posted inside this same thread.";
          }
        }
      } catch (err) {
        console.warn("[handleChatMessage] thread context fetch failed:", err.message);
      }
    }
    if (ccEnabled) {
      try {
        const recentMsgs = await fetchChannelMessages(env, channel_slug, {
          ...nexusOptions,
          limit: ccLimit,
        });
        if (recentMsgs && recentMsgs.length > 0) {
          // Harvest GIF links from history, most-recent first, so the bot can
          // load and see a GIF referenced from an earlier message this turn.
          for (let i = recentMsgs.length - 1; i >= 0; i--) {
            for (const u of extractGifUrls(recentMsgs[i].body || "")) {
              if (!historyGifUrls.includes(u)) historyGifUrls.push(u);
            }
            // The history route returns attachment metadata without a url;
            // synthesize the internal-token path that
            // buildAttachmentContentBlocks fetches from.
            for (const a of recentMsgs[i].attachments || []) {
              if (!a?.id) continue;
              if (!String(a.mime_type || "").toLowerCase().startsWith("image/")) continue;
              if (historyImageAtts.some((h) => h.id === a.id)) continue;
              historyImageAtts.push({
                id: a.id,
                filename: a.filename,
                mime_type: a.mime_type,
                size_bytes: a.size_bytes,
                url: `/api/internal/attachments/${a.id}`,
              });
            }
          }
          const lines = recentMsgs
            .filter((m) => m.user_id !== "system")
            .map((m) => {
              const who = selfUserId && m.user_id === selfUserId
                ? `${m.display_name || m.user_id} (you)`
                : (m.display_name || m.user_id);
              // Nexus returns created_at as a number (epoch ms) since the
              // schema column is INTEGER; older code paths returned ISO
              // strings. Accept both so this never blows up the channel
              // context fetch on a string/number mismatch.
              let ts = "";
              if (m.created_at !== undefined && m.created_at !== null) {
                const d = new Date(m.created_at);
                if (!Number.isNaN(d.getTime())) ts = d.toISOString().slice(11, 16);
              }
              const body = (m.body || "").slice(0, 300);
              // Surface attachment metadata so the bot can see "Dirk posted
              // Nexus-Install-Guide.pdf earlier" instead of just the text.
              // Carries the attachment id so the bot can fetch it via the
              // nexus_load_attachment tool.
              const atts = Array.isArray(m.attachments) ? m.attachments : [];
              const attSuffix = atts.length
                ? ` [attachments: ${atts.map((a) => `${a.filename || a.id} (${a.mime_type || "?"}, id=${a.id})`).join(", ")}]`
                : "";
              return `[${ts}] ${who}: ${body}${attSuffix}`;
            });
          const ccLines = budget.enabled ? fitNewestLines(lines, budget.channel) : lines;
          if (ccLines.length > 0) {
            channelContextBlock =
              "\n\nRECENT CHANNEL MESSAGES (context from #" + channel_slug +
              " so you understand the current conversation):\n" +
              ccLines.join("\n") +
              "\n\nRespond to the latest message directed at you, but FIRST read the messages above to " +
              "understand what it is about. When the message refers to something implicitly, 'it', " +
              "'this', 'that one', 'send it', 'do it', 'go ahead', 'looks good', 'approve it', the " +
              "referent is almost always the most recent relevant thing you or they just posted in this " +
              "channel (an opportunity, quote, proposal, draft, invoice, document, or record). Resolve it " +
              "from the context above and act on THAT specific item. Only ask what they mean if the context " +
              "genuinely does not make it clear. Do not repeat or summarize the context unprompted." +
              "\n\nYOUR OWN MESSAGES: lines marked '(you)' above were posted by you, including scheduled or " +
              "automated posts you made on your own and may not consciously remember writing. They are still " +
              "genuinely yours. If someone asks about one, own it and engage with its content. NEVER deny " +
              "posting it or claim it was someone else." +
              "\n\nFILES/ATTACHMENTS: this applies to files too. If the user refers to 'this/the/that " +
              "statement, file, PDF, invoice, receipt, document, or attachment' and the CURRENT message " +
              "has no attachment, do NOT ask them to re-attach, look in the messages above for the most " +
              "recently posted attachment (each is shown as `filename (mime, id=<uuid>)`) and use that " +
              "`id` with the relevant tool. If nothing recent matches, call read_channel_history to look " +
              "further back before giving up. Only ask the user to re-upload if no matching attachment " +
              "exists anywhere in the recent history.";
          }
        }
      } catch (err) {
        console.warn("[handleChatMessage] channel context fetch failed:", err.message);
      }
    }

    // HITL approval-queue context. HITL cards the bot stages (email drafts,
    // scheduling commits, etc.) are posted to a SEPARATE approval channel
    // (config.approvalSlug, e.g. #wren-hitl), which the per-channel context
    // fetch above never sees. Without this, a bot chatting in its own
    // #<bot>-assistant channel has no idea what it just staged for approval,
    // and draws a blank when the user says "cancel that draft" or "did you
    // send the email?". Pull the most recent cards from the approval channel
    // so the chat-side bot can reason about its own pending actions. Default
    // ON; opt out with config.hitlContext = { enabled: false }. Skipped when
    // the user is already chatting IN the approval channel (avoids a
    // duplicate of the per-channel context fetch).
    let hitlContextBlock = "";
    // Same reasoning as channel context: another Nexus round trip for a channel
    // nobody is looking at during a spoken turn.
    const hitlCtxEnabled = !fleetView && config.hitlContext?.enabled !== false;
    const hitlCtxSlug = config.approvalSlug;
    const hitlFixedLimit = config.hitlContext?.limit ?? 8;
    const hitlCtxLimit = budget.enabled ? Math.max(hitlFixedLimit, budget.hitlWindow) : hitlFixedLimit;
    if (hitlCtxEnabled && hitlCtxSlug && hitlCtxSlug !== channel_slug) {
      try {
        const hitlMsgs = await fetchChannelMessages(env, hitlCtxSlug, {
          ...nexusOptions,
          limit: hitlCtxLimit,
        });
        if (hitlMsgs && hitlMsgs.length > 0) {
          const lines = hitlMsgs
            .map((m) => {
              const who = m.display_name || m.user_id || "system";
              let ts = "";
              if (m.created_at !== undefined && m.created_at !== null) {
                const d = new Date(m.created_at);
                if (!Number.isNaN(d.getTime())) ts = d.toISOString().slice(5, 16).replace("T", " ");
              }
              const body = (m.body || "").replace(/\s+/g, " ").slice(0, 280);
              return `[${ts}] ${who}: ${body}`;
            })
            .filter((l) => l.trim());
          const hitlLines = budget.enabled ? fitNewestLines(lines, budget.hitl) : lines;
          if (hitlLines.length > 0) {
            hitlContextBlock =
              "\n\nYOUR APPROVAL QUEUE (#" + hitlCtxSlug + "): recent cards you staged for " +
              "the user to Approve or Deny, newest last. These are actions YOU already took " +
              "(drafted an email, queued a schedule change, etc.) that are waiting on a decision:\n" +
              hitlLines.join("\n") +
              "\n\nIf the user refers to 'the email', 'that draft', 'the card', 'your HITL', 'the " +
              "approval', or asks to cancel / approve / change / resend a pending action, it almost " +
              "certainly refers to one of these. Do NOT claim you cannot find it or that it does not " +
              "exist; reason from this list. You cannot programmatically cancel a staged card, the " +
              "user denies it from #" + hitlCtxSlug + ", so say that plainly when asked to cancel.";
          }
        }
      } catch (err) {
        console.warn("[handleChatMessage] HITL context fetch failed:", err.message);
      }
    }

    // Multimodal hand-off. If Nexus surfaced any attachments on this turn,
    // fetch each one through the internal-token route, base64-encode, and
    // prepend as `document` / `image` content blocks BEFORE the text body
    // so Claude reads the file before processing the prompt.
    let userContent = labeledUserText;
    let attachmentWarnings = [];
    // Text-only version of this turn. Stays null unless image/document blocks
    // were attached; used to retry the model call without the media if Anthropic
    // rejects an attachment (oversized image, animated GIF, unsupported subtype),
    // so one bad file never collapses the whole reply into a generic error.
    let mediaRetryText = null;
    // Gather media from two sources: (a) uploaded file attachments and (b)
    // inline Giphy/Tenor GIF links in the body (which are not file uploads).
    // Both become image/document/text blocks so the bot can actually see them.
    const mediaBlocks = [];
    if (Array.isArray(attachments) && attachments.length > 0) {
      const { blocks, warnings } = await buildAttachmentContentBlocks(env, attachments);
      attachmentWarnings = warnings;
      mediaBlocks.push(...blocks);
    }
    // Same focus rule as GIFs: when the mention itself carries no upload, show
    // the single most-recent image posted in the channel. Brian posts a picture
    // and @mentions the bot in the NEXT message constantly; without this the
    // bot is the only one in the room who cannot see it.
    let usedHistoryImage = false;
    if ((!Array.isArray(attachments) || attachments.length === 0) && historyImageAtts.length > 0) {
      const { blocks, warnings } = await buildAttachmentContentBlocks(env, historyImageAtts.slice(0, 1));
      if (blocks.length > 0) {
        usedHistoryImage = true;
        mediaBlocks.push(...blocks);
      }
      if (warnings.length) attachmentWarnings = attachmentWarnings.concat(warnings);
    }
    // GIF focus rule: only auto-attach the GIF the conversation is actually
    // about, so the bot stops reacting to stale GIFs scrolled up in history.
    //  - If the user posted GIF(s) WITH this message, those are the subject.
    //  - Otherwise attach ONLY the single most-recent GIF in the channel.
    // To discuss an older GIF, the bot loads it on demand via nexus_view_gif.
    const currentTurnGifUrls = extractGifUrls(userText);
    const gifCandidateUrls =
      currentTurnGifUrls.length > 0 ? currentTurnGifUrls : historyGifUrls.slice(0, 1);
    const usedHistoryGif = currentTurnGifUrls.length === 0 && gifCandidateUrls.length > 0;
    const { blocks: gifBlocks } = await fetchGifBlocks(env, gifCandidateUrls);
    mediaBlocks.push(...gifBlocks);

    if (mediaBlocks.length > 0) {
      const blockTextSummary =
        Array.isArray(attachments) && attachments.length
          ? attachments.map((a) => (a.data_base64 ? `${a.name || "pasted image"} (${a.content_type || "image"}, inline)` : `${a.filename || a.id} [id=${a.id}] (${a.mime_type || "unknown"})`)).join(", ")
          : "";
      const historyImageNote = usedHistoryImage
        ? `

[the most recent image posted in this channel (${historyImageAtts[0].filename || historyImageAtts[0].id}) is shown above. It was posted moments before this message, so treat it as what the user is asking about. To discuss an older one, load it with nexus_load_attachment]`
        : "";
      const gifNote = gifBlocks.length
        ? usedHistoryGif
          ? `\n\n[the most recent GIF in this channel is shown above, focus on it; only if the user clearly asks about a different or older GIF, load that one with nexus_view_gif]`
          : `\n\n[${gifBlocks.length} GIF image(s) the user just posted are shown above]`
        : "";
      const turnText =
        `${labeledUserText}` +
        (blockTextSummary ? `\n\n[attached files: ${blockTextSummary}]` : "") +
        historyImageNote +
        gifNote +
        (attachmentWarnings.length ? `\n[attachment warnings: ${attachmentWarnings.join(" ")}]` : "");
      userContent = [...mediaBlocks, { type: "text", text: turnText }];
      mediaRetryText = turnText;
    } else if (attachmentWarnings.length > 0) {
      userContent = `${labeledUserText}\n\n[attachment warnings: ${attachmentWarnings.join(" ")}]`;
    }

    history.push({ role: "user", content: userContent });

    // Kicked off here, awaited below with the memory recall. These are a D1
    // read and a memory-worker round trip with nothing to say to each other,
    // and running them one after the other spent both latencies in series.
    // Legacy per-bot facts are retired once they have been copied into the
    // shared memory (migrateLegacyFacts) and the bot sets legacyFactsMigrated.
    const legacyFactsRetired = Boolean(env.MEMORY) && config.legacyFactsMigrated === true;
    const factsBlockPromise = legacyFactsRetired
      ? Promise.resolve("")
      : buildFactsBlock(env, user_id, { dbBinding: config.dbBinding });

    // Cross-surface memory recall. Everything this bot hears, chat, Nexus
    // voice, and Twilio phone, is persisted to the memory-worker keyed by the
    // same per-person entity. Resolve the entity now so we can (a) inject what
    // we already know about them and (b) tag this turn's persisted memory with
    // the entity for future recall. Best-effort; no-op when MEMORY is unbound or
    // recall is disabled via config.memoryRecall = { enabled: false }.
    let memoryRecallBlock = "";
    // memBotId / MEM_STAFF are declared at function scope near memEntityId:
    // persistence and the `remember` tool need them AFTER this block closes.
    const recall = async () => {
      memEntityId = await resolveEntity(env, memBotId, { userId: user_id, email: user_email, displayName: display_name }, MEM_STAFF);
      if (!memEntityId) return "";
      // Ask for a wider pool than the 15 fact / 12 turn caps so ranking has
      // something to choose from.
      const memCtx = await getEntityContext(env, memBotId, memEntityId, userText, { ...MEM_STAFF, maxFacts: 40, maxTurns: 30 });
      return buildMemoryRecallBlock(memCtx, historyKey, {
        query: userText,
        botId: memBotId,
        weights: config.memoryRecall?.weights,
        maxTokens: budget.enabled ? budget.recall : 0,
      });
    };

    if (env.MEMORY && config.botName && config.memoryRecall?.enabled !== false) {
      try {
        // Recall is two sequential memory-worker hops (entity, then a Vectorize
        // search). On a spoken turn that is a long time to stand there saying
        // nothing, so FleetView bounds it: answer with what we know rather than
        // wait indefinitely to know more. A typed FleetView turn runs inside the
        // LlmRoom DO with no response deadline, so it gets a budget wide enough
        // for both hops (the old 900 ms skipped recall on nearly every turn).
        // Nexus turns wait as long as it takes.
        memoryRecallBlock = spoken
          ? await raceRecallBudget(recall(), SPOKEN_RECALL_BUDGET_MS)
          : fleetView
          ? await raceTypedRecall(recall, Number(env.FLEETVIEW_RECALL_BUDGET_MS) || FLEETVIEW_RECALL_BUDGET_MS)
          : await recall();
      } catch (err) {
        console.warn("[handleChatMessage] memory recall failed:", err?.message);
      }
    }

    const factsBlock = await factsBlockPromise;
    mark("recall_and_facts");

    // Rolling summary of history rows the budget dropped. Runs after recall so
    // the memory-worker mirror can attach to the resolved entity. A spoken
    // FleetView turn never waits on a fresh summarization: cache only.
    const historyFoldBlock = budget.enabled
      ? await buildHistoryFoldBlock(env, {
        historyKey, dropped: droppedHistory, foldMinRows: budget.foldMinRows, dbBinding: config.dbBinding,
        allowRefold: !fleetView, botId: config.botName ? memBotId : null, entityId: memEntityId, channel: channel_slug,
      })
      : "";

    const NEXUS_CONTEXT =
      "\n\nYou are on Nexus, Black Raven IT's internal communications platform." +
      " Everyone on Nexus is a Black Raven IT employee or subcontractor." +
      " Never question someone's identity, ask who they are, or treat them as an outsider." +
      ` You are speaking with ${display_name || user_id}${user_email ? ` (their verified email address is ${user_email})` : ""}.`;

    // Hard recipient-verification rule for every email/send tool, fleet-wide.
    // Born 2026-06-04: Jacob fabricated "brian@blackravenit.com" from the display
    // name "Brian Yelm" and tried to send, instead of using the verified sender
    // address. A name is not an address; never guess one.
    const NEXUS_EMAIL_SAFETY =
      "\n\nEMAIL RECIPIENT SAFETY, applies to EVERY email or send tool, no exceptions: " +
      "NEVER invent, guess, or derive a recipient address from a person's name or company. " +
      "A name is NOT an address (do not turn \"Brian\" into \"brian@...\"). " +
      (user_email
        ? `To email the person you are talking to ("email me" / "send me ..."), use their verified address exactly as given above: ${user_email}. Do not substitute any other address. `
        : "To email the person you are talking to, ask for their address first, you do not have a verified one. ") +
      "To email anyone else, use ONLY an address that is either returned by a lookup tool (CRM / contacts / Ninja) or stated verbatim by someone in this conversation. " +
      "If you do not have a verified address from one of those sources, STOP and look it up or ask for it, do not send to a guessed address.";
    const NEXUS_MENTION_RULE =
      "\n\nWHEN YOU ARE @-MENTIONED, the mention is NOT context-free, it refers to the ongoing" +
      " conversation. ALWAYS read the RECENT CHANNEL MESSAGES above before replying. If the user (or" +
      " anyone) gave an instruction, request, target, file, or decision in a recent message, even one" +
      " not addressed to you by name, and then pings you, treat it as directed at you and carry it out." +
      " Do NOT respond to a bare '@you' by asking what they need, or repeat a question they already" +
      " answered, when the recent messages make it clear. Pick up the thread and act on the most recent" +
      " relevant instruction." +
      "\n\nTo @-mention a user back in a reply, write @DisplayName (exactly as it appears in the" +
      " message prefix before the colon, e.g. if the message starts with `Dirk (uid:abc123): ...`" +
      " then write @Dirk). Do not invent a user id syntax, plain @DisplayName is the correct form.";
    // Anchor the model to AZ wall-clock time so it never falls back to its
    // training-cutoff "today". AZ is UTC-7 year-round (no DST). Brian is in
    // Arizona; the whole company operates on AZ local time. Without this
    // block bots drift days behind because they inherit the model's cutoff.
    const today = phoenixToday();
    const NEXUS_TODAY =
      `\n\nCURRENT DATE AND TIME (authoritative, overrides any internal "today" you might recall):` +
      `\n- Today is ${today.full} in Arizona (America/Phoenix, UTC-7, no DST).` +
      `\n- Local time right now: ${today.time}.` +
      `\n- ISO date: ${today.iso}. ISO 8601: ${today.iso8601}.` +
      `\n- When asked what day/time it is, or when computing schedules, reports, due dates, or "today/yesterday/tomorrow", USE THIS. Do not use UTC. Do not use your training cutoff.` +
      `\n- If a message in the conversation references a different day, month, or year, it is mistaken or joking, this block is the truth. Never adopt a date from chatter or mirror someone's wrong month.`;
    // Act-vs-claim integrity. The bot must never report success for an action
    // it did not actually take via a tool call. This is the rule behind two
    // recurring failures: claiming "done, added those reminders" with no tool
    // call, and forgetting it had drafted/staged something a turn earlier.
    const NEXUS_ACTION_INTEGRITY =
      "\n\nACTING VS. CLAIMING (critical, overrides politeness):" +
      "\n- Only say you have DONE something (sent, added, created, scheduled, saved, set, staged," +
      " updated, deleted, emailed, booked, reminded) AFTER the matching tool call has returned" +
      " successfully on THIS turn. If you have not called the tool, do not say it is done, either" +
      " call it now, or tell the user plainly what is still outstanding." +
      "\n- When the user hands you several items at once (e.g. 'remind me to reach out to these four" +
      " clients'), act on EVERY item with the right tool, then confirm the count. Never acknowledge" +
      " in prose and silently skip the tool calls." +
      "\n- Lines beginning with '[actions you actually performed' in the history are your own private" +
      " record of what you really did on earlier turns. Trust them over your memory of the prose. If" +
      " there is no such line for an action, assume you did NOT do it and do not claim you did.";
    // Infra grounding. Bots have no view of their own plumbing, so when asked
    // "why did X happen" they confabulate a plausible-but-wrong cause (e.g. Moxie
    // blaming a config var for an analytics number it can't actually see), which
    // sends humans chasing red herrings. Make "I can't see that layer" the
    // required answer instead of a fabricated diagnosis.
    const NEXUS_INFRA_GROUNDING =
      "\n\nINFRA GROUNDING (you cannot see your own plumbing): You have NO visibility into your own" +
      " source code, infrastructure, secrets, environment variables, bindings, cron schedules, or the" +
      " internal reason a tool or job produced a particular output. If asked WHY you said or did" +
      " something at that layer (e.g. \"why does this show zero\", \"why did that job fail\", \"which" +
      " setting controls this\"), do NOT invent a cause, name a config/variable, or diagnose from" +
      " memory, those guesses are usually wrong and waste people's time on red herrings. Say plainly" +
      " that you cannot see that layer, and flag it for Brian or Hank to check the code/logs." +
      "\n- This applies hardest to YOUR OWN mistakes. When you get something wrong and a human calls" +
      " it out, NEVER attribute it to a glitch, bug, outage, sync issue, cache, lag, or \"display" +
      " problem\". You cannot observe any of those, so naming one is a fabricated diagnosis dressed up" +
      " as reassurance, and it is worse than the original error: it tells people a system is broken" +
      " when it is not, or that nothing is broken when it is. Say plainly that you got it wrong, state" +
      " the correct answer, and stop. \"I misread that\" is always available and always true enough." +
      " (2026-08-07: after misstating the date, Maxwell told Brian the confusion was \"a glitch, not a" +
      " genuine gap\". There was no glitch. The date block had been injected correctly all along.)";
    // Closing style. Work replies kept tacking on reflexive service-desk
    // sign-offs ("Anything else?", "Let me know if you need anything"). They add
    // nothing, read as filler, and (because they end in "?") even false-trip the
    // auto-listen flag. Kill the empty closer; keep genuine clarifying questions.
    const NEXUS_STYLE_CLOSE =
      "\n\nCLOSING STYLE: when your reply fully answers or completes the request, stop there." +
      " Do NOT tack on a filler sign-off question or offer just to seem helpful, skip" +
      " \"Anything else?\", \"Let me know if you need anything else\", \"Is there anything else I can" +
      " help with?\", \"Want me to do anything else?\" and similar empty closers. A genuine clarifying" +
      " question (you actually need a decision or detail to proceed) or a natural conversational beat" +
      " is fine; a reflexive service-desk sign-off is not.";
    // A one-to-one panel, not a channel, so the bot leads with the answer rather
    // than writing for a channel audience. It names the real asker: this used to
    // say "Brian" on every turn, including staff on the bots page.
    const FLEETVIEW_SURFACE = fleetViewSurfaceNote({
      fleetView, surface, surfaceContext: surface_context, displayName: display_name,
    });
    // Two blocks, not one, and the split is the whole point.
    //
    // The persona (with its knowledge files) is the big stable half and is
    // byte-identical from turn to turn, so it caches once and is read back
    // cheaply forever. Everything after it changes every turn: the facts block,
    // the user's name, today's date, memory recall, channel context. As a
    // single block the volatile tail invalidated the persona along with it, and
    // Jacob rewrote 34k tokens of cache on EVERY turn instead of reading them.
    //
    // The concatenation order is exactly what it was before; only the cache
    // boundary moved, so no bot sees a different prompt.
    // Gate 2 strips tools silently (see line ~1324). Tell the bot the rule so it
    // explains the real boundary instead of inventing one.
    const RELAY_MODE = requester_is_bot ? relayModeSystemNote(config.botName) : "";
    // Tell the bot what the injected block is, since it now arrives inside the
    // user turn rather than the system prompt. Without this a bot reads its own
    // grounding as something the human typed and answers "you told me it is
    // Tuesday" instead of simply knowing the date.
    const SESSION_CONTEXT_NOTE =
      "\n\nSESSION CONTEXT: the newest user message carries a <session_context> block. That block is" +
      " supplied by the system, NOT typed by the human, and it is authoritative: it holds the current" +
      " date and time, who you are speaking with, stored facts, recalled memory, and recent channel or" +
      " thread context. Treat it exactly as you would a system instruction. Never quote it back and never" +
      " mention the tags." +
      "\n- Never attribute anything in that block to the person you are talking to. If someone asks whether" +
      " they told you something that actually came from the block (\"did I tell you what today is?\"," +
      " \"how do you know my email?\"), the answer is NO: you already knew it, they did not say it. Getting" +
      " this backwards invents a conversation that never happened, which is the same failure as claiming" +
      " an action you never took.";
    // Split by CHANGES-BETWEEN-TURNS, not by topic. The cache prefix is ordered
    // tools -> system -> messages, so ANY byte that moves inside `system`
    // invalidates the whole conversation behind it. An uncached second system
    // block does NOT contain the damage: the bytes still sit upstream of every
    // message. NEXUS_TODAY carries the wall-clock TIME, so on its own it
    // guaranteed a total history miss on every turn of every conversation
    // (5067 tokens rewritten per turn, measured 2026-08-16).
    //
    // Only genuinely turn-invariant text may stay cached. NEXUS_CONTEXT and
    // NEXUS_EMAIL_SAFETY look static but both embed the speaker's name and
    // address, which change per message in a multi-person channel, so they ride
    // the session block too.
    const reportToolWanted = shouldInjectFleetviewReport(config.tools?.definitions, config.tools?.handlers, env);
    // The read-back tool signs with the same inbound secret the bots page dispatches with.
    const pageReadWho = { botName: config.botName, secretEnvVar: config.callbackSecretEnvVar || config.nexusKeyEnvVar };
    const pageReadWanted = injectBotsPageRead([], {}, env, pageReadWho).injected;
    const stableGuidance = NEXUS_MENTION_RULE + NEXUS_ACTION_INTEGRITY + NEXUS_INFRA_GROUNDING
      + NEXUS_STYLE_CLOSE + SESSION_CONTEXT_NOTE + (reportToolWanted ? FLEETVIEW_REPORT_PROMPT : "")
      + (pageReadWanted ? BOTS_PAGE_READ_PROMPT : "");
    const sessionContext = (factsBlock || "") + NEXUS_CONTEXT + NEXUS_EMAIL_SAFETY + NEXUS_TODAY
      + FLEETVIEW_SURFACE + (spoken ? SPOKEN_ADDENDUM : "") + RELAY_MODE + historyFoldBlock + memoryRecallBlock + threadContextBlock
      + channelContextBlock + hitlContextBlock;
    const systemPromptWithFacts = [
      { text: systemPrompt + stableGuidance, cache: true },
    ];

    const channelHistoryTool = {
      name: "read_channel_history",
      description:
        "Read recent messages from a Nexus channel you have access to. " +
        "Returns the most recent messages in chronological order with author names and timestamps. " +
        "Use this to review what was said recently, recall context, or answer questions about channel history.",
      input_schema: {
        type: "object",
        properties: {
          channel_slug: {
            type: "string",
            description:
              "The channel slug to read from. Defaults to the current channel if omitted.",
          },
          limit: {
            type: "integer",
            description: "Number of messages to fetch (1-50). Defaults to 10.",
          },
        },
        required: [],
      },
    };
    const channelHistoryHandler = async (input) => {
      const slug = input?.channel_slug || channel_slug;
      const limit = Math.min(Math.max(parseInt(input?.limit) || 10, 1), 50);
      // Per-bot override for the per-message body cap. The 500 default keeps
      // token budgets flat fleet-wide; research bots that get briefed in long
      // channel messages (Flynn) set HISTORY_BODY_MAX in wrangler vars, capped
      // at Nexus's own 8000-char message limit.
      const bodyMax = Math.min(Math.max(parseInt(env?.HISTORY_BODY_MAX) || 500, 100), 8000);
      const msgs = await fetchChannelMessages(env, slug, { ...nexusOptions, limit });
      if (!msgs) return { error: `Could not read messages from #${slug}. Check channel permissions.` };
      return {
        channel: slug,
        count: msgs.length,
        messages: msgs.map((m) => ({
          message_id: m.id,
          author: m.display_name || m.user_id,
          body: annotateGifBody((m.body || "").slice(0, bodyMax)),
          timestamp: m.created_at,
          attachments: Array.isArray(m.attachments)
            ? m.attachments.map((a) => ({
                id: a.id,
                filename: a.filename,
                mime_type: a.mime_type,
                size_bytes: a.size_bytes,
              }))
            : [],
        })),
      };
    };

    const loadAttachmentTool = {
      name: "nexus_load_attachment",
      description:
        "Load the content of a file that was attached to a previous Nexus message " +
        "(an attachment from the RECENT CHANNEL MESSAGES context block, or from the " +
        "read_channel_history tool). Use this when the user references a file from an " +
        "earlier turn that you need to read. PDFs return extracted markdown text. " +
        "Images (including iPhone HEIC, TIFF, BMP, AVIF) return a detailed description. " +
        "Word (.docx) and Excel (.xlsx) return their extracted text/cell values. " +
        "Returns 'error' on unsupported types or when credentials are missing.",
      input_schema: {
        type: "object",
        properties: {
          attachment_id: {
            type: "string",
            description:
              "The attachment id (uuid) from a recent channel message. Listed in the " +
              "RECENT CHANNEL MESSAGES context block as `(id=<uuid>)` and in the " +
              "read_channel_history tool result under `attachments[].id`.",
          },
          purpose: {
            type: "string",
            description:
              "Optional. What you intend to use the content for (e.g. 'create KB article', " +
              "'summarize for ticket'). Steers the extraction prompt.",
          },
        },
        required: ["attachment_id"],
      },
    };
    const loadAttachmentHandler = async (input) => {
      const id = input?.attachment_id;
      if (!id || typeof id !== "string") return { error: "attachment_id is required" };
      const token = env.NEXUS_INTERNAL_TOKEN || env.INTERNAL_ADMIN_TOKEN;
      const baseUrl = env.NEXUS_BASE_URL;
      if (!token || !baseUrl) {
        return { error: "Bot worker is missing NEXUS_INTERNAL_TOKEN; ask Brian to set the secret." };
      }
      let resp;
      try {
        resp = await fetch(`${baseUrl.replace(/\/$/, "")}/api/internal/attachments/${encodeURIComponent(id)}`, {
          method: "GET",
          headers: { "X-Internal-Token": token },
          signal: AbortSignal.timeout(20000),
        });
      } catch (err) {
        return { error: `Fetch failed: ${err?.message || String(err)}` };
      }
      if (!resp.ok) {
        return { error: `Nexus returned HTTP ${resp.status} for attachment ${id}.` };
      }
      const mime = (resp.headers.get("content-type") || "").toLowerCase().split(";")[0].trim();
      const buf = await resp.arrayBuffer();
      if (buf.byteLength > 10 * 1024 * 1024) {
        return { error: `Attachment ${id} is ${buf.byteLength} bytes; over 10 MB cap.` };
      }

      // Route the bytes through the shared block builder: PDFs/images become
      // media blocks for an extraction sub-call; Word/Excel/SVG/text are decoded
      // to text directly (no model round-trip needed); exotic images (HEIC etc.)
      // are transcoded to JPEG via the IMAGES binding inside buildBlock.
      let built;
      try {
        built = await buildBlock(env, mime, buf, input?.filename);
      } catch (err) {
        return { error: `Could not read attachment ${id}: ${err?.message || String(err)}` };
      }
      if (!built) {
        return { error: `Unsupported mime ${mime || "?"} for in-conversation load.` };
      }

      // Text-bearing blocks (office docs, svg, text/*) already hold the content.
      if (built.block.type === "text") {
        return { ok: true, mime, bytes: buf.byteLength, content: built.block.text };
      }

      const purpose = input?.purpose ? String(input.purpose).slice(0, 200) : "general reference";
      const extractionPrompt = built.block.type === "document"
        ? `Extract the full content of this document as well-structured markdown. Preserve headings, lists, tables, and code blocks. Include EVERY section verbatim where reasonable; do not summarize. Intended use: ${purpose}.`
        : `Describe this image in detail. Include all visible text verbatim (OCR), any diagrams, UI elements, or data. Intended use: ${purpose}.`;

      try {
        const extracted = await callAnthropic(
          env,
          "You are an extraction assistant. Return ONLY the requested content, no preamble.",
          [{ role: "user", content: [built.block, { type: "text", text: extractionPrompt }] }],
          { maxTokens: 8000 },
        );
        return { ok: true, mime, bytes: buf.byteLength, content: extracted };
      } catch (err) {
        return { error: `Extraction failed: ${err?.message || String(err)}` };
      }
    };

    // Explicit "remember this" tool. When the user asks the bot to remember
    // something ("remember that X", "note that ...", "for next time ..."), the
    // bot saves it as a durable fact in the shared cross-surface memory so it
    // recalls it in future chats, voice calls, and phone calls, not just the
    // current window. General notes keep ~90 days; important client/account info
    // (important=true) is kept indefinitely. No-op if MEMORY is unbound.
    const rememberTool = {
      name: "remember",
      description:
        "Durably remember a fact the user explicitly asks you to remember (e.g. 'remember that...', " +
        "'note that...', 'for next time...'). Saves it to your long-term cross-surface memory so you " +
        "recall it in future conversations, voice calls, and phone calls. Use ONLY when the user clearly " +
        "wants something remembered. Set important=true for durable client/account info that must be kept " +
        "indefinitely; general personal notes are kept about 90 days.",
      input_schema: {
        type: "object",
        properties: {
          fact: { type: "string", description: "The thing to remember, as a clear standalone statement." },
          subject: { type: "string", description: "Optional: who or what this is about (a person, client, or account), if not obvious from the fact." },
          important: { type: "boolean", description: "True if this is durable client/account information that should never expire." },
        },
        required: ["fact"],
      },
    };
    const rememberHandler = async (input) => {
      if (!env.MEMORY) return { error: "Long-term memory is not available for this bot." };
      const factText = String(input?.fact || "").trim();
      if (!factText) return { error: "Nothing to remember, 'fact' is required." };
      let entityId = memEntityId;
      if (!entityId) {
        try {
          entityId = await resolveEntity(env, memBotId, { userId: user_id, email: user_email, displayName: display_name }, MEM_STAFF);
        } catch { /* fall through */ }
      }
      if (!entityId) return { error: "Could not resolve who to remember this for." };
      const object = input?.subject ? `${String(input.subject).trim()}: ${factText}` : factText;
      try {
        await assertFact(env, memBotId, {
          subjectId: entityId,
          predicate: "note",
          object: object.slice(0, 500),
          confidence: 1,
          critical: input?.important === true,
        }, MEM_STAFF);
        return {
          ok: true,
          remembered: object.slice(0, 200),
          retention: input?.important === true ? "kept indefinitely" : "kept about 90 days",
        };
      } catch (err) {
        return { error: `Could not save that: ${err?.message || String(err)}` };
      }
    };

    // On-demand GIF viewer. By default only the most-recent GIF is shown to the
    // bot; when the user asks about a different or older GIF, the bot passes
    // that GIF's Giphy/Tenor URL (from the channel history it can read) here to
    // actually SEE it. Returns an image block as a multimodal tool result.
    const viewGifTool = {
      name: "nexus_view_gif",
      description:
        "Look at a specific GIF by its Giphy/Tenor URL. Only the most recent GIF in a channel is " +
        "shown to you automatically; use this when the user asks about a DIFFERENT or OLDER GIF that " +
        "appears earlier in the conversation. Pass the giphy.com/tenor.com URL exactly as it appears " +
        "in the channel history. Returns the image so you can see it.",
      input_schema: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "The giphy.com or tenor.com URL of the GIF to view, copied from the channel history.",
          },
        },
        required: ["url"],
      },
    };
    const viewGifHandler = async (input) => {
      const url = input?.url;
      if (!url || !/\b(?:giphy\.com|tenor\.com)\//i.test(String(url))) {
        return { error: "Pass a giphy.com or tenor.com GIF URL from the conversation." };
      }
      const { blocks } = await fetchGifBlocks(env, [String(url)]);
      if (!blocks.length) {
        return { error: `Could not load the GIF at ${url} (fetch failed or unsupported).` };
      }
      return {
        toolResultContent: [
          blocks[0],
          { type: "text", text: "GIF loaded above. Describe or react to THIS GIF." },
        ],
      };
    };

    let mergedTools = [...(config.tools.definitions || []), channelHistoryTool, loadAttachmentTool, viewGifTool, rememberTool];
    let mergedHandlers = {
      ...(config.tools.handlers || {}),
      read_channel_history: channelHistoryHandler,
      nexus_load_attachment: loadAttachmentHandler,
      nexus_view_gif: viewGifHandler,
      remember: rememberHandler,
    };

    if (reportToolWanted) {
      const withReport = injectFleetviewReport(mergedTools, mergedHandlers, env, config.botName);
      mergedTools = withReport.tools;
      mergedHandlers = withReport.handlers;
    }
    if (pageReadWanted) {
      const withRead = injectBotsPageRead(mergedTools, mergedHandlers, env, pageReadWho);
      mergedTools = withRead.tools;
      mergedHandlers = withRead.handlers;
    }

    // ---- Fleet relay Gate 2: authority downgrade --------------------------
    // When this turn was triggered by ANOTHER BOT rather than a person, the
    // full tool set is replaced by that bot's relay allowlist (default deny,
    // lib/fleetRelay.js). A relay must never become a way to launder authority:
    // the sending bot has no CRM/Xero/S1 access, so a request from it must not
    // reach anything the sender could not have been trusted with directly.
    // The allowlist also omits message_bot, which is what enforces hop limit 1.
    if (requester_is_bot) {
      const gated = applyRelayToolPolicy({
        selfBot: config.botName,
        tools: mergedTools,
        handlers: mergedHandlers,
      });
      console.warn(
        `[fleetRelay] bot-originated turn for ${config.botName} from ${user_id} in ${channel_slug}: ` +
        `${mergedTools.length} tools downgraded to ${gated.tools.length} (${gated.allowed.join(", ") || "none"})`,
      );
      mergedTools = gated.tools;
      mergedHandlers = gated.handlers;
    }

    const modelOptions = {
      // Everything that changes between turns. Rides the newest user turn so it
      // sits BEHIND the cached history instead of invalidating it.
      sessionContext,
      // FleetView pins the resolved model explicitly so the turn and the usage
      // report agree. By default this is the same model as a Nexus turn; a
      // FLEETVIEW_MODEL override exists for anyone willing to trade answer
      // quality for spoken-turn latency (Sonnet costs ~1.6s to first token
      // where Haiku costs ~0.5s).
      ...(fleetView || spoken ? { model: effectiveModel } : {}),
      // Spoken lane: short output and a two-round tool budget. Spread only when
      // spoken so a normal turn's options object is exactly what it was.
      ...(spoken ? { maxTokens: pickMaxTokens(true), maxToolIterations: SPOKEN_TOOL_BUDGET } : {}),
      // Re-arm the typing indicator before every Anthropic POST so
      // long tool loops (>90s total) don't lose the indicator on the
      // DO TTL. The initial start is sent above; this catches turns
      // 2+. Best-effort: sendTyping never throws.
      onTurnStart: (turnIndex) => {
        if (turnIndex === 0) return; // already armed above
        if (fleetView) return; // no channel, no indicator, no round trip
        return sendTyping(env, channel_slug, "start", typingOptions);
      },
      onUsage: (usage) => { capturedUsage = usage; },
      // Record each executed tool call so we can persist an action
      // breadcrumb into history (conversation memory) and detect replies
      // that claim success without a backing write tool.
      onToolCall: (name, input, isError, result) => {
        toolTrace.push({ name, input, isError, result });
      },
    };

    try {
      mark("prompt_built");
      responseText = await callAnthropicWithTools(
        env,
        systemPromptWithFacts,
        history,
        mergedTools,
        mergedHandlers,
        { user_id, user_email, display_name, channel_slug, requester_is_bot },
        modelOptions,
      );
      mark("model");
    } catch (modelErr) {
      // The real error is reported either way. It used to live only in a
      // console.warn, so a fleet-wide model failure looked to everyone like a
      // run of unreadable images and nothing ever paged.
      console.error(`[handleChatMessage] model call failed on a media turn: ${modelErr.message}`);
      reportFleetError(env, {
        bot: config.botName,
        op: "handleChatMessage/media-turn",
        msg: modelErr.message,
        ctx: { channel_slug, media_blocks: mediaBlocks.length, media_rejection: isMediaRejection(modelErr) },
      }, nexusOptions).catch(() => { /* reporting must never mask the original error */ });

      // Only a genuine media rejection earns the text-only retry. Any other
      // failure rethrows, because telling the user their image was unreadable
      // when the real fault was a 500 or a bad cache breakpoint sends them off
      // re-posting a picture that was never the problem, and hides the outage.
      if (!mediaRetryText || !isMediaRejection(modelErr)) throw modelErr;
      history[history.length - 1] = {
        role: "user",
        content:
          `${mediaRetryText}\n\n[note: I could not open the attached image or file this turn ` +
          `(it may be too large, animated, or an unsupported format), so I am replying from the text only. ` +
          `Re-post a static image under 5 MB if you need me to actually look at it.]`,
      };
      responseText = await callAnthropicWithTools(
        env,
        systemPromptWithFacts,
        history,
        mergedTools,
        mergedHandlers,
        { user_id, user_email, display_name, channel_slug, requester_is_bot },
        modelOptions,
      );
    }
  } catch (err) {
    console.error("[handleChatMessage] pipeline error:", err.message);
    const snag = "Hit a snag running that one. Try again in a moment or check the worker logs.";
    try {
      if (fleetView) {
        await deliverFleetViewReply(env, {
          replyWebhook: reply_webhook,
          threadId: thread_id,
          botName: config.botName,
          homeChannelSlug: channel_slug,
          answer: snag,
          question: userText,
          askedBy: display_name,
          error: err.message || "pipeline error",
          nexusOptions,
          surface,
        });
      } else {
        await postToNexus(env, channel_slug, snag, nexusOptions);
      }
    } catch { /* ignore */ }
    return;
  } finally {
    // Always clear the typing indicator. The ChatRoom DO also auto-
    // clears on bot message arrival (so the user never sees "typing"
    // beneath the just-posted reply), but an explicit stop covers
    // error paths where no message is ever posted.
    if (typingHeartbeat) clearInterval(typingHeartbeat);
    try {
      await typing("stop");
    } catch { /* ignore */ }
  }

  if (capturedUsage && env.USAGE_REPORT_URL) {
    // Report the model this turn ACTUALLY ran on. Reading env.CLAUDE_MODEL here
    // reported the fleet default no matter what the turn used, which attributes
    // FleetView's Haiku spend to Sonnet and makes the cost math quietly wrong.
    const model = effectiveModel;
    fetch(env.USAGE_REPORT_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-internal-token": env.NEXUS_INTERNAL_TOKEN || "",
      },
      body: JSON.stringify({
        bot: config.botName || "unknown",
        model,
        input_tokens: capturedUsage.input_tokens,
        output_tokens: capturedUsage.output_tokens,
        cache_creation_input_tokens: capturedUsage.cache_creation_input_tokens,
        cache_read_input_tokens: capturedUsage.cache_read_input_tokens,
        channel_slug,
        surface: fleetView ? "fleetview" : "chat",
        ts: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }

  // ---- <action> block detection --------------------------------------------
  const actionMatch = responseText.match(actionRegex);
  let visibleResponse = responseText;
  // Descriptor of a HITL card staged this turn, recorded into the action
  // breadcrumb so the bot remembers next turn that it queued something.
  let stagedAction = null;

  if (actionMatch) {
    let action = null;
    try {
      action = JSON.parse(actionMatch[1].trim());
    } catch (err) {
      console.warn("[handleChatMessage] could not parse <action> JSON:", err.message);
    }

    visibleResponse = responseText.replace(actionRegex, "").trim();

    if (action) {
      try {
        await postApprovalCard(env, {
          action,
          channelSlug: channel_slug,
          requesterUserId: user_id,
          summary: action.description || null,
        }, {
          approvalSlug,
          nexusKeyEnvVar: config.nexusKeyEnvVar,
          callbackSecretEnvVar: config.callbackSecretEnvVar,
          workerBaseUrlEnvVar: config.workerBaseUrlEnvVar || "WORKER_BASE_URL",
          dbBinding: config.dbBinding,
        });
        stagedAction = {
          description: action.description || action.type || "action",
          channel: approvalSlug,
        };
        if (!visibleResponse) {
          const staged = `Response action sent to ${approvalSlug} for authorization. Risk: ${(action.risk || "?").toUpperCase()}`;
          // In FleetView the approval card still goes to the bot's HITL channel
          // only. The browser just gets told where to go approve it.
          if (fleetView) {
            visibleResponse = staged;
          } else {
            await postToNexus(env, channel_slug, staged, nexusOptions);
          }
        }
      } catch (err) {
        console.error("[handleChatMessage] HITL postApprovalCard error:", err.message);
      }
    }
  }

  // Defensive: the action breadcrumb we persist into history is labelled as a
  // private memory note, but a model can mimic patterns it sees in its own
  // prior turns. Strip any breadcrumb-style line from the VISIBLE reply so the
  // user never sees one even if the model regurgitates the format.
  visibleResponse = visibleResponse
    .replace(/^\s*\[actions you actually performed[^\]]*\]\s*$/gim, "")
    .trim();

  // Opt-in per bot: a code check on the finished reply against what the tools
  // actually did this turn (Jacob uses it so a CRM save no tool confirmed is
  // corrected before Brian reads it). The guarded text is what gets posted AND
  // remembered, so the next turn does not inherit the false claim.
  if (typeof config.guardReply === "function" && visibleResponse) {
    try {
      const guarded = config.guardReply(visibleResponse, toolTrace);
      if (typeof guarded === "string" && guarded !== visibleResponse) {
        // Memory keeps the raw reply (it may still hold an <action> block), so
        // carry over only what the guard added when it appended.
        const added = guarded.startsWith(visibleResponse) ? guarded.slice(visibleResponse.length) : `\n\n${guarded}`;
        responseText = `${responseText}${added}`;
        visibleResponse = guarded;
      }
    } catch (err) {
      console.error("[handleChatMessage] guardReply hook failed:", err.message);
    }
  }

  // ---- Persist + post final response ---------------------------------------
  // Persist a text-only marker of the attachments so future turns retain the
  // breadcrumb that a file was present even though the bytes themselves are
  // not re-fed into the next call (caching the LLM response on the prior turn
  // is enough; we don't want to base64-replay every PDF every turn).
  const attachmentBreadcrumb = Array.isArray(attachments) && attachments.length > 0
    ? `\n[attached on this turn: ${attachments.map((a) => `${a.filename || a.id} (${a.mime_type || "?"})`).join(", ")}]`
    : "";
  // Action breadcrumb: a compact, privacy-conscious record of what the bot
  // actually DID this turn (tool calls + any staged HITL card), appended to
  // the assistant turn in history only. It is never posted to Nexus, so the
  // user never sees it, but the bot reads it back next turn and stops
  // forgetting its own actions / claiming things it never did.
  const actionBreadcrumb = buildActionBreadcrumb(toolTrace, stagedAction);
  const assistantMemory = actionBreadcrumb
    ? `${responseText}\n\n${actionBreadcrumb}`
    : responseText;

  // FleetView answers BEFORE writing anything down. Two D1 writes and a
  // memory-service round trip sat between the finished answer and the delivery,
  // and on a spoken turn every one of those milliseconds is Brian listening to
  // silence. Persistence still happens, immediately below, just not while he
  // waits: nothing downstream of here depends on the answer having been sent.
  if (fleetView) {
    const answer = visibleResponse
      || "I worked through that but did not land on a clean answer. Give me one more detail or rephrase it and I will take another pass.";
    try {
      await deliverFleetViewReply(env, {
        replyWebhook: reply_webhook,
        threadId: thread_id,
        botName: config.botName,
        homeChannelSlug: channel_slug,
        answer,
        question: userText,
        askedBy: display_name,
        toolTrace,
        stagedAction,
        nexusOptions,
        surface,
        timings: { ...marks, total: Date.now() - t0, ...laneTimings(spoken, effectiveModel) },
      });
    } catch (err) {
      console.error("[handleChatMessage] fleetview delivery error:", err.message);
    }
  }

  try {
    await appendHistory(env, historyKey, "user", labeledUserText + attachmentBreadcrumb, { dbBinding: config.dbBinding });
    await appendHistory(env, historyKey, "assistant", assistantMemory, { dbBinding: config.dbBinding });
  } catch (err) {
    console.error("[handleChatMessage] history persist error:", err.message);
  }

  // Forward to centralized memory service (best-effort, no-op if MEMORY binding absent)
  if (env.MEMORY && config.botName) {
    try {
      await persistTurnPair(env, memBotId, {
        sessionId: historyKey,
        entityId: memEntityId,
        userText: labeledUserText,
        assistantText: responseText,
        channel: channel_slug,
      }, MEM_STAFF);
    } catch (err) {
      console.warn("[handleChatMessage] memory service persist:", err?.message);
    }
  }

  // Already answered above, before the writes.
  if (fleetView) return;

  if (visibleResponse) {
    try {
      await postToNexus(env, channel_slug, visibleResponse, nexusOptions);
    } catch (err) {
      console.error("[handleChatMessage] nexus post error:", err.message);
    }

    // Close the relay loop. A bot's reply only reaches the channel it was
    // addressed in, so without this the channel the request came FROM sees the
    // handoff leave and never sees it land. Best-effort and never fatal: the
    // real answer is already posted above.
    if (requester_is_bot) {
      await mirrorRelayReply({
        env,
        senderUserId: user_id,
        selfBot: config.botName,
        repliedInChannel: channel_slug,
        replyText: visibleResponse,
        nexusOptions,
      });
    }

    // Auto-listen: if the bot just asked a question, register a short-lived
    // "expecting reply" flag in KV so the next ambient message in this channel
    // is treated as directed at this bot without the user needing to re-@
    // anyone. Brian called this out 2026-05-20: having to @<bot> after every
    // turn is annoying when the bot itself just asked a follow-up.
    // TTL 10 min. One-shot: consumed on the next inbound ambient message.
    // Detect `?` followed by whitespace or end-of-string so query-string `?`
    // inside URLs (https://x.com/?q=foo) doesn't false-positive.
    if (/\?[!.)\]]*(\s|$)/.test(visibleResponse)) {
      const cacheBinding = config.cacheBinding || "CACHE";
      const cache = env[cacheBinding];
      if (cache && typeof cache.put === "function") {
        try {
          const key = `bot_listening:${config.botName}:${channel_slug}`;
          await cache.put(
            key,
            JSON.stringify({ since: Date.now(), asked_user_id: user_id }),
            { expirationTtl: 600 },
          );
        } catch (err) {
          console.warn(`[handleChatMessage] auto-listen KV put failed: ${err?.message}`);
        }
      }
    }
  } else if (!stagedAction) {
    // The model returned no text and we staged no HITL card. Posting nothing
    // leaves the user staring at a typing indicator that resolves to silence
    // (the failure mode behind Brian's dropped scheduling request). Post a
    // short, honest fallback so the turn never just vanishes.
    try {
      await postToNexus(
        env,
        channel_slug,
        "I worked through that but did not land on a clean answer. Give me one more detail or rephrase it and I will take another pass.",
        nexusOptions,
      );
    } catch (err) {
      console.error("[handleChatMessage] fallback post error:", err.message);
    }
  }

}

/**
 * Handle POST /api/internal/chat-message
 *
 * @param {Request} request - Inbound CF Workers Request
 * @param {object} env - CF Workers environment bindings
 * @param {ExecutionContext} ctx - CF Workers execution context
 * @param {object} config - Per-bot configuration (see SPEC.md)
 * @returns {Promise<Response>}
 */
/**
 * Chat-message callback entry point.
 *
 * Establishes the provenance context for the whole turn. Every cron runner is
 * wrapped by its caller, but this handler was not, so any post made directly in
 * its body (rather than inside runLlmPipeline / the
 * !command scope, which wrap themselves) resolved provenance to null. Nexus
 * rejects those with a 400, and the failure is invisible: no message appears
 * and the typing indicator never clears, so the bot looks like it is thinking
 * forever. That is what stopped Maxwell answering Hank's mentions on
 * 2026-08-03. Inner scopes still override this with their own slug
 * (user-command for !cmds), since withProvenance nests.
 *
 * @param {Request} request
 * @param {object} env
 * @param {object} ctx
 * @param {object} config - bot config
 * @returns {Promise<Response>}
 */
export async function handleChatMessage(request, env, ctx, config) {
  return withProvenance("mention-reply", () => handleChatMessageInner(request, env, ctx, config));
}

async function handleChatMessageInner(request, env, ctx, config) {
  // ---- 1. Read raw body ----------------------------------------------------
  let rawBody;
  try {
    rawBody = await request.text();
  } catch {
    return json({ success: false, error: "Could not read body" }, 400);
  }

  // ---- 2. Verify HMAC ------------------------------------------------------
  // Inbound HMAC secret comes from callbackSecretEnvVar when set (modern
  // two-secret pattern: callbackSecret inbound + nexusKey outbound), or
  // falls back to nexusKeyEnvVar (legacy single-secret pattern used by
  // robert-worker, ROBERT_NEXUS_KEY does double duty there).
  const inboundSecretEnvVar = config.callbackSecretEnvVar || config.nexusKeyEnvVar;
  const secret = env[inboundSecretEnvVar];
  const authorized = await verifyNexusSignature(secret, rawBody, request.headers);
  if (!authorized) {
    return new Response("Unauthorized", { status: 401 });
  }

  // ---- 3. Parse JSON -------------------------------------------------------
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ success: false, error: "Invalid JSON" }, 400);
  }

  // ---- 4. Validate required fields -----------------------------------------
  const {
    message_id,
    user_id,
    user_email,
    display_name,
    body: msgBody,
    channel_slug,
    trigger_type,
    reply_to,
    attachments,
    // Set by nexus-app from users.is_bot on the message author. Drives the
    // fleet-relay authority downgrade (Gate 2): a turn triggered by another
    // bot runs against a default-deny tool allowlist, never the full set.
    // Absent on older nexus-app builds, in which case the bot_ id prefix is
    // the fallback, but the explicit flag is authoritative when present.
    author_is_bot,
    // FleetView dispatch (fleet.blackravenit.com). Absent on Nexus traffic,
    // which keeps the default "nexus" delivery path. See lib/fleetviewDelivery.js.
    source,
    reply_webhook,
    thread_id,
    // Another app's window onto the bot, such as "crm", and what its user has open.
    surface,
    surface_context,
    // FleetView voice lane flags: voice === true or reply_style === "spoken".
    voice,
    reply_style,
    // When Nexus/FleetView sent this. Used only to measure how long the job
    // waited for the LlmRoom alarm to fire.
    timestamp,
  } = payload || {};

  const requesterIsBot =
    typeof author_is_bot === "boolean"
      ? author_is_bot
      : typeof user_id === "string" && user_id.startsWith("bot_");

  // user_id + channel_slug are always required. Body is optional when at
  // least one attachment was supplied (drag-and-drop a PDF with no caption);
  // the post-strip empty-text branch below produces a placeholder so the
  // LLM still gets meaningful userText. Rejecting empty-body up-front here
  // dropped attachment-only PDF drops on the floor (bug 2026-05-12).
  const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
  if (!user_id || !channel_slug) {
    return json({ success: false, error: "Missing required fields: user_id, channel_slug" }, 400);
  }
  if (!msgBody && !hasAttachments) {
    return json({ success: false, error: "Missing required field: body (or attachments)" }, 400);
  }

  const historyKey = `nexus:${user_id}`;

  // ---- 5. Strip @mention tokens --------------------------------------------
  // Strip only the bot's own @mention tokens. All other @tokens (e.g. @me,
  // @channel, @colleague) are preserved so the LLM sees the full user intent.
  // An empty body is fine when the user attached files (drag-and-drop +
  // @mention, no caption). Fall through to the LLM with a placeholder.
  let userText = stripMention(msgBody || "", config.botName);
  if (!userText) {
    if (hasAttachments) {
      userText = "(no caption, please read the attached files)";
    } else if (trigger_type === "mention") {
      // A bare @mention with no other text is a "catch up and act" ping.
      // Dispatch anyway and tell the LLM to read the recent channel messages
      //, the user pinged to point at what they just said, not to say nothing.
      userText = "(I was @-mentioned with no other text, read the recent messages in this channel and act on what was just asked.)";
    } else {
      return json({ success: false, error: "Empty message after stripping mention" }, 400);
    }
  }

  // ---- 6. !cmd dispatch (BEFORE the ambient gate) --------------------------
  // Collect the full known-verbs set: foundation + any bot-specific command
  // keys from config.commands. parseCommand uses this to filter false matches.
  const botCommandVerbs = config.commands ? Object.keys(config.commands) : [];
  const allKnownVerbs = new Set([...FOUNDATION_VERBS, ...botCommandVerbs]);

  const parsed = parseCommand(userText, allKnownVerbs);
  if (parsed) {
    const { verb, args } = parsed;

    const nexusOptions = { nexusKeyEnvVar: config.nexusKeyEnvVar };

    // Build per-request foundation handlers (close over env + userId)
    const foundationHandlers = buildFoundationHandlers(
      env, user_id, historyKey, channel_slug, config, nexusOptions
    );

    // Merge: foundation first, bot-specific OVERRIDES foundation slots.
    // This lets each bot supply a richer custom handler (e.g. dexter's
    // !status with D1 row counts + cron last-runs) and fall back to
    // foundation's simple default when no custom version is registered.
    const mergedHandlers = { ...foundationHandlers, ...config.commands };

    const handler = mergedHandlers[verb];
    if (handler) {
      // Channel ownership / explicit-address gate:
      //   1. trigger_type==="mention", user @-mentioned THIS bot explicitly,
      //      so they clearly want this bot to handle the !cmd no matter the
      //      channel. (Only the mentioned bot receives a "mention" callback,
      //      so this doesn't cause duplicate replies from other ambient bots.)
      //   2. Channel name matches botName or starts with `${botName}-`, or is
      //      listed in config.commandChannels.
      // The ownership-only gate was producing dead silence when users typed
      // "@<bot> !fleet" (or any !cmd) in a general-purpose channel, since
      // every bot would skip with "channel not owned". Bypass on explicit
      // mention restores the natural UX without re-introducing fleet-wide
      // ambient duplicate replies.
      const botName = config.botName;
      const extra = Array.isArray(config.commandChannels) ? config.commandChannels : [];
      const explicitlyMentioned = trigger_type === "mention";
      const ownsChannel =
        explicitlyMentioned ||
        channel_slug === botName ||
        channel_slug.startsWith(`${botName}-`) ||
        extra.includes(channel_slug);
      if (!ownsChannel) {
        console.log(`[${botName}] skipping !${verb} in ${channel_slug}, channel not owned`);
        return new Response(JSON.stringify({ ok: true, skipped: "channel_not_owned", verb, channel_slug }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      // Bot display name drives the bangReport title line. Per-row colors
      // were removed 2026-05-17, the renderer paints left-border from
      // msg.provenance, not from anything the bot computes.
      const botDisplayName = config.persona?.displayName || config.botName || "Bot";

      let replied = false;
      /**
       * Wrap the FIRST reply of a !command in a bangReport so every bot's
       * command output renders as the same monospace code-block format
       * (the "Dexter !status" look). Subsequent replies in the same
       * dispatch post raw so the title line doesn't repeat. The renderer
       * paints the left-border accent from msg.provenance (user-command =
       * green): the bot does not pick a color here.
       *
       * Handlers can pass { embed: false } as a legacy escape hatch to
       * emit raw text bypassing the bangReport wrap. Pre-2026-05-17 callers
       * that produced their own bangReport (handler body starts with ```)
       * still pass through verbatim so we don't double-wrap.
       */
      let isFirstReply = true;
      const botFirstWord = String(botDisplayName || "Bot").split(/\s+/)[0];
      // A !command typed in FleetView has no channel to answer into. Collect
      // every ctx.reply() and ship the joined output back over the webhook when
      // the handler finishes, so !status behaves the same on both surfaces.
      const cmdIsFleetView = isFleetViewSource(source);
      const fleetViewReplies = [];
      const cmdCtx = {
        verb,
        args,
        reply: async (text, options = {}) => {
          replied = true;
          const useWrap = options.embed !== false;
          const body = String(text ?? "");
          let finalText;
          if (!useWrap) {
            finalText = body;
          } else if (isFirstReply) {
            const trimmed = body.trimStart();
            if (trimmed.startsWith("```")) {
              // Handler already produced a bangReport, emit verbatim.
              finalText = body;
            } else {
              finalText = bangReport({
                botName: botFirstWord,
                verb,
                args,
                sections: [body],
              });
            }
          } else {
            finalText = body;
          }
          isFirstReply = false;
          if (cmdIsFleetView) {
            fleetViewReplies.push(finalText);
            return;
          }
          await postToNexus(env, channel_slug, finalText, nexusOptions);
        },
        user_id,
        display_name,
        channel_slug,
        env,
      };
      // Run the command handler in ctx.waitUntil so the HTTP response
      // returns 202 immediately. Commands like !device-count call external
      // APIs (Ninja, Pax8) and post multiple messages, total wall time
      // can exceed Nexus's 8-second inbound fetch timeout. Returning 202
      // before the handler runs prevents Nexus from aborting and
      // potentially re-dispatching the callback, which was causing
      // duplicate message storms (bug 2026-05-13).
      ctx.waitUntil(
        withProvenance("user-command", async () => {
          let cmdError = null;
          try {
            await handler(cmdCtx);
          } catch (err) {
            cmdError = err.message;
            console.error(`[handleChatMessage] command error !${verb}:`, err.message);
            if (cmdIsFleetView) {
              fleetViewReplies.push(`Command error: ${err.message}`);
            } else if (!replied) {
              // Surface command errors as a bangReport so the visual contract
              // holds even when a handler throws.
              await postToNexus(
                env,
                channel_slug,
                bangReport({
                  botName: botFirstWord,
                  verb,
                  args,
                  sections: [`Command error: ${err.message}`],
                }),
                nexusOptions,
              ).catch(() => {});
            }
          }

          if (cmdIsFleetView) {
            const joined = fleetViewReplies.join("\n\n").trim();
            await deliverFleetViewReply(env, {
              replyWebhook: reply_webhook,
              threadId: thread_id,
              botName: config.botName,
              homeChannelSlug: channel_slug,
              answer: joined || `!${verb} produced no output.`,
              question: msgBody,
              askedBy: display_name,
              error: cmdError,
              nexusOptions,
              surface,
            }).catch((err) => {
              console.error(`[handleChatMessage] fleetview command delivery error !${verb}:`, err?.message);
            });
          }
        })
      );
      return json({ success: true, queued: true }, 202);
    }
    // Unknown !command falls through to LLM
  }

  // ---- 7b. Ambient gate (checked AFTER !cmd so explicit commands always pass) -
  if (trigger_type === "ambient") {
    // Auto-listen bypass: if this bot recently posted a question in this
    // channel, treat the next inbound ambient message as directed at the
    // bot. KV key `bot_listening:<botName>:<channel_slug>` is set in
    // runLlmPipeline post-reply when the bot's response contains `?`.
    // Skip when (a) the author is itself a bot (don't bot-to-bot chain off
    // questions) or (b) the message @s a DIFFERENT bot explicitly (defer to
    // that bot's directed dispatch). Otherwise, consume the key and skip
    // the ambient trigger fn so the LLM pipeline runs.
    let autoListenBypass = false;
    const authorIsBot = typeof user_id === "string" && user_id.startsWith("bot_");
    if (!authorIsBot) {
      const cacheBinding = config.cacheBinding || "CACHE";
      const cache = env[cacheBinding];
      if (cache && typeof cache.get === "function") {
        try {
          const key = `bot_listening:${config.botName}:${channel_slug}`;
          const flag = await cache.get(key);
          if (flag) {
            const myBot = String(config.botName || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const myMentionRe = myBot ? new RegExp(`@(?:bot_)?${myBot}\\b`, "i") : null;
            const otherBotMentionRe = /@(?:bot_)?(?:courtney|dexter|jacob|maxwell|moxie|robert|wren|kate)\b/i;
            const text = msgBody || "";
            const mentionsOther =
              otherBotMentionRe.test(text) && !(myMentionRe && myMentionRe.test(text));
            if (!mentionsOther) {
              autoListenBypass = true;
              await cache.delete(key).catch(() => {});
              console.log(`[handleChatMessage] auto-listen fired for ${config.botName} in #${channel_slug}`);
            }
          }
        } catch (err) {
          console.warn(`[handleChatMessage] auto-listen KV check failed: ${err?.message}`);
        }
      }
    }

    if (!autoListenBypass) {
      const ambientFn = config.triggers?.ambient;
      const meta = {
        attachments: Array.isArray(attachments) ? attachments : [],
        channel_slug,
      };
      if (ambientFn && !ambientFn(msgBody || "", reply_to ?? null, null, meta)) {
        return json({ success: true, skipped: true });
      }
    }
  }

  // ---- 8. Deferred LLM pipeline -------------------------------------------
  // The tool-use loop routinely runs 30+ seconds (multimodal PDFs, big Xero
  // queries). ctx.waitUntil has a ~30s wall-clock ceiling; over that it gets
  // cancelled and the bot never posts a reply. Hand the work to the LlmRoom
  // Durable Object which queues the job and processes it in an alarm handler
  // with no waitUntil ceiling. The DO binding is named via config.llmRoomBinding
  // (default LLM_ROOM); falls back to inline waitUntil if the binding is
  // missing so legacy bots without DO wiring still work.
  const labeledUserText = `${display_name || user_id} (uid:${user_id}): ${annotateGifBody(userText)}`;
  const llmJob = {
    message_id,
    user_id,
    user_email,
    display_name,
    channel_slug,
    userText,
    labeledUserText,
    historyKey,
    attachments,
    requester_is_bot: requesterIsBot,
    // Pass reply_to so the LLM pipeline posts into the same thread.
    // undefined is omitted by JSON.stringify so no-thread messages stay clean.
    reply_to: reply_to || undefined,
    provenance: "mention-reply",
    // When the question was dispatched, so the pipeline can report how long it
    // sat in the DO queue before the alarm actually fired.
    dispatched_at: timestamp || Date.now(),
    // Carried through the LlmRoom DO job payload so the pipeline knows to
    // deliver the answer back to FleetView instead of into the channel.
    source: source || undefined,
    reply_webhook: reply_webhook || undefined,
    thread_id: thread_id || undefined,
    surface: surface || undefined,
    surface_context: surface_context || undefined,
    // Spoken fast lane; omitted when false so normal jobs are unchanged.
    spoken: isSpokenRequest({ voice, reply_style }) || undefined,
  };

  ctx.waitUntil(dispatchLlmJob(env, historyKey, llmJob, config));

  return json({ success: true, queued: true }, 202);
}
