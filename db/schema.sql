-- Szyfr — schemat MySQL/MariaDB (utf8mb4). Serwer trzyma WYŁĄCZNIE szyfrogramy i klucze PUBLICZNE.
-- Klucze prywatne i treści wiadomości nigdy nie trafiają na serwer.

SET NAMES utf8mb4;

-- ---------------------------------------------------------------------------
-- Użytkownicy i konto
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS users (
  id            CHAR(21)     NOT NULL,
  username      VARCHAR(32)  NOT NULL,          -- handle @username (unikalny, lowercase)
  email         VARCHAR(255) NOT NULL,          -- unikalny
  email_norm    VARCHAR(255) NOT NULL,          -- lowercase do wyszukiwania/unikalności
  password_hash VARCHAR(255) NOT NULL,          -- Argon2id
  display_name  VARCHAR(64)  NULL,
  avatar_url    MEDIUMTEXT   NULL,               -- zdjęcie profilowe jako mały data URL (NIE E2EE)
  email_verified TINYINT(1)  NOT NULL DEFAULT 0,
  last_seen_at  DATETIME     NULL,               -- ostatnia aktywność (obecność: Online / aktywny X temu)
  -- prywatność
  discoverable_by_email TINYINT(1) NOT NULL DEFAULT 1,
  discoverable_by_username TINYINT(1) NOT NULL DEFAULT 1,
  -- 2FA
  totp_enabled  TINYINT(1)   NOT NULL DEFAULT 0,
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_username (username),
  UNIQUE KEY uq_users_email (email_norm)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Sesje logowania (odwoływalne). id = SHA-256(sid); surowy sid jest tylko w podpisanym cookie.
CREATE TABLE IF NOT EXISTS sessions (
  id           CHAR(64)     NOT NULL,
  user_id      CHAR(21)     NOT NULL,
  created_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at   DATETIME     NOT NULL,
  revoked_at   DATETIME     NULL,
  label        VARCHAR(80)  NULL,               -- skrót User-Agent
  PRIMARY KEY (id),
  KEY idx_sessions_user (user_id),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Jednorazowe tokeny weryfikacji e-mail (przechowywane jako hash SHA-256)
CREATE TABLE IF NOT EXISTS email_verifications (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id     CHAR(21)     NOT NULL,
  token_hash  CHAR(64)     NOT NULL,            -- SHA-256(token)
  purpose     ENUM('verify','reset') NOT NULL DEFAULT 'verify',
  expires_at  DATETIME     NOT NULL,
  consumed_at DATETIME     NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_ev_user (user_id),
  KEY idx_ev_token (token_hash),
  CONSTRAINT fk_ev_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- TOTP (sekret szyfrowany serwerowo AES-256-GCM; tu trzymamy ciphertext+iv+tag)
CREATE TABLE IF NOT EXISTS user_totp (
  user_id       CHAR(21)    NOT NULL,
  secret_cipher VARBINARY(255) NOT NULL,
  secret_iv     VARBINARY(16)  NOT NULL,
  secret_tag    VARBINARY(16)  NOT NULL,
  backup_codes  JSON        NULL,               -- tablica SHA-256(kod)
  created_at    DATETIME    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id),
  CONSTRAINT fk_totp_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Passkeys / WebAuthn
CREATE TABLE IF NOT EXISTS user_passkeys (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id       CHAR(21)     NOT NULL,
  credential_id VARBINARY(255) NOT NULL,
  public_key    VARBINARY(512) NOT NULL,
  counter       BIGINT UNSIGNED NOT NULL DEFAULT 0,
  transports    VARCHAR(255) NULL,
  device_label  VARCHAR(64)  NULL,
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at  DATETIME     NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_passkey_cred (credential_id),
  KEY idx_passkey_user (user_id),
  CONSTRAINT fk_passkey_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- Urządzenia i klucze E2EE (tylko klucze PUBLICZNE)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS devices (
  id            CHAR(21)     NOT NULL,
  user_id       CHAR(21)     NOT NULL,
  name          VARCHAR(64)  NULL,
  last_seen_at  DATETIME     NULL,
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_dev_user (user_id),
  CONSTRAINT fk_dev_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS device_keys (
  device_id     CHAR(21)     NOT NULL,
  identity_x25519 VARBINARY(64) NOT NULL,       -- klucz publiczny X25519 (wymiana)
  identity_ed25519 VARBINARY(64) NOT NULL,      -- klucz publiczny Ed25519 (podpisy)
  signed_prekey VARBINARY(64) NULL,
  prekey_sig    VARBINARY(128) NULL,
  fingerprint   CHAR(64)     NOT NULL,          -- SHA-256(identity keys) = safety number
  created_at    DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (device_id),
  KEY idx_devkey_fp (fingerprint),
  CONSTRAINT fk_devkey_dev FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Jednorazowe prekey (opcjonalny bufor do inicjacji sesji offline)
CREATE TABLE IF NOT EXISTS one_time_prekeys (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  device_id  CHAR(21)     NOT NULL,
  prekey     VARBINARY(64) NOT NULL,
  used       TINYINT(1)   NOT NULL DEFAULT 0,
  PRIMARY KEY (id),
  KEY idx_otp_dev (device_id, used),
  CONSTRAINT fk_otp_dev FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- Znajomi i blokady
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS friendships (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  requester_id CHAR(21)    NOT NULL,
  addressee_id CHAR(21)    NOT NULL,
  status      ENUM('pending','accepted','declined') NOT NULL DEFAULT 'pending',
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_friend_pair (requester_id, addressee_id),
  KEY idx_friend_addr (addressee_id, status),
  CONSTRAINT fk_friend_req FOREIGN KEY (requester_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_friend_addr FOREIGN KEY (addressee_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS blocks (
  blocker_id  CHAR(21)     NOT NULL,
  blocked_id  CHAR(21)     NOT NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (blocker_id, blocked_id),
  KEY idx_block_blocked (blocked_id),
  CONSTRAINT fk_block_er FOREIGN KEY (blocker_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_block_ed FOREIGN KEY (blocked_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Kody zaproszeń (dodawanie po ID/kodzie)
CREATE TABLE IF NOT EXISTS invite_codes (
  code       CHAR(10)     NOT NULL,
  user_id    CHAR(21)     NOT NULL,
  created_at DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (code),
  KEY idx_invite_user (user_id),
  CONSTRAINT fk_invite_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- Konwersacje (1-na-1 i grupy)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS conversations (
  id          CHAR(21)     NOT NULL,
  type        ENUM('direct','group') NOT NULL,
  title       VARCHAR(128) NULL,                -- grupy
  description VARCHAR(512) NULL,
  avatar_url  MEDIUMTEXT   NULL,                -- zdjęcie grupy (mały data URL, jawne)
  owner_id    CHAR(21)     NULL,
  key_epoch   INT UNSIGNED NOT NULL DEFAULT 1,  -- rośnie przy rotacji klucza grupowego
  rekey_needed TINYINT(1)  NOT NULL DEFAULT 0,  -- 1 = skład się zmniejszył, wymagana wymiana klucza
  disappearing_seconds INT UNSIGNED NOT NULL DEFAULT 0, -- 0 = wyłączone
  dm_key      CHAR(64)     NULL,                -- deterministyczny klucz pary dla 'direct' (sort(uid1,uid2))
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_conv_dm (dm_key),
  CONSTRAINT fk_conv_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id CHAR(21) NOT NULL,
  user_id     CHAR(21)     NOT NULL,
  role        ENUM('owner','admin','member') NOT NULL DEFAULT 'member',
  joined_at   DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_read_message_id BIGINT UNSIGNED NULL,
  muted       TINYINT(1)   NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, user_id),
  KEY idx_member_user (user_id),
  CONSTRAINT fk_member_conv FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  CONSTRAINT fk_member_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Klucz grupowy (Sender Key) zaszyfrowany OSOBNO dla każdego urządzenia każdego członka
CREATE TABLE IF NOT EXISTS group_key_envelopes (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  conversation_id CHAR(21)     NOT NULL,
  key_epoch       INT UNSIGNED NOT NULL,
  recipient_device_id CHAR(21) NOT NULL,
  sender_device_id    CHAR(21) NOT NULL,
  ciphertext      VARBINARY(1024) NOT NULL,     -- klucz grupowy zaszyfrowany dla tego urządzenia
  nonce           VARBINARY(32)   NOT NULL,
  created_at      DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_gke (conversation_id, key_epoch, recipient_device_id),
  KEY idx_gke_recipient (recipient_device_id),
  CONSTRAINT fk_gke_conv FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- Wiadomości (tylko szyfrogram), odbiory, załączniki
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS messages (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  client_id   VARCHAR(40)  NOT NULL,            -- idempotencja (dedup); UUID klienta = 36 znaków (NIE CHAR(21)!)
  conversation_id CHAR(21) NOT NULL,
  sender_id   CHAR(21)     NOT NULL,
  sender_device_id CHAR(21) NULL,
  key_epoch   INT UNSIGNED NOT NULL DEFAULT 1,
  ciphertext  BLOB         NOT NULL,            -- treść zaszyfrowana E2EE
  nonce       VARBINARY(32) NOT NULL,
  content_kind ENUM('text','file','system') NOT NULL DEFAULT 'text',
  reply_to_id BIGINT UNSIGNED NULL,
  edited_message_id BIGINT UNSIGNED NULL,       -- jeśli to edycja — wskazuje oryginał
  edited_at   DATETIME     NULL,
  deleted_for_all TINYINT(1) NOT NULL DEFAULT 0,
  expires_at  DATETIME     NULL,                -- znikające wiadomości (czas lokalny bazy; indeks i zgodność ze starą wersją)
  expires_ts  BIGINT UNSIGNED NULL,             -- ten sam termin w sekundach uniksowych (rozstrzygający, odporny na zmianę czasu)
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_msg_client (conversation_id, client_id),
  KEY idx_msg_conv (conversation_id, id),
  KEY idx_msg_expires (expires_at),
  CONSTRAINT fk_msg_conv FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  CONSTRAINT fk_msg_sender FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Statusy per odbiorca (sent/delivered/read)
CREATE TABLE IF NOT EXISTS message_receipts (
  message_id  BIGINT UNSIGNED NOT NULL,
  user_id     CHAR(21)     NOT NULL,
  status      ENUM('sent','delivered','read') NOT NULL DEFAULT 'sent',
  updated_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (message_id, user_id),
  KEY idx_receipt_user (user_id),
  CONSTRAINT fk_receipt_msg FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE,
  CONSTRAINT fk_receipt_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Zaszyfrowane załączniki (serwer widzi tylko blob + rozmiar; klucz jest w payloadzie wiadomości)
CREATE TABLE IF NOT EXISTS attachments (
  id          CHAR(21)     NOT NULL,
  owner_id    CHAR(21)     NOT NULL,
  conversation_id CHAR(21) NULL,
  storage_path VARCHAR(512) NOT NULL,           -- ścieżka bloba na dysku (nie-URL od klienta)
  size_bytes  BIGINT UNSIGNED NOT NULL,
  sha256      CHAR(64)     NOT NULL,            -- suma szyfrogramu (integralność transportu)
  message_id  BIGINT UNSIGNED NULL,
  created_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_att_owner (owner_id),
  CONSTRAINT fk_att_owner FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
