// Self-test rdzenia Double Ratchet z src/lib/ratchet.ts — uruchamiany: `node scripts/test-ratchet.mjs`
// (Node 22.18+ sam zdejmuje typy z plików .ts).
//
// GRANICA CZYSTEGO RDZENIA: test używa WYŁĄCZNIE initRatchetState / coreEncrypt / coreDecrypt,
// które operują na jawnie przekazanym obiekcie RatchetState i NIE dotykają IndexedDB.
// Otoczka ratchetEncrypt/ratchetDecrypt (z IndexedDB) nie jest tu wołana — IndexedDB nie istnieje w Node.
//
// Mały hook resolve dokleja ".ts" do bezrozszerzeniowych importów względnych (ratchet.ts → "./crypto"),
// dzięki czemu test ładuje PRAWDZIWY kod z src/lib/ratchet.ts (bez kopiowania logiki).

import { register } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const hook = `
export async function resolve(specifier, context, next) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\\.[cm]?[jt]sx?$/i.test(specifier)) {
    specifier = specifier + '.ts';
  }
  return next(specifier, context);
}
`;
register("data:text/javascript," + encodeURIComponent(hook), import.meta.url);

const here = path.dirname(fileURLToPath(import.meta.url));
const ratchetUrl = pathToFileURL(path.join(here, "..", "src", "lib", "ratchet.ts")).href;
const { initRatchetState, coreEncrypt, coreDecrypt } = await import(ratchetUrl);
// Krzywe jak w produkcji (@noble) — WebView nie wspiera X25519/Ed25519 w WebCrypto.
const { ed25519, x25519 } = await import("@noble/curves/ed25519.js");

function assert(cond, msg) {
  if (!cond) throw new Error("ASSERT FAILED: " + msg);
}

// Urządzenie „DeviceKeys-podobne" (rdzeń używa tylko xPriv + xPubRaw; ed* dla kompletności typu).
async function makeDevice() {
  const xPriv = x25519.utils.randomSecretKey();
  const xPubRaw = x25519.getPublicKey(xPriv);
  const edPriv = ed25519.utils.randomSecretKey();
  const edPubRaw = ed25519.getPublicKey(edPriv);
  return { xPriv, xPubRaw, edPriv, edPubRaw, fingerprint: "test" };
}

async function main() {
  const A = await makeDevice();
  const B = await makeDevice();

  const stateA = await initRatchetState(A, B.xPubRaw);
  const stateB = await initRatchetState(B, A.xPubRaw);

  // Pomocniki: wyślij od nadawcy do odbiorcy i sprawdź odszyfrowanie.
  const send = async (fromState, toState, text, label) => {
    const wire = await coreEncrypt(fromState, text);
    const got = await coreDecrypt(toState, wire);
    assert(got === text, `${label}: "${got}" !== "${text}"`);
    console.log(`  ok ${label}: ${text}`);
    return wire;
  };

  // 1–4: normalna wymiana w obie strony (seeduje oba kierunki ratchetu).
  await send(stateA, stateB, "A1: czesc", "A->B #1");
  await send(stateB, stateA, "B1: hej", "B->A #2");
  await send(stateA, stateB, "A2: co slychac", "A->B #3");
  await send(stateB, stateA, "B2: wszystko ok", "B->A #4");

  // 5–6: OUT-OF-ORDER. A wysyła dwie wiadomości pod rząd (ten sam łańcuch nadawczy),
  //      a my dostarczamy je do B w ODWROTNEJ kolejności (najpierw druga, potem pierwsza).
  const wA3 = await coreEncrypt(stateA, "A3: pierwsza-wyslana");
  const wA4 = await coreEncrypt(stateA, "A4: druga-wyslana");

  const gotA4 = await coreDecrypt(stateB, wA4); // dostarczona jako pierwsza (out-of-order)
  assert(gotA4 === "A4: druga-wyslana", `out-of-order A4: ${gotA4}`);
  console.log("  ok A->B #6 (dostarczona przed #5): A4: druga-wyslana");

  const gotA3 = await coreDecrypt(stateB, wA3); // dostarczona jako druga — klucz z bufora pominietych
  assert(gotA3 === "A3: pierwsza-wyslana", `out-of-order A3 (skipped key): ${gotA3}`);
  console.log("  ok A->B #5 (dostarczona po #6, z bufora skipped): A3: pierwsza-wyslana");

  // 7: kolejna wiadomość w drugą stronę — sesja musi dalej działać po out-of-order.
  await send(stateB, stateA, "B3: dziala dalej", "B->A #7");

  // bonus: jeszcze jedna A->B dla pewnosci kontynuacji lancucha
  await send(stateA, stateB, "A5: koniec", "A->B #8");

  console.log("RATCHET TEST OK");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
