export async function logoutAndRedirect() {
  try {
    const response = await fetch("/api/auth/logout", { method: "POST" });
    if (!response.ok) throw new Error();
  } catch {
    window.alert("Nie udało się wylogować. Sprawdź połączenie i spróbuj ponownie.");
    return;
  }
  // Drop the in-memory router cache without deleting device keys.
  window.location.replace("/login");
}
