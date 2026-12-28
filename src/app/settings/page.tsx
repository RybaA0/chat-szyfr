import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { query } from "@/lib/db";
import SettingsClient, { type PasskeyInfo } from "@/components/SettingsClient";
import type { RowDataPacket } from "mysql2";

export const dynamic = "force-dynamic";

type PkRow = RowDataPacket & { id: string; device_label: string | null; created_at: Date; last_used_at: Date | null };

export default async function SettingsPage() {
  const me = await currentUser();
  if (!me) redirect("/login");
  if (!me.email_verified) redirect("/login");

  const rows = await query<PkRow>(
    "SELECT id, device_label, created_at, last_used_at FROM user_passkeys WHERE user_id = ? ORDER BY created_at DESC",
    [me.id],
  );
  const passkeys: PasskeyInfo[] = rows.map((r) => ({
    id: String(r.id),
    label: r.device_label || "Passkey",
    createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
    lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
  }));

  return (
    <SettingsClient
      me={{
        username: me.username,
        email: me.email,
        displayName: me.display_name,
        totpEnabled: Boolean(me.totp_enabled),
      }}
      passkeys={passkeys}
    />
  );
}
