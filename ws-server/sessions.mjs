/** Uwierzytelnienie gniazda: jednorazowy bilet z Redisa albo cookie; w obu wypadkach sesja musi żyć w bazie. */
import { createHash } from "node:crypto";
import { jwtVerify } from "jose";

export const REVOKED_CHANNEL = "sess:revoked";
const sha256hex = (s) => createHash("sha256").update(s).digest("hex");

function parseCookie(header, name) {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k !== name) continue;
    try {
      return decodeURIComponent(v.join("="));
    } catch {
      return null;
    }
  }
  return null;
}

/** Bilet działa raz (GETDEL). W Redisie leży tylko jego hash i hash sesji. */
async function fromTicket(redis, reqUrl) {
  let ticket = null;
  try {
    ticket = new URL(reqUrl, "http://localhost").searchParams.get("ticket");
  } catch {
    return null;
  }
  if (!ticket || ticket.length > 512) return null;
  const raw = await redis.getdel(`wst:${sha256hex(ticket)}`);
  if (!raw) return null;
  try {
    const { uid, sidHash } = JSON.parse(raw);
    return typeof uid === "string" && typeof sidHash === "string" ? { userId: uid, sidHash } : null;
  } catch {
    return null;
  }
}

async function fromCookie(secret, header) {
  const token = parseCookie(header, "szyfr_session");
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret, { algorithms: ["HS256"] });
    if (payload.typ !== "session" || !payload.ver) return null;
    if (typeof payload.sid !== "string" || !payload.sid || typeof payload.uid !== "string") return null;
    return { userId: payload.uid, sidHash: sha256hex(payload.sid) };
  } catch {
    return null;
  }
}

/** Które z podanych sesji (hashy) są nadal ważne. */
export async function liveSessions(db, sidHashes) {
  const live = new Map(); // sidHash -> userId
  for (let i = 0; i < sidHashes.length; i += 500) {
    const [rows] = await db.query(
      `SELECT s.id, s.user_id FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id IN (?) AND s.revoked_at IS NULL AND s.expires_at > NOW() AND u.email_verified = 1`,
      [sidHashes.slice(i, i + 500)],
    );
    for (const r of rows) live.set(r.id, r.user_id);
  }
  return live;
}

/**
 * Zwraca { userId, sidHash } albo null (brak ważnej sesji).
 * Awaria bazy/Redisa to wyjątek, nie null — klient nie może jej pomylić z wylogowaniem.
 */
export async function authenticate({ db, redis, secret, req, origin }) {
  const isLive = async (id) => id && (await liveSessions(db, [id.sidHash])).get(id.sidHash) === id.userId;
  const byTicket = await fromTicket(redis, req.url);
  if (await isLive(byTicket)) return byTicket;
  // Cookie przeglądarka dołącza też do gniazda otwartego z innej strony tej samej domeny (SameSite tego nie blokuje),
  // więc wymagamy naszego Origin. Bilet tego nie potrzebuje: wydaje go tylko nasze API.
  if (req.headers.origin !== origin) return null;
  const byCookie = await fromCookie(secret, req.headers.cookie || "");
  if (await isLive(byCookie)) return byCookie;
  return null;
}
