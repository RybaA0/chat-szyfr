import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { isAdminEmail } from "@/lib/admin";
import Messenger from "@/components/Messenger";

export const dynamic = "force-dynamic";

export default async function AppPage() {
  const u = await currentUser();
  if (!u) redirect("/login");
  if (!u.email_verified) redirect("/login");
  return (
    <Messenger
      me={{ id: u.id, username: u.username, displayName: u.display_name, avatarUrl: u.avatar_url }}
      isAdmin={isAdminEmail(u.email)}
    />
  );
}
