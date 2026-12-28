import "server-only";

/**
 * Ile ostatnio używanych urządzeń konta bierze udział w szyfrowaniu grup. Starszych nie kasujemy, ale nie dostają
 * nowych kopert — bez tego jedna osoba tysiącem rejestracji blokowałaby wymianę klucza w swoich grupach.
 */
export const MAX_ACTIVE_DEVICES = 20;

/**
 * Podzapytanie: aktywne urządzenia członków rozmowy (id, user_id, x25519). Parametr: id rozmowy.
 * Urządzenie odświeża last_seen_at przy każdym starcie aplikacji, więc używane zawsze mieści się w limicie.
 */
export const ACTIVE_MEMBER_DEVICES = `
  (SELECT x.id, x.user_id, x.x25519 FROM (
     SELECT d.id, d.user_id, dk.identity_x25519 AS x25519,
            ROW_NUMBER() OVER (PARTITION BY d.user_id ORDER BY COALESCE(d.last_seen_at, d.created_at) DESC, d.created_at DESC, d.id) AS n
       FROM conversation_members cm
       JOIN devices d ON d.user_id = cm.user_id
       JOIN device_keys dk ON dk.device_id = d.id
      WHERE cm.conversation_id = ?) x
    WHERE x.n <= ${MAX_ACTIVE_DEVICES})`;
