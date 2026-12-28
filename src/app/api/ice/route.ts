import { currentUser } from "@/lib/auth";
import { ok, bad } from "@/lib/http";
import { createHmac } from "node:crypto";

export const dynamic = "force-dynamic";

// Konfiguracja ICE dla połączeń WebRTC (głos/ekran).
// STUN jest zawsze. TURN tylko gdy skonfigurowany w .env:
//   TURN_URL=turn:host:3478 (można podać kilka po przecinku, także turns:host:5349)
//   oraz albo TURN_SECRET=... (coturn use-auth-secret, poświadczenia czasowe),
//   albo TURN_USER=... TURN_PASS=... (poświadczenia statyczne).
export async function GET() {
  const u = await currentUser();
  if (!u) return bad("unauthorized", 401);

  const iceServers: RTCIceServer[] = [
    { urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] },
  ];

  const turnUrls = (process.env.TURN_URL || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (turnUrls.length) {
    if (process.env.TURN_SECRET) {
      // Poświadczenia czasowe (ważne ~12 h). username = "<expiry>:<userId>".
      const ttl = 12 * 3600;
      const expiry = Math.floor(Date.now() / 1000) + ttl;
      const username = `${expiry}:${u.id}`;
      const credential = createHmac("sha1", process.env.TURN_SECRET).update(username).digest("base64");
      iceServers.push({ urls: turnUrls, username, credential });
    } else if (process.env.TURN_USER && process.env.TURN_PASS) {
      iceServers.push({ urls: turnUrls, username: process.env.TURN_USER, credential: process.env.TURN_PASS });
    }
  }

  return ok({ iceServers });
}
