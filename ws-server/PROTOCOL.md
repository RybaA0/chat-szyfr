# Szyfr — protokół realtime (WebSocket + Redis Pub/Sub)

Serwer realtime to osobny proces Node (`ws-server/index.mjs`), nasłuchujący na
`127.0.0.1:${WS_PORT}` (domyślnie 3201) i wystawiany publicznie pod
`wss://chat.kingops.eu/ws` (przez Cloudflare tunnel lub Nginx — patrz `deploy/nginx.conf`).

**Serwer NIGDY nie widzi plaintextu.** Przenosi wyłącznie szyfrogram (`ciphertext`),
`nonce/iv` i metadane routingu. Klucze prywatne i klucze wiadomości nie opuszczają urządzeń klientów.

---

## 1. Połączenie i uwierzytelnienie

Klient łączy się z `wss://chat.kingops.eu/ws?ticket=<bilet>`. Kolejność sprawdzania:

1. **Bilet** z `GET /api/ws-ticket`: losowy, jednorazowy, ważny 60 s. W Redisie leży
   `wst:<sha256hex(bilet)>` = `{uid, sidHash}`; serwer odbiera go przez `GETDEL`.
2. **Cookie** `szyfr_session` (JWT HS256, `typ: "session"`, `ver`, `sid`) — gdy biletu brak lub jest zły.
   Wymaga nagłówka `Origin` równego `APP_URL` (inna subdomena też dostałaby cookie).

W obu wypadkach wiersz w `sessions` (id = SHA-256 z `sid`) musi być nieodwołany i niewygasły,
a konto mieć potwierdzony e-mail.

Kody zamknięcia:
- **4001** `unauthorized` / `session_revoked` — brak ważnej sesji; trzeba się zalogować.
- **4008** `too_many_connections` — 10 otwartych gniazd na konto (gniazdo milczące ponad 90 s ustępuje nowemu).
- **1011** `try_again` — awaria bazy/Redisa; połącz się ponownie, to nie jest wylogowanie.

Odwołanie sesji: API publikuje na kanale Redis `sess:revoked` `{uid, sidHashes: string[]}`, a serwer od razu
zamyka te gniazda (4001). Dodatkowo co 60 s sprawdza w bazie sesje wszystkich otwartych gniazd.

- Dodatkowy endpoint zdrowia (HTTP, nie WS): `GET /ws/health` → `200 ok`.
  Każde inne żądanie HTTP bez upgrade → `426 Upgrade Required`.

Po udanym auth serwer:
1. rejestruje połączenie (mapowanie `userId -> Set<ws>`, subskrypcja Redis `u:{userId}`),
2. ustawia obecność `presence:{userId}` = `1` (TTL 60 s),
3. wysyła event **`ready`**,
4. dostarcza **backlog** — niedostarczone wiadomości (patrz §4).

Wszystkie ramki to **tekstowy JSON** z polem `type`. Nieznane typy są ignorowane.
Zdarzenia z jednego gniazda są obsługiwane po kolei (wszystkie `call:*` mają osobną, wspólną kolejkę).

**Limity na konto (okno 10 s):** `message:send` i `message:edit` razem 30; `call:signal` i `call:leave` razem 600;
`message:delivered` i `message:read` razem 600; pozostałe razem 200 (`ping` poza limitem). Nadmiar → `error rate_limited`,
a dla `call:join` → `call:error rate_limited`; zdarzenia wysyłane automatycznie (np. `typing`, `message:delivered`)
zgłaszają go najwyżej raz na okno. Nadmiarowe
`message:read` nie giną: po oknie serwer zapisuje najnowszy odczyt z każdej rozmowy.

**Blokada** (w dowolną stronę, tylko rozmowa direct, nie dotyczy bota): wysyłka, edycja, reakcja, `typing`,
`message:read` i `message:delivered` → `error blocked`; `call:join` i `call:signal` → `call:error blocked`.
`message:read` gasi wtedy tylko własny licznik nieprzeczytanych, bez potwierdzenia dla nadawcy. Obie strony
nie widzą nawzajem swojej obecności, a trwająca rozmowa głosowa kończy się w ciągu ok. 15 s.

---

## 2. Eventy klient → serwer

### `ping`
```json
{ "type": "ping" }
```
Serwer odpowiada `pong` i odświeża obecność (`presence:{userId}`, TTL 60 s).
Klient powinien pingować co ~30 s, by utrzymać status online.

### `message:send`
```json
{
  "type": "message:send",
  "clientId": "<21-znakowy id klienta, idempotencja>",
  "conversationId": "<id konwersacji>",
  "ciphertext": "<base64 szyfrogramu>",
  "iv": "<base64 nonce>",
  "contentKind": "text | file",            // opcjonalne, domyślnie "text"; inne -> bad_kind
  "replyTo": 123,                            // opcjonalne, id wiadomości z TEJ rozmowy (inaczej bad_reply)
  "keyEpoch": 1,                             // opcjonalne, domyślnie 1; w grupie musi równać się bieżącej epoce
  "expiresSeconds": 0                        // opcjonalne; całkowite 0..2592000; >0 => znikająca
}
```
Walidacja: wymagane `clientId`, `conversationId`, `ciphertext`, `iv`; nadawca musi być
członkiem konwersacji; szyfrogram ≤ 1 MiB.
- Zapis do `messages` (tylko szyfrogram + nonce + metadane). `expiresSeconds > 0` ustawia `expires_at`.
- `clientId` zapewnia idempotencję (unikat `(conversation_id, client_id)`); duplikat → zwraca
  `message:ack` istniejącej wiadomości.
- Tworzy wpisy `message_receipts` (status `sent`) dla pozostałych członków.
- Grupa: `keyEpoch` inny niż `conversations.key_epoch` → `stale_key`; `rekey_needed = 1` → `rekey_needed`.
  Klient odświeża klucze i ponawia raz z tym samym `clientId`.
- Odpowiedź: `message:ack` do nadawcy + `message:new` do pozostałych członków (przez Redis).

### `message:read`
```json
{ "type": "message:read", "conversationId": "<id>", "messageId": 123 }
```
Oznacza wiadomość jako przeczytaną (receipt `read`, aktualizuje `last_read_message_id`).
Wysyła `message:receipt` (status `read`) do nadawcy oryginału. Wiadomość musi należeć do podanej rozmowy.
`message:delivered` ma tę samą postać i zapisuje status `delivered`.

### `message:react`
```json
{ "type": "message:react", "conversationId": "<id>", "messageId": 123, "emoji": "👍", "on": true }
```
Rozsyła `message:reaction` do wszystkich członków. Wiadomość spoza rozmowy, skasowana lub wygasła → `bad_message`.

### `message:edit`
```json
{
  "type": "message:edit",
  "conversationId": "<id>",
  "editedMessageId": 123,
  "clientId": "<id klienta>",
  "ciphertext": "<base64>",
  "iv": "<base64>",
  "keyEpoch": 1
}
```
Tylko autor oryginału. `keyEpoch` jak w `message:send` (w grupie wymagany, gdy epoka > 1). Edycja dziedziczy `expires_at` oryginału. Zapisuje nową (zaszyfrowaną) wersję z `edited_message_id` wskazującym
oryginał i ustawia `edited_at` na oryginale. Rozsyła `message:edited` do wszystkich członków.

### `message:delete`
```json
{ "type": "message:delete", "conversationId": "<id>", "messageId": 123, "forAll": true }
```
Przy `forAll` i gdy nadawca jest autorem: ustawia `deleted_for_all=1` i zeruje
`ciphertext`/`nonce`, kasuje wiersze edycji tej wiadomości, rozsyła `message:deleted` do wszystkich członków.

### `conversation:delete`
```json
{ "type": "conversation:delete", "conversationId": "<id>" }
```
Kasuje rozmowę u wszystkich. Direct: każda ze stron; grupa: tylko właściciel (inaczej `error forbidden`).

### `typing`
```json
{ "type": "typing", "conversationId": "<id>", "on": true }
```
Rozsyła `typing` do pozostałych członków konwersacji.

### `group:key_rotate`
```json
{ "type": "group:key_rotate", "conversationId": "<id>", "keyEpoch": 2 }
```
Klient wcześniej rozsyła nowe koperty klucza grupowego przez API (`group_key_envelopes`);
tu serwer jedynie powiadamia pozostałych członków i inne urządzenia nadawcy eventem `group:key_rotated`.
Rozsyłana epoka pochodzi z bazy, nie z ramki klienta.

---

## 3. Eventy serwer → klient

| Event | Kiedy | Ładunek (kluczowe pola) |
|-------|-------|--------------------------|
| `ready` | po udanym auth | `{ now }` (czas serwera, ms) |
| `pong` | odpowiedź na `ping` | `{ type }` |
| `message:ack` | potwierdzenie `message:send` do nadawcy | `{ clientId, id, createdAt, expiresAt }` |
| `message:new` | nowa wiadomość do odbiorcy | `{ id, conversationId, senderId, contentKind, ciphertext, iv, keyEpoch, replyTo, createdAt, expiresAt, senderKey?, backlog? }` |
| `message:receipt` | zmiana statusu do nadawcy | `{ conversationId, messageId, userId, status: "delivered" \| "read" }` |
| `message:edited` | edycja wiadomości | `{ conversationId, editedMessageId, id, ciphertext, iv, keyEpoch, senderId, expiresAt }` |
| `message:deleted` | usunięcie dla wszystkich albo wygaśnięcie | `{ conversationId, messageId, expired? }` |
| `message:reaction` | zmiana reakcji | `{ conversationId, messageId, userId, emoji, on }` |
| `conversation:deleted` | skasowana rozmowa albo usunięcie z grupy | `{ conversationId }` |
| `group:rekey_needed` | ktoś wypadł z grupy (publikuje API) | `{ conversationId }` |
| `call:error` | odrzucone połączenie | `{ conversationId, error: "not_member" \| "blocked" \| "rate_limited" }` |
| `typing` | wskaźnik pisania | `{ conversationId, userId, on }` |
| `group:key_rotated` | rotacja klucza grupy | `{ conversationId, keyEpoch }` |
| `error` | błąd operacji | `{ clientId?, conversationId?, messageId?, event, error }` (`event` = typ odrzuconej ramki) |

Kody błędów w `error`: `not_member`, `blocked`, `bad_kind`, `bad_expires`, `bad_reply`, `bad_message`,
`stale_key`, `rekey_needed`, `rate_limited`, `too_large`, `forbidden`, `db`.

`senderKey` (tylko rozmowy 1-na-1) to klucz publiczny X25519 nadawcy, base64url — zapas, gdy `GET /api/keys` go nie poda,
np. dla zaległości sprzed blokady.

`message:new` z `backlog: true` pochodzi z kolejki offline (§4) — klient powinien scalić je
z historią (dedup po `id`).

---

## 4. Kolejka offline (backlog)

Po `ready` serwer wysyła niedostarczone wiadomości: te, dla których `message_receipts.status = 'sent'`
(i `deleted_for_all = 0`), niewygasłe i z rozmów, do których odbiorca nadal należy, posortowane rosnąco po `id`, limit 500. Dla każdej:
- wysyła `message:new` z `backlog: true` (szyfrogram re-enkodowany do base64),
- przestawia receipt `sent -> delivered`,
- wysyła `message:receipt` (status `delivered`) do nadawcy (chyba że jest blokada).

Dzięki temu wiadomości wysłane, gdy odbiorca był offline, docierają przy następnym połączeniu.

---

## 5. Sprzątanie

- Co 15 s: kasuje wygasłe wiadomości i ich edycje, rozsyłając `message:deleted` z `expired: true`.
  Rozstrzyga `expires_ts` (sekundy uniksowe) — strefa Node ani zmiana czasu w bazie nie mają znaczenia. `expires_at` zostaje
  jako indeks i dla wierszy zapisanych przez starą wersję.
- Przy starcie: kasuje wiersze edycji wiadomości usuniętych wcześniej „u wszystkich”.
- Co 10 min: kasuje pliki i wiersze `attachments` starsze niż `FILE_TTL_HOURS` (domyślnie 24) oraz sieroty na dysku
  starsze niż ten czas. Tylko zwykłe pliki bezpośrednio w `UPLOAD_DIR` o nazwie `^[A-Za-z0-9_-]{21}$`;
  wiersz wskazujący poza ten katalog zostaje, a jego liczba trafia do logu jako „pominięte”.

---

## 6. Redis Pub/Sub, obecność i skalowanie

- **Kanały dostarczania `u:{userId}`** — każda instancja subskrybuje kanały użytkowników,
  których połączenia aktualnie obsługuje. Dostarczenie do użytkownika = `PUBLISH u:{userId}`
  z ładunkiem JSON. Odbierze je ta instancja, na której wisi dane połączenie, i prześle
  lokalnie do wszystkich `ws` tego użytkownika. Pozwala to na wiele instancji ws-server za LB.
- **Klucze obecności `presence:{userId}`** — `SET presence:{userId} 1 EX 60` przy połączeniu
  i każdym `ping`; `DEL` gdy ostatnie połączenie użytkownika się zamknie. TTL 60 s sprawia,
  że „martwe" sesje wygasają automatycznie. Inne usługi (np. API) odczytują obecność po tym kluczu.

Serwer trzyma w `messages` wyłącznie: `ciphertext`, `nonce/iv`, `key_epoch`, `sender_id`,
`conversation_id`, znaczniki czasu i statusy. **Żadnego plaintextu ani kluczy.**
