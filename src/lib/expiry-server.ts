import "server-only";

// Termin znikania: expires_ts (sekundy uniksowe) jest rozstrzygający. expires_at to czas lokalny bazy, który przy
// jesiennej zmianie czasu powtarza się przez godzinę — używamy go tylko dla wierszy zapisanych przez starą wersję.
// To samo robi ws-server (sweep.mjs).
/** Warunek SQL: wiadomość nie wygasła. `a` = alias tabeli z kropką albo pusty. */
// MySQL 8.0.36 can reuse the first UNIX_TIMESTAMP() cutoff in a prepared integer comparison.
// Compare the computed deadline so every execution uses the current time.
export const liveSql = (a = "") => `(COALESCE(${a}expires_ts, UNIX_TIMESTAMP(${a}expires_at)) > UNIX_TIMESTAMP() OR (${a}expires_ts IS NULL AND ${a}expires_at IS NULL))`;
/** Wyrażenie SQL: termin jako czas uniksowy albo NULL. */
export const expiresUnixSql = (a = "") => `COALESCE(${a}expires_ts, UNIX_TIMESTAMP(${a}expires_at))`;
