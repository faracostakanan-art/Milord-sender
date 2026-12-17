import AsyncStorage from "@react-native-async-storage/async-storage";
import * as FileSystem from "expo-file-system/legacy";
import { Platform } from "react-native";
import type { ImportedContact } from "./csv-import";

const CONTACT_FILE_KEY = "milord.state.v2.contacts-file";
const CONTACT_FILE_PREFIX = "milord-contacts-";
const WEB_DB_NAME = "milord-sender-storage";
const WEB_STORE_NAME = "campaigns";
const WEB_CONTACT_KEY = "contacts";

let webDbPromise: Promise<IDBDatabase> | null = null;

function openWebDb(): Promise<IDBDatabase> {
  if (webDbPromise) return webDbPromise;
  const pending = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("Le stockage IndexedDB n’est pas disponible dans ce navigateur."));
      return;
    }
    const request = indexedDB.open(WEB_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(WEB_STORE_NAME)) db.createObjectStore(WEB_STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Ouverture du stockage web impossible."));
    request.onblocked = () => reject(new Error("Le stockage web est bloqué par un autre onglet."));
  });
  webDbPromise = pending.catch((error) => {
    webDbPromise = null;
    throw error;
  });
  return webDbPromise;
}

function isContactArray(value: unknown): value is ImportedContact[] {
  return Array.isArray(value) && value.every((contact) =>
    !!contact && typeof contact.telephone === "string" &&
    !!contact.fields && typeof contact.fields === "object" && !Array.isArray(contact.fields)
  );
}

function isSafeFileName(name: string): boolean {
  return /^milord-contacts-[a-z0-9_-]+\.json$/i.test(name);
}

async function loadNativeContacts(): Promise<ImportedContact[] | null> {
  const fileName = await AsyncStorage.getItem(CONTACT_FILE_KEY);
  if (!fileName) return null;
  if (!isSafeFileName(fileName)) throw new Error("Référence de campagne locale invalide.");
  if (!FileSystem.documentDirectory) throw new Error("Le dossier de stockage de l’application est indisponible.");
  const text = await FileSystem.readAsStringAsync(`${FileSystem.documentDirectory}${fileName}`, {
    encoding: FileSystem.EncodingType.UTF8,
  });
  const contacts: unknown = JSON.parse(text);
  if (!isContactArray(contacts)) throw new Error("Le fichier de campagne local est incomplet ou invalide.");
  return contacts;
}

async function saveNativeContacts(contacts: ImportedContact[]): Promise<void> {
  if (!FileSystem.documentDirectory) throw new Error("Le dossier de stockage de l’application est indisponible.");
  const previous = await AsyncStorage.getItem(CONTACT_FILE_KEY);
  const unique = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const fileName = `${CONTACT_FILE_PREFIX}${unique}.json`;
  const uri = `${FileSystem.documentDirectory}${fileName}`;

  // Write a new snapshot first, then atomically switch the small AsyncStorage pointer.
  await FileSystem.writeAsStringAsync(uri, JSON.stringify(contacts), {
    encoding: FileSystem.EncodingType.UTF8,
  });
  try {
    await AsyncStorage.setItem(CONTACT_FILE_KEY, fileName);
  } catch (error) {
    try { await FileSystem.deleteAsync(uri, { idempotent: true }); } catch {}
    throw error;
  }

  if (previous && previous !== fileName && isSafeFileName(previous)) {
    try {
      await FileSystem.deleteAsync(`${FileSystem.documentDirectory}${previous}`, { idempotent: true });
    } catch {
      // An orphaned older snapshot is harmless; keep the newly selected one.
    }
  }
}

async function loadWebContacts(): Promise<ImportedContact[] | null> {
  if (typeof indexedDB === "undefined") return null;
  const db = await openWebDb();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(WEB_STORE_NAME, "readonly");
    const request = transaction.objectStore(WEB_STORE_NAME).get(WEB_CONTACT_KEY);
    request.onsuccess = () => {
      const value: unknown = request.result;
      if (value === undefined) resolve(null);
      else if (isContactArray(value)) resolve(value);
      else reject(new Error("Le fichier de campagne dans le navigateur est invalide."));
    };
    request.onerror = () => reject(request.error || new Error("Lecture du stockage web impossible."));
    transaction.onabort = () => reject(transaction.error || new Error("Lecture du stockage web interrompue."));
  });
}

async function saveWebContacts(contacts: ImportedContact[]): Promise<void> {
  const db = await openWebDb();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(WEB_STORE_NAME, "readwrite");
    transaction.objectStore(WEB_STORE_NAME).put(contacts, WEB_CONTACT_KEY);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error || new Error("Sauvegarde des contacts dans le navigateur impossible."));
    transaction.onabort = () => reject(transaction.error || new Error("Sauvegarde des contacts dans le navigateur interrompue."));
  });
}

/** Large contact lists live outside AsyncStorage's small Android database quota. */
export async function loadStoredContacts(): Promise<ImportedContact[] | null> {
  return Platform.OS === "web" ? loadWebContacts() : loadNativeContacts();
}

/** Store a complete snapshot before navigation so a failed write remains retryable. */
export async function saveStoredContacts(contacts: ImportedContact[]): Promise<void> {
  if (!isContactArray(contacts)) throw new Error("La liste de contacts à sauvegarder est invalide.");
  if (Platform.OS === "web") return saveWebContacts(contacts);
  return saveNativeContacts(contacts);
}
