const PIXEL = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), (char) => char.charCodeAt(0));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { "Cache-Control": "no-store" };
const encoder = new TextEncoder();

function error(status, detail) {
  return Response.json({ detail }, { status, headers: NO_STORE });
}

async function authorized(request, secret) {
  if (!secret || secret.length < 32) return false;
  const supplied = request.headers.get("Authorization") ?? "";
  const [expectedHash, suppliedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(`Bearer ${secret}`)),
    crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
  ]);
  return crypto.subtle.timingSafeEqual(expectedHash, suppliedHash);
}

function automaticRequest(headers) {
  const purpose = ["purpose", "sec-purpose", "x-purpose", "x-moz"].map((name) => headers.get(name) ?? "").join(" ");
  return /bot|crawler|scanner|safelinks|proofpoint|mimecast/i.test(headers.get("User-Agent") ?? "")
    || /prefetch|prerender|preview/i.test(purpose);
}

function normalizeTarget(entry) {
  if (typeof entry?.token !== "string" || !UUID.test(entry.token)) {
    throw new TypeError("A UUID token is required");
  }
  const token = entry.token.toLowerCase();
  if (entry.destination == null) return { token, destination: null };
  if (typeof entry.destination !== "string" || entry.destination.length > 4096
    || /[\u0000-\u0020\u007f\\]/.test(entry.destination)) {
    throw new TypeError("An HTTP(S) article URL is required");
  }
  const url = new URL(entry.destination);
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.href.length > 4096) {
    throw new TypeError("An HTTP(S) article URL is required");
  }
  return { token, destination: url.href };
}

async function registerTargets(request, db) {
  let targets;
  try {
    const body = await request.json();
    if (!Array.isArray(body?.targets) || body.targets.length < 1 || body.targets.length > 256) {
      return error(422, "Register between 1 and 256 targets");
    }
    targets = body.targets.map(normalizeTarget);
  } catch {
    return error(422, "Invalid target registration");
  }
  try {
    await db.prepare(`
      INSERT INTO targets (token, destination)
      SELECT json_extract(value, '$.token'), json_extract(value, '$.destination')
      FROM json_each(?) WHERE 1
      ON CONFLICT(token) DO UPDATE SET destination = excluded.destination
      WHERE targets.destination IS NOT excluded.destination
    `).bind(JSON.stringify(targets)).run();
  } catch (cause) {
    if (String(cause).includes("tracking_target_conflict")) {
      return error(409, "Token already has another target");
    }
    throw cause;
  }
  return new Response(null, { status: 204, headers: NO_STORE });
}

function wholeNumber(value, fallback, min, max) {
  if (value === null) return fallback;
  if (!/^\d+$/.test(value)) return NaN;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : NaN;
}

async function readEvents(url, db) {
  const after = wholeNumber(url.searchParams.get("after"), 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = wholeNumber(url.searchParams.get("limit"), 500, 1, 500);
  if (Number.isNaN(after) || Number.isNaN(limit)) return error(422, "Invalid feed cursor or limit");
  const { results } = await db.prepare(`
    SELECT id, kind, token, occurred_at FROM events WHERE id > ? ORDER BY id LIMIT ?
  `).bind(after, limit).all();
  return Response.json({ events: results }, { headers: NO_STORE });
}

async function recordClick(db, token) {
  try {
    await db.prepare("INSERT INTO events (kind, token, occurred_at) VALUES ('click', ?, ?)")
      .bind(token, new Date().toISOString()).run();
  } catch {
    console.warn("Unable to record a click");
  }
}

async function clickArticle(method, headers, token, db, ctx) {
  const row = await db.prepare("SELECT destination FROM targets WHERE token = ?").bind(token).first();
  if (!row?.destination) return error(404, "Article link not found");
  if (method === "GET"
    && /mozilla\/5\.0/i.test(headers.get("User-Agent") ?? "")
    && (headers.get("Sec-Fetch-Mode") ?? "navigate") === "navigate"
    && (headers.get("Sec-Fetch-Dest") ?? "document") === "document"
    && !automaticRequest(headers)) {
    ctx.waitUntil(recordClick(db, token));
  }
  return new Response(null, {
    status: 302,
    headers: { ...NO_STORE, "Referrer-Policy": "no-referrer", "Location": row.destination },
  });
}

async function openPixel(method, headers, token, db) {
  if (method === "GET" && !automaticRequest(headers)) {
    try {
      await db.prepare(`
        INSERT OR IGNORE INTO events (kind, token, occurred_at)
        SELECT 'open', token, ? FROM targets WHERE token = ? AND destination IS NULL
      `).bind(new Date().toISOString(), token).run();
    } catch {
      console.warn("Unable to record an open");
    }
  }
  return new Response(method === "HEAD" ? null : PIXEL, {
    headers: { "Content-Type": "image/gif", "Cache-Control": "private, no-store" },
  });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { method, headers } = request;
    try {
      if (method === "GET" && url.pathname === "/health") {
        await env.DB.prepare("SELECT 1 FROM targets LIMIT 1").first();
        return Response.json({ status: "ok" }, { headers: NO_STORE });
      }
      if (method === "POST" && url.pathname === "/v1/targets") {
        if (!(await authorized(request, env.RELAY_API_TOKEN))) return error(401, "Unauthorized");
        return await registerTargets(request, env.DB);
      }
      if (method === "GET" && url.pathname === "/v1/events") {
        if (!(await authorized(request, env.RELAY_API_TOKEN))) return error(401, "Unauthorized");
        return await readEvents(url, env.DB);
      }
      if (method === "GET" || method === "HEAD") {
        const click = /^\/r\/([^/]+)$/.exec(url.pathname);
        const open = /^\/o\/([^/]+)\.gif$/.exec(url.pathname);
        if (click && UUID.test(click[1])) return await clickArticle(method, headers, click[1].toLowerCase(), env.DB, ctx);
        if (open && UUID.test(open[1])) return await openPixel(method, headers, open[1].toLowerCase(), env.DB);
      }
      return error(404, "Not found");
    } catch {
      console.warn("Tracking storage unavailable");
      return error(503, "Tracking storage unavailable");
    }
  },
};
