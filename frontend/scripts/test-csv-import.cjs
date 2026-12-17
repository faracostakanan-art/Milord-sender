const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const sourcePath = path.join(__dirname, "..", "lib", "csv-import.ts");
const source = fs.readFileSync(sourcePath, "utf8");
const js = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText;
const moduleRef = { exports: {} };
vm.runInNewContext(js, {
  exports: moduleRef.exports,
  module: moduleRef,
  require,
  setTimeout,
  console,
});
const { parseCsvContacts } = moduleRef.exports;

(async () => {
  const basic = await parseCsvContacts(
    '\uFEFFPrénom,Nom,Téléphone,IBAN,Date de naissance,Note\r\n' +
    'Élodie,D\'Avila,06 12 34 56 78,FR7612345678901234567890123,01/02/1980,"dit ""bonjour,"", merci"\r\n' +
    'Mélanie,Dupont,+33 (6) 12-34-56-79,FR001234567890,2001-12-03,"ligne 1\nligne 2"',
  );
  assert.equal(basic.contacts.length, 2);
  assert.equal(basic.columns[0], "prenom");
  assert.equal(basic.contacts[0].fields.prenom, "Élodie");
  assert.equal(basic.contacts[0].fields.nom, "D'Avila");
  assert.equal(basic.contacts[0].telephone, "0612345678");
  assert.equal(basic.contacts[0].fields.iban, "FR7612345678901234567890123");
  assert.equal(basic.contacts[0].fields.date_naissance, "01/02/1980");
  assert.equal(basic.contacts[0].fields.note, 'dit "bonjour,", merci');
  assert.equal(basic.contacts[1].fields.note, "ligne 1\nligne 2");

  const aliases = await parseCsvContacts(
    "first_name;surname;numero de téléphone;iban;date de naissance\n" +
    "Zoé;O'Neil;0033 6 12 34 56 70;FR761234567890;1999-08-09",
  );
  assert.equal(aliases.contacts.length, 1);
  assert.equal(aliases.contacts[0].fields.prenom, "Zoé");
  assert.equal(aliases.contacts[0].fields.nom, "O'Neil");
  assert.equal(aliases.contacts[0].telephone, "0033612345670");
  assert.equal(aliases.contacts[0].fields.iban, "FR761234567890");
  assert.equal(aliases.contacts[0].fields.date_naissance, "1999-08-09");

  const tabSeparated = await parseCsvContacts("Prénom\tTéléphone\nNoé\t0612345678");
  assert.equal(tabSeparated.contacts.length, 1);
  assert.equal(tabSeparated.contacts[0].fields.prenom, "Noé");

  const pipeSeparated = await parseCsvContacts("prenom|nom|tel|iban|date_naissance\nLéa|Martin|0612345679|FR001234|02/03/2000");
  assert.equal(pipeSeparated.contacts.length, 1);
  assert.equal(pipeSeparated.contacts[0].fields.iban, "FR001234");
  assert.equal(pipeSeparated.contacts[0].fields.date_naissance, "02/03/2000");

  const legacy = await parseCsvContacts("Amélie;Martin;0612345678\nSamir;Durand;0712345678\n");
  assert.equal(legacy.contacts.length, 2, "headerless input must not discard its first data row");
  assert.equal(legacy.contacts[0].fields.prenom, "Amélie");
  assert.equal(legacy.contacts[0].fields.nom, "Martin");
  assert.equal(legacy.contacts[0].telephone, "0612345678");

  const headerlessAliasValue = await parseCsvContacts(
    "Jean;Mobile;0612345678\nMarie;Martin;0612345679",
  );
  assert.equal(headerlessAliasValue.contacts.length, 2, "an alias-valued data cell must not turn a row into a header");
  assert.equal(headerlessAliasValue.contacts[0].fields.prenom, "Jean");
  assert.equal(headerlessAliasValue.contacts[0].fields.nom, "Mobile");
  assert.equal(headerlessAliasValue.contacts[0].telephone, "0612345678");

  const authoritativePhone = await parseCsvContacts(
    "id,telephone,nom\n123456789012345,12345,Test\n123456789012346,0612345678,Valide",
  );
  assert.equal(authoritativePhone.contacts.length, 1, "invalid named phone must not fall back to a numeric ID");
  assert.equal(authoritativePhone.contacts[0].fields.nom, "Valide");
  assert.equal(authoritativePhone.skippedRows, 1);

  const alternatePhoneColumn = await parseCsvContacts(
    "Prenom,Nom,Téléphone,Mobile\nAlice,Martin,,0612345678",
  );
  assert.equal(alternatePhoneColumn.contacts.length, 1, "a valid secondary phone column must be used when the first is empty");
  assert.equal(alternatePhoneColumn.contacts[0].telephone, "0612345678");

  const phoneTypeBeforeNumber = await parseCsvContacts(
    "prenom,telephone_type,telephone\nAlice,Mobile,0612345678",
  );
  assert.equal(phoneTypeBeforeNumber.contacts.length, 1, "a descriptive telephone_type column must not hide the phone number");

  const googlePhoneHeaders = await parseCsvContacts(
    "Given Name,Family Name,Phone 1 - Value,Phone 2 - Value,IBAN,Date of Birth\n" +
    "Amina,Martin,,+33 (0)6 12/34/56/78 ext. 9,FR761234567890,1988-04-05",
  );
  assert.equal(googlePhoneHeaders.contacts.length, 1, "Google-style repeated phone headers and common separators should be recognized");
  assert.equal(googlePhoneHeaders.contacts[0].telephone, "+330612345678");
  assert.equal(googlePhoneHeaders.contacts[0].fields.prenom, "Amina");
  assert.equal(googlePhoneHeaders.contacts[0].fields.nom, "Martin");
  assert.equal(googlePhoneHeaders.contacts[0].fields.iban, "FR761234567890");
  assert.equal(googlePhoneHeaders.contacts[0].fields.date_naissance, "1988-04-05");

  const malformed = await parseCsvContacts('prenom,telephone\n"jamais fermé,0612345678');
  assert.equal(malformed.contacts.length, 0);
  assert.equal(malformed.malformedRows, 1);
  assert.equal(malformed.skippedRows, 1);

  const total = 50_000;
  const lines = ["prenom,nom,telephone,iban,date de naissance,commentaire"];
  for (let i = 0; i < total; i++) {
    lines.push(`Prénom${i},Nom${i},06${String(i).padStart(8, "0")},FR${String(i).padStart(25, "0")},01/02/1980,"note,${i}"`);
  }
  let progressCallbacks = 0;
  const large = await parseCsvContacts(lines.join("\n"), () => { progressCallbacks++; });
  assert.equal(large.contacts.length, total);
  assert.equal(large.rowsRead, total);
  assert.equal(large.contacts[0].fields.prenom, "Prénom0");
  assert.equal(large.contacts[total - 1].telephone, `06${String(total - 1).padStart(8, "0")}`);
  assert.ok(progressCallbacks >= 50, `expected cooperative progress callbacks, got ${progressCallbacks}`);

  console.log(`CSV tests passed: RFC-style quoting, multiline cells, BOM, aliases, text-preserving IBAN/dates, malformed rows, explicit phone validation, and ${large.contacts.length.toLocaleString()} contacts.`);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
