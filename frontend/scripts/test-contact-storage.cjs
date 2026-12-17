const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const values = new Map();
const files = new Map();
const asyncStorage = {
  async getItem(key) { return values.has(key) ? values.get(key) : null; },
  async setItem(key, value) { values.set(key, value); },
};
const fileSystem = {
  documentDirectory: "file:///milord/",
  EncodingType: { UTF8: "utf8" },
  async writeAsStringAsync(uri, content) { files.set(uri, content); },
  async readAsStringAsync(uri) {
    if (!files.has(uri)) throw new Error(`File not found: ${uri}`);
    return files.get(uri);
  },
  async deleteAsync(uri) { files.delete(uri); },
};
const reactNative = { Platform: { OS: "android" } };
const sourcePath = path.join(__dirname, "..", "lib", "contact-storage.ts");
const source = fs.readFileSync(sourcePath, "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const moduleRef = { exports: {} };
const requireMock = (id) => {
  if (id === "@react-native-async-storage/async-storage") return { __esModule: true, default: asyncStorage };
  if (id === "expo-file-system/legacy") return fileSystem;
  if (id === "react-native") return reactNative;
  throw new Error(`Unexpected module request: ${id}`);
};
vm.runInNewContext(js, { exports: moduleRef.exports, module: moduleRef, require: requireMock, indexedDB: undefined });
const { loadStoredContacts, saveStoredContacts } = moduleRef.exports;

(async () => {
  assert.equal(await loadStoredContacts(), null, "no existing snapshot should be reported as null");

  const total = 50_000;
  const contacts = Array.from({ length: total }, (_, i) => {
    const telephone = `06${String(i).padStart(8, "0")}`;
    return {
      telephone,
      fields: {
        prenom: `Prénom${i}`,
        nom: `Nom${i}`,
        telephone,
        iban: `FR${String(i).padStart(25, "0")}`,
        date_naissance: "01/02/1980",
      },
    };
  });

  await saveStoredContacts(contacts);
  const pointerKey = "milord.state.v2.contacts-file";
  const pointer = values.get(pointerKey);
  assert.match(pointer, /^milord-contacts-[a-z0-9_-]+\.json$/i);
  assert.ok(Buffer.byteLength(pointer) < 100, "AsyncStorage should contain only a tiny file pointer");
  assert.ok([...values.values()].every((value) => !value.includes("Prénom49999")), "contact payload must not be stored in AsyncStorage");
  assert.equal(files.size, 1, "the contact list should be stored as a document file");

  const restored = await loadStoredContacts();
  assert.equal(restored.length, total);
  assert.equal(restored[0].fields.prenom, "Prénom0");
  assert.equal(restored[total - 1].telephone, "0600049999");

  await saveStoredContacts([contacts[0]]);
  assert.equal(files.size, 1, "replacing a campaign should clean up the previous snapshot");
  assert.equal((await loadStoredContacts()).length, 1);

  console.log(`Contact storage tests passed: ${total.toLocaleString()} contacts saved and restored outside AsyncStorage.`);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
