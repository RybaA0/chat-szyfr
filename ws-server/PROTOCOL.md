# Szyfr — protokół realtime (WebSocket + Redis Pub/Sub)

Serwer realtime to osobny proces Node (`ws-server/index.mjs`), nasłuchujący na
`127.0.0.1:${WS_PORT}` (domyślnie 3201) i wystawiany publicznie pod
`wss://chat.kingops.eu/ws` (przez Cloudflare tunnel lub Nginx — patrz `deploy/nginx.conf`).

**Serwer NIGDY nie widzi plaintextu.** Przenosi wyłącznie szyfrogram (`ciphertext`),
`nonce/iv` i metadane routingu. Klucze prywatne i klucze wiadomości nie opuszczają urządzeń klientów.

---

## 1. Połączenie i uwierzytelnienie

Klient łączy się z `wss://chat.kingops.eu/ws`. Uwierzytelnienie odbywa się przez
**cookie sesji** `szyfr_session` wysyłane automatycznie przez przeglądarkę podczas
handshake'u WebSocket (ten sam JWT HS256 co w Next.js, podpisany `JWT_SECRET`).

- Serwer parsuje cookie z nagłówka `Cookie`, weryfikuje JWT (`jwtVerify`) i wymaga
  pola `ver` (konto zweryfikowane e-mailem). `uid` z tokenu staje się tożsamością połączenia.
- Brak/niepoprawny token → połączenie zamykane kodem **4001 `unauthorized`**.
- Dodatkowy endpoint zdrowia (HTTP, nie WS): `GET /ws/health` → `200 ok`.
  Każde inne żądanie HTTP bez upgrade → `426 Upgrade Required`.

Po udanym auth serwer:
1. rejestruje połączenie (mapowanie `userId -> Set<ws>`, subskrypcja Redis `u:{userId}`),
2. ustawia obecność `presence:{userId}` = `1` (TTL 60 s),
3. wysyła event **`ready`**,
4. dostarcza **backlog** — niedostarczone wiadomości (patrz §4).

Wszystkie ramki to **tekstowy JSON** z polem `type`. Nieznane typy są ignorowane.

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
  "contentKind": "text | file | system",   // opcjonalne, domyślnie "text"
  "replyTo": 123,                            // opcjonalne, id wiadomości
  "keyEpoch": 1,                             // opcjonalne, domyślnie 1
  "expiresSeconds": 0                        // opcjonalne; >0 => znikająca wiadomość
}
```
Walidacja: wymagane `clientId`, `conversationId`, `ciphertext`, `iv`; nadawca musi być
członkiem konwersacji; szyfrogram ≤ 1 MiB.
- Zapis do `messages` (tylko szyfrogram + nonce + metadane). `expiresSeconds > 0` ustawia `expires_at`.
- `clientId` zapewnia idempotencję (unikat `(conversation_id, client_id)`); duplikat → zwraca
  `message:ack` istniejącej wiadomości.
- Tworzy wpisy `message_receipts` (status `sent`) dla pozostałych członków.
- Odpowiedź: `message:ack` do nadawcy + `message:new` do pozostałych członków (przez Redis).

### `message:read`
```json
{ "type": "message:read", "conversationId": "<id>", "messageId": 123 }
```
Oznacza wiadomość jako przeczytaną (receipt `read`, aktualizuje `last_read_message_id`).
Wysyła `message:receipt` (status `read`) do nadawcy oryginału.

### `message:edit`
```json
{
  "type": "message:edit",
  "conversationId": "<id>",
  "editedMessageId": 123,
  "clientId": "<id klienta>",
  "ciphertext": "<base64>",
  "iv": "<base64>"
}
```
Tylko autor oryginału. Zapisuje nową (zaszyfrowaną) wersję z `edited_message_id` wskazującym
oryginał i ustawia `edited_at` na oryginale. Rozsyła `message:edited` do wszystkich członków.

### `message:delete`
```json
{ "type": "message:delete", "conversationId": "<id>", "messageId": 123, "forAll": true }
```
Przy `forAll` i gdy nadawca jest autorem: ustawia `deleted_for_all=1` i zeruje
`ciphertext`/`nonce`, rozsyła `message:deleted` do wszystkich członków.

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
tu serwer jedynie powiadamia pozostałych członków eventem `group:key_rotated`.

---

## 3. Eventy serwer → klient

| Event | Kiedy | Ładunek (kluczowe pola) |
|-------|-------|--------------------------|
| `ready` | po udanym auth | `{ type }` |
| `pong` | odpowiedź na `ping` | `{ type }` |
| `message:ack` | potwierdzenie `message:send` do nadawcy | `{ clientId, id, createdAt }` |
| `message:new` | nowa wiadomość do odbiorcy | `{ id, conversationId, senderId, contentKind, ciphertext, iv, keyEpoch, replyTo, createdAt, expiresAt, backlog? }` |
| `message:receipt` | zmiana statusu do nadawcy | `{ conversationId, messageId, userId, status: "delivered" \| "read" }` |
| `message:edited` | edycja wiadomości | `{ conversationId, editedMessageId, id, ciphertext, iv, senderId }` |
| `message:deleted` | usunięcie dla wszystkich | `{ conversationId, messageId }` |
| `typing` | wskaźnik pisania | `{ conversationId, userId, on }` |
| `group:key_rotated` | rotacja klucza grupy | `{ conversationId, keyEpoch }` |
| `error` | błąd operacji | `{ clientId?, error }` |

Kody błędów w `error`: `not_member`, `too_large`, `db`, `forbidden`.

`message:new` z `backlog: true` pochodzi z kolejki offline (§4) — klient powinien scalić je
z historią (dedup po `id`).

---

## 4. Kolejka offline (backlog)

Po `ready` serwer wysyła niedostarczone wiadomości: te, dla których `message_receipts.status = 'sent'`
(i `deleted_for_all = 0`), posortowane rosnąco po `id`, limit 500. Dla każdej:
- wysyła `message:new` z `backlog: true` (szyfrogram re-enkodowany do base64),
- przestawia receipt `sent -> delivered`,
- wysyła `message:receipt` (status `delivered`) do nadawcy.

Dzięki temu wiadomości wysłane, gdy odbiorca był offline, docierają przy następnym połączeniu.

---

## 5. Redis Pub/Sub, obecność i skalowanie

- **Kanały dostarczania `u:{userId}`** — każda instancja subskrybuje kanały użytkowników,
  których połączenia aktualnie obsługuje. Dostarczenie do użytkownika = `PUBLISH u:{userId}`
  z ładunkiem JSON. Odbierze je ta instancja, na której wisi dane połączenie, i prześle
  lokalnie do wszystkich `ws` tego użytkownika. Pozwala to na wiele instancji ws-server za LB.
- **Klucze obecności `presence:{userId}`** — `SET presence:{userId} 1 EX 60` przy połączeniu
  i każdym `ping`; `DEL` gdy ostatnie połączenie użytkownika się zamknie. TTL 60 s sprawia,
  że „martwe" sesje wygasają automatycznie. Inne usługi (np. API) odczytują obecność po tym kluczu.

Serwer trzyma w `messages` wyłącznie: `ciphertext`, `nonce/iv`, `key_epoch`, `sender_id`,
`conversation_id`, znaczniki czasu i statusy. **Żadnego plaintextu ani kluczy.**
