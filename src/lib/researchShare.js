// =============================================================================
// lib/researchShare.js, URL grounding helpers for web-search replies
//
// A URL the model "remembered" instead of one a web_search call returned is a
// hallucination risk. These pure helpers collect the URLs a search actually
// returned and verify, repair, or strip any URL in model output against them.
//
// Exports:
//   collectSearchResultUrls / verifySharedUrl / recoverGroundedUrl /
//   groundUrlsInText / parseResearchJson (all pure)
// =============================================================================

/**
 * Collect every URL that the web_search tool actually returned, from both
 * web_search_tool_result blocks and text-block citations. These are the only
 * URLs a share is allowed to carry.
 *
 * @param {Array} content - Anthropic response content blocks
 * @returns {string[]} URLs seen in real search results
 */
export function collectSearchResultUrls(content) {
  const urls = [];
  for (const block of content || []) {
    if (block?.type === "web_search_tool_result" && Array.isArray(block.content)) {
      for (const item of block.content) {
        if (item?.type === "web_search_result" && typeof item.url === "string") {
          urls.push(item.url);
        }
      }
    }
    if (block?.type === "text" && Array.isArray(block.citations)) {
      for (const cite of block.citations) {
        if (typeof cite?.url === "string") urls.push(cite.url);
      }
    }
  }
  return urls;
}

/**
 * Normalize a URL for grounding comparison: lowercase host, drop trailing
 * slash, ignore hash. Query strings are kept because they can be load-bearing
 * (e.g. video ids).
 *
 * @param {string} raw
 * @returns {string|null} normalized form, or null when unparseable
 */
function normalizeUrl(raw) {
  try {
    const u = new URL(raw);
    const path = u.pathname.replace(/\/+$/, "");
    return `${u.protocol}//${u.host.toLowerCase()}${path}${u.search}`;
  } catch {
    return null;
  }
}

/**
 * True when the URL the model wants to share is one it actually saw in the
 * search results. Exact match first, then normalized match.
 *
 * @param {string} url - URL the model returned
 * @param {string[]} resultUrls - URLs collected from real search results
 * @returns {boolean}
 */
export function verifySharedUrl(url, resultUrls) {
  if (typeof url !== "string" || !url) return false;
  if (resultUrls.includes(url)) return true;
  const target = normalizeUrl(url);
  if (!target) return false;
  return resultUrls.some(r => normalizeUrl(r) === target);
}

/**
 * Recover the real result URL behind a near-miss claim. Haiku sometimes garbles
 * a result URL when copying it into the share (observed live: a real article
 * URL with a duplicated syllable appended). When the claimed URL is on the same
 * host as a real result and shares almost its entire normalized prefix, the
 * REAL result URL is returned so the share carries what search actually saw.
 * Anything less similar stays unrecoverable: the caller must refuse.
 *
 * @param {string} claimedUrl - URL the model returned
 * @param {string[]} resultUrls - URLs collected from real search results
 * @returns {string|null} the real result URL, or null when no safe match
 */
export function recoverGroundedUrl(claimedUrl, resultUrls) {
  const claimed = normalizeUrl(claimedUrl);
  if (!claimed) return null;
  let claimedHost;
  try {
    claimedHost = new URL(claimed).host;
  } catch {
    return null;
  }
  let best = null;
  for (const raw of resultUrls) {
    const norm = normalizeUrl(raw);
    if (!norm) continue;
    let host;
    try {
      host = new URL(norm).host;
    } catch {
      continue;
    }
    if (host !== claimedHost) continue;
    let prefixLen = 0;
    const max = Math.min(norm.length, claimed.length);
    while (prefixLen < max && norm[prefixLen] === claimed[prefixLen]) prefixLen++;
    // The shared prefix must cover nearly all of BOTH forms; that means the
    // model reproduced the real URL modulo a small tail garble.
    if (prefixLen >= norm.length * 0.9 && prefixLen >= claimed.length * 0.8) {
      if (!best || prefixLen > best.prefixLen) best = { url: raw, prefixLen };
    }
  }
  return best ? best.url : null;
}

/**
 * Parse the strict-JSON share payload out of the model's final text, tolerating
 * markdown fences and stray prose around the object.
 *
 * @param {string} text - concatenated text blocks from the response
 * @returns {{ title: string, url: string, post: string }}
 */
export function parseResearchJson(text) {
  const cleaned = (text || "").replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("[researchShare] no JSON object in model output");
  }
  let parsed;
  try {
    parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch (err) {
    throw new Error(`[researchShare] share JSON parse failed: ${err.message}`);
  }
  for (const field of ["title", "url", "post"]) {
    if (typeof parsed[field] !== "string" || !parsed[field].trim()) {
      throw new Error(`[researchShare] share JSON missing "${field}"`);
    }
  }
  return { title: parsed.title.trim(), url: parsed.url.trim(), post: parsed.post.trim() };
}

/**
 * Ground every URL in a free-form chat reply against an allowlist of URLs the
 * model actually saw (web_search results + links already present in the
 * conversation). Grounded URLs stay, near-miss garbles are repaired to the
 * real result URL, and anything else (a URL recalled from training data) is
 * stripped.
 *
 * @param {string} text - candidate reply text
 * @param {string[]} allowedUrls - URLs from search results / conversation
 * @returns {{ text: string, dropped: string[] }} cleaned text + removed URLs
 */
export function groundUrlsInText(text, allowedUrls) {
  const dropped = [];
  if (typeof text !== "string" || !text) return { text: text || "", dropped };
  const urlRe = /https?:\/\/[^\s)\]}"'<>]+/g;
  const cleaned = text.replace(urlRe, (match) => {
    // Trailing sentence punctuation is not part of the URL.
    const trimmed = match.replace(/[.,;:!?]+$/, "");
    const tail = match.slice(trimmed.length);
    if (verifySharedUrl(trimmed, allowedUrls)) return match;
    const recovered = recoverGroundedUrl(trimmed, allowedUrls);
    if (recovered) return recovered + tail;
    dropped.push(trimmed);
    return "";
  });
  return { text: cleaned.replace(/[ \t]{2,}/g, " ").trim(), dropped };
}
