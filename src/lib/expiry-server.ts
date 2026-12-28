import "server-only";

// Termin znikania: expires_ts (sekundy uniksowe) jest rozstrzygający. expires_at to czas lokalny bazy, który przy
// jesiennej zmianie czasu powtarza się przez godzinę — używamy go tylko dla wierszy zapisanych przez starą wersję.
// To samo robi ws-server (sweep.mjs).
/** Warunek SQL: wiadomość nie wygasła. `a` = alias tabeli z kropką albo pusty. */
export const liveSql = (a = "") => `COALESCE(${a}expires_ts > UNIX_TIMESTAMP(), ${a}expires_at > NOW(), 1)`;
/** Wyrażenie SQL: termin jako czas uniksowy albo NULL. */
export const expiresUnixSql = (a = "") => `COALESCE(${a}expires_ts, UNIX_TIMESTAMP(${a}expires_at))`;
