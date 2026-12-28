import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth";
import { isAdminEmail } from "@/lib/admin";
import AdminPanel from "@/components/AdminPanel";

export const dynamic = "force-dynamic";

export default async function AdminPage() {
  const u = await currentUser();
  if (!u) redirect("/login");
  if (!u.email_verified) redirect("/login");
  if (!isAdminEmail(u.email)) redirect("/app");
  return <AdminPanel />;
}
