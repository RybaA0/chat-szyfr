let owner = "";
let secret: CryptoKey | undefined;
let pending: Promise<void> | undefined;
const enc = new TextEncoder();
const browser = () => typeof window !== "undefined" && typeof document !== "undefined";
export function scoped(name: string) {
  if (!browser()) return name;
  if (!owner || !secret) throw Error("Magazyn jest zablokowany.");
  return name + ":" + owner;
}
function password(create: boolean): Promise<string> {
  return new Promise((resolve,reject) => {
    const d = document.createElement("dialog");
    d.className = "p-6 rounded-xl max-w-sm";
    const form = document.createElement("form");
    form.method = "dialog";
    const title = document.createElement("p");
    title.textContent = create ? "Utwórz osobne hasło lokalnej historii i kluczy (min. 14 znaków). Zapisz je bezpiecznie. Bez niego nie odzyskasz historii na tym urządzeniu." : "Odblokuj lokalną historię i klucze hasłem tego urządzenia.";
    form.append(title);
    const field = (label:string) => {
      const input = document.createElement("input");
      input.type="password"; input.required=true; input.minLength=14;
      input.placeholder=label; input.autocomplete="off"; input.className="input my-2";
      form.append(input); return input;
    };
    const first=field("Hasło lokalne");
    const again=create ? field("Powtórz hasło") : null;
    const submit=document.createElement("button");
    submit.className="btn-primary"; submit.textContent=create?"Utwórz":"Odblokuj";
    form.append(submit);
    form.onsubmit=e=>{
      e.preventDefault();
      if(again && first.value!==again.value){title.textContent="Hasła nie są identyczne.";return;}
      resolve(first.value); d.close(); d.remove();
    };
    d.oncancel=()=>{d.remove();reject(Error("Anulowano. Odśwież stronę, aby spróbować ponownie."));};
    d.append(form); document.body.append(d); d.showModal();
  });
}
type Box={vault:1,iv:Uint8Array,data:ArrayBuffer,expiresAt?:number};
function params(tag:string,iv:Uint8Array){
  return {name:"AES-GCM", iv:new Uint8Array(iv), additionalData:enc.encode(JSON.stringify([owner,tag]))};
}
export async function protect(tag:string,value:unknown):Promise<any>{
  if(!browser()) return value;
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const bytes=enc.encode(JSON.stringify(value,(_,v)=>v instanceof Uint8Array?{$bytes:Array.from(v)}:v));
  const data=await crypto.subtle.encrypt(params(tag,iv),secret!,bytes);
  return {vault:1,iv,data,expiresAt:(value as any)?.expiresAt};
}
export async function reveal<T>(tag:string,box:Box):Promise<T>{
  if(!browser() || box===undefined)return box as T;
  if(box.vault!==1)throw Error("Nieznany format danych.");
  const bytes=await crypto.subtle.decrypt(params(tag,box.iv),secret!,box.data);
  const v=JSON.parse(new TextDecoder().decode(bytes),(_,x)=>Array.isArray(x?.$bytes)?new Uint8Array(x.$bytes):x);
  if(box.expiresAt!==undefined)v.expiresAt=box.expiresAt;
  return v;
}
function request<T>(q:IDBRequest<T>):Promise<T>{
  return new Promise((ok,fail)=>{q.onsuccess=()=>ok(q.result);q.onerror=()=>fail(q.error);});
}
async function initialize(uid:string){
  const q=indexedDB.open("szyfr-vault-v1",1);
  q.onupgradeneeded=()=>q.result.createObjectStore("accounts");
  const db=await request(q);
  const meta=await request(db.transaction("accounts").objectStore("accounts").get(uid));
  const salt=meta?.salt??crypto.getRandomValues(new Uint8Array(32));
  const base=await crypto.subtle.importKey("raw",enc.encode(await password(!meta)),"PBKDF2",false,["deriveKey"]);
  secret=await crypto.subtle.deriveKey({name:"PBKDF2",salt,iterations:600000,hash:"SHA-256"},base,{name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
  try{
    if(meta){
      if(await reveal("account",meta.check)!==uid)throw Error();
    }else{
      const check=await protect("account",uid);
      const tx=db.transaction("accounts","readwrite");
      tx.objectStore("accounts").add({salt,check},uid);
      await new Promise<void>((ok,fail)=>{tx.oncomplete=()=>ok();tx.onabort=()=>fail(tx.error);});
    }
  }catch{secret=undefined;throw Error("Nie można odblokować historii. Sprawdź hasło i odśwież stronę.");}
  if(!meta?.ready){
    try{
      await migrate(uid);
      const check=await protect("account",uid);
      const tx=db.transaction("accounts","readwrite");
      tx.objectStore("accounts").put({salt,check,ready:true},uid);
      await new Promise<void>((ok,fail)=>{tx.oncomplete=()=>ok();tx.onabort=()=>fail(tx.error);});
    }catch(e){secret=undefined;throw e;}
  }
  db.close();
  if((await (await fetch("/api/me",{cache:"no-store"})).json()).user?.id!==uid){secret=undefined;throw Error("Zmieniono konto. Odśwież stronę.");}
  window.addEventListener("pageshow",e=>{if(e.persisted)location.reload();});
  window.addEventListener("storage",e=>{if(e.key==="szyfr-ended")location.reload();});
}
export function unlock(uid:string){
  if(owner && owner!==uid){ location.reload();throw Error("Zmiana konta"); }
  owner=uid;
  return pending??=(navigator.locks ? navigator.locks.request('vault:'+uid,()=>initialize(uid)) : initialize(uid));
}

// Read-only legacy import. Never upgrade or delete the source databases.
async function legacy(name:string){
  const q=indexedDB.open(name);
  q.onupgradeneeded=()=>q.transaction?.abort();
  try{return await request(q);}catch(e){if(q.error?.name==="AbortError")return null;throw e;}
}
async function migrate(uid:string){
  const source=await legacy("szyfr");
  if(!source)return;
  try{
    if(source.version!==3 || !source.objectStoreNames.contains("device"))throw Error("Starszy format kluczy. Zachowano oryginał. Wymagany import ze starego klienta.");
    const read=(k:string)=>request(source.transaction("device").objectStore("device").get(k));
    const keys=await read("keys");
    if(!keys)return;
    const device=await read("deviceId");
    const api=async(path:string)=>{
      const r=await fetch(path,{cache:"no-store"});
      if(!r.ok)throw Error("Nie potwierdzono właściciela. Spróbuj ponownie online.");
      return r.json();
    };
    if((await api("/api/me")).user.id!==uid)throw Error("Konto zmieniło się.");
    const {devices}=await api("/api/keys/"+encodeURIComponent(uid));
    const {b64u}=await import("./crypto");
    if(!devices.some((d:any)=>device && d.deviceId===device && d.x25519===b64u(keys.xPubRaw) && d.ed25519===b64u(keys.edPubRaw))){
      if(!window.confirm("Nie potwierdzono starszego urządzenia dla tego konta. Zachować stare dane osobno i utworzyć NOWĄ tożsamość bez starej historii? Anuluj, aby wrócić do poprzedniego klienta."))throw Error("Import wstrzymany.");
      return;
    }
    const {conversations}=await api("/api/conversations");
    if((await api("/api/me")).user.id!==uid)throw Error("Konto zmieniło się.");
    const ids=new Set(conversations.map((c:any)=>c.id)), peers=new Set(conversations.map((c:any)=>c.other?.id));
    async function copy(db:IDBDatabase,name:string,stores:string[]){
      const q=indexedDB.open(scoped(name),db.version);
      q.onupgradeneeded=()=>stores.forEach(s=>q.result.createObjectStore(s));
      const out=await request(q);
      try{
        for(const store of stores){
          if(!db.objectStoreNames.contains(store))continue;
          const all=await request(db.transaction(store).objectStore(store).getAllKeys());
          for(const k of all){
            if(typeof k!=="string")continue;
            if(!(store==="device"?["keys","deviceId"].includes(k):store==="pins"?peers.has(k):ids.has(k.split(":")[0])))continue;
            const original=await request(db.transaction(store).objectStore(store).get(k));
            if(original===undefined)throw Error("Starsze dane zmieniły się podczas kopiowania.");
            const tag=store+":"+k;
            const value=name==="szyfr-pin"?original:await protect(tag,original);
            const tx=out.transaction(store,"readwrite");
            // Restartable until the vault is marked ready. No application writes before that.
            tx.objectStore(store).put(value,k);
            await new Promise<void>((ok,fail)=>{tx.oncomplete=()=>ok();tx.onabort=()=>fail(tx.error);});
            const check=await request(out.transaction(store).objectStore(store).get(k));
            if(JSON.stringify(name==="szyfr-pin"?check:await reveal(tag,check))!==JSON.stringify(original))throw Error("Nieudana weryfikacja importu.");
          }
        }
      }finally{out.close();}
    }
    await copy(source,"szyfr",["device","ratchet","pins"]);
    for(const [name,stores] of [["szyfr-pin",["locks","attempts","cuts"]],["szyfr-msg",["msgs"]]] as const){
      const db=await legacy(name);
      if(db)try{await copy(db,name,[...stores]);}finally{db.close();}
    }
  }finally{source.close();}
}
