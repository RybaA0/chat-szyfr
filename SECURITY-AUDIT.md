# Szyfr — audyt bezpieczeństwa (stan szkieletu produkcyjnego)

Zakres: API auth/2FA, WebSocket, uploady, baza MySQL, kod kryptograficzny. Ocena: Krytyczne / Średnie / Niskie.
To żywy dokument — opisuje stan obecny i konkretne poprawki. Część pozycji to świadomy dług do domknięcia przed produkcją „na serio".

## Model zaufania
- Serwer jest „honest-but-curious": przechowuje szyfrogramy i klucze PUBLICZNE, nigdy kluczy prywatnych ani plaintextu.
- Klucze prywatne urządzenia: WebCrypto, nieeksportowalne, w IndexedDB. Nie wychodzą poza przeglądarkę.
- E2EE 1:1: X25519 ECDH → HKDF-SHA256 → AES-256-GCM. Klucz współdzielony liczą obie strony lokalnie.

---

## Krytyczne

### K1. Brak Perfect Forward Secrecy / Double Ratchet (obecnie klucz statyczny)
Obecna warstwa 1:1 wyprowadza klucz z STATYCZNYCH tożsamości X25519 obu urządzeń (jeden klucz na parę). Kompromitacja klucza prywatnego urządzenia pozwala odszyfrować CAŁĄ przeszłą i przyszłą korespondencję tej pary.
**Poprawka:** wdrożyć Double Ratchet (ephemeral DH per wiadomość + łańcuch KDF) oraz X3DH do inicjacji z prekeyami (tabela `one_time_prekeys` już jest). Do tego czasu komunikować to jako „E2EE bez PFS".

### K2. Weryfikacja tożsamości urządzenia (TOFU) bez wymuszonego pinningu
Safety number jest liczony i pokazywany, ale UI nie blokuje rozmowy przy ZMIANIE klucza urządzenia rozmówcy (atak podmiany klucza przez złośliwy serwer).
**Poprawka:** zapisywać ostatni znany fingerprint per peer w IndexedDB; przy zmianie pokazać twarde ostrzeżenie i wymagać ponownej weryfikacji przed wysłaniem.

### K3. Multi-device i grupy: pojedynczy szyfrogram
MVP szyfruje jeden ciphertext dla pierwszego urządzenia rozmówcy. Przy wielu urządzeniach część nie odczyta wiadomości; dla grup potrzebny Sender Key szyfrowany per urządzenie.
**Poprawka:** wysyłać kopertę per urządzenie (fan-out) lub Sender Key z `group_key_envelopes` + rotacja po zmianie składu (schemat gotowy, dochodzi logika klienta).

---

## Średnie

### S1. CSRF na endpointach POST (cookie SameSite=Lax)
Sesja to cookie `httpOnly; Secure; SameSite=Lax`. Lax chroni przed większością CSRF cross-site, ale akcje POST wywoływane nawigacją GET-em nie dotyczą nas (wszystko to fetch POST). Mimo to brak tokena CSRF/Origin-check.
**Poprawka:** sprawdzać nagłówek `Origin`/`Sec-Fetch-Site` w mutujących route'ach (odrzucać cross-site), albo double-submit token. Niski koszt, wyraźny zysk.

### S2. Rate-limiting częściowy
Register/login/resend/friends mają limity w Redisie, ale WebSocket `message:send` NIE ma throttlingu — spam/zalew bazy.
**Poprawka:** licznik per-user w Redis w handlerze `message:send` (np. 30/10 s), odrzucać powyżej; limit rozmiaru ciphertext już jest (1 MiB).

### S3. Upload: brak skanowania i limit tylko rozmiaru
Blob jest zaszyfrowany (serwer i tak nie zeskanuje zawartości), ale brak limitu liczby plików/kwoty dyskowej per użytkownik i brak czyszczenia osieroconych blobów.
**Poprawka:** kwota per user + job kasujący bloby bez `message_id` po N godzinach + limit liczby uploadów (rate-limit już jest 60/godz).

### S4. Enumeracja kont po e-mailu/username
Wyszukiwarka i zaproszenia respektują flagi `discoverable_*` i zwracają neutralne odpowiedzi, ale dokładne dopasowanie e-maila wciąż potwierdza istnienie konta komuś zdeterminowanemu (z limitem 30/min).
**Poprawka:** zaostrzyć limit, dodać captcha po progu, rozważyć hash-lookup e-maila zamiast równości.

### S5. TLS kończy się na Cloudflare
Ruch przeglądarka→Cloudflare = TLS 1.3; Cloudflare→serwer idzie przez szyfrowany tunel `cloudflared`. To bezpieczne, ale Cloudflare widzi metadane (nie treści — te są E2EE). Przy wymogu braku pośrednika: użyć `deploy/nginx.conf` + bezpośredni TLS.

### S6. Reużycie nonce / IV
IV dla AES-GCM jest losowy 12 B per wiadomość (OK). Przy ogromnej liczbie wiadomości na ten sam klucz statyczny rośnie ryzyko kolizji IV (urodzinowe). Rozwiązuje to K1 (ratchet = nowy klucz).

---

## Niskie

### N1. IDOR — sprawdzane
Dostęp do wiadomości/plików/konwersacji jest bramkowany członkostwem (`conversation_members`) i własnością (`owner_id`). Pliki czytają `storage_path` z DB (nie z inputu) + sprawdzają prefiks `UPLOAD_DIR` (anty path-traversal). Utrzymać ten wzorzec w każdym nowym route.

### N2. XSS w kliencie
Treści renderowane jako tekst (React escapuje; `whitespace-pre-wrap`), bez `dangerouslySetInnerHTML` dla treści użytkownika. Nazwy plików z odszyfrowanej metadanej też jako tekst. Utrzymać; nie renderować HTML od użytkownika.

### N3. Nagłówki bezpieczeństwa
Ustawione: `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy`. **Brakuje CSP** — dodać restrykcyjne Content-Security-Policy (self + connect-src na wss) by ograniczyć wstrzyknięcia.

### N4. Logi i sekrety
`.env` ma 0600; sekrety (JWT, hasło DB) poza repo (`.gitignore`). Nie logować ciphertextu ani tokenów. TOTP secret szyfrowany AES-256-GCM kluczem z JWT_SECRET (rotacja JWT_SECRET unieważni TOTP — udokumentować).

### N5. Replay na WebSocket
`message:send` jest idempotentny (UNIQUE `conversation_id,client_id`) — powtórka nie duplikuje. Read/typing są idempotentne. Brak podpisu eventów (serwer ufa authowi cookie). Akceptowalne przy założeniu zaufanego transportu + E2EE treści.

---

## Zrobione dobrze (potwierdzone)
- Hasła: Argon2id (memoryCost 19 MiB, timeCost 2).
- Tokeny weryfikacji e-mail: w DB tylko SHA-256(token), z TTL i jednorazowością.
- Prepared statements (mysql2) wszędzie → brak SQL injection.
- Klucze prywatne nigdy nie trafiają na serwer; serwer przenosi wyłącznie szyfrogram.
- Porównania w stałym czasie dla sekretów (timingSafeEqual).
- Logowanie: ten sam komunikat dla złego loginu i hasła.

## Priorytety przed „produkcją na serio"
1. K1 Double Ratchet + X3DH (PFS).  2. K2 pinning fingerprintu + ostrzeżenie o zmianie.  3. K3 multi-device/grupy per-device.  4. S1 Origin-check, S2 throttling WS, N3 CSP.
