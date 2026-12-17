export type ImportedContact = {
  telephone: string;
  fields: Record<string, string>;
};

export type CsvImportResult = {
  contacts: ImportedContact[];
  columns: string[];
  rowsRead: number;
  skippedRows: number;
  malformedRows: number;
};

type CsvRecord = { cells: string[]; malformed: boolean };

const DELIMITERS = [",", ";", "\t", "|"] as const;
const BATCH_SIZE = 1000;

function slug(value: string): string {
  return (value || "")
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

const HEADER_ALIASES: Record<string, string> = {
  prenom: "prenom",
  first: "prenom",
  firstname: "prenom",
  first_name: "prenom",
  given_name: "prenom",
  forename: "prenom",
  nom: "nom",
  last: "nom",
  lastname: "nom",
  last_name: "nom",
  surname: "nom",
  family_name: "nom",
  telephone: "telephone",
  tel: "telephone",
  phone: "telephone",
  mobile: "telephone",
  portable: "telephone",
  gsm: "telephone",
  telephone_mobile: "telephone",
  tel_mobile: "telephone",
  numero_telephone: "telephone",
  numero_de_telephone: "telephone",
  n_telephone: "telephone",
  num_telephone: "telephone",
  numero_mobile: "telephone",
  numero_portable: "telephone",
  phone_number: "telephone",
  mobile_phone: "telephone",
  phone_1: "telephone",
  phone_1_value: "telephone",
  phone_2: "telephone",
  phone_2_value: "telephone",
  iban: "iban",
  date_naissance: "date_naissance",
  date_de_naissance: "date_naissance",
  naissance: "date_naissance",
  birth_date: "date_naissance",
  date_of_birth: "date_naissance",
  dob: "date_naissance",
  email: "email",
  courriel: "email",
};

function canonicalHeader(header: string): string {
  const key = slug(header);
  if (HEADER_ALIASES[key]) return HEADER_ALIASES[key];
  if (isPhoneHeader(key)) return "telephone";
  return key;
}

function isPhoneHeader(headerOrSlug: string): boolean {
  const key = slug(headerOrSlug);
  if (HEADER_ALIASES[key] === "telephone") return true;
  return /^(?:telephone|tel|phone|mobile|portable|gsm)(?:_?\d+)?(?:_(?:value|number))?$/.test(key) ||
    /^(?:numero|num|n)_?(?:de_)?(?:telephone|tel|mobile|portable)(?:_?\d+)?$/.test(key);
}

function isHeaderRow(cells: string[]): boolean {
  const recognizedCount = cells.filter((cell) => {
    const key = slug(cell);
    return Object.prototype.hasOwnProperty.call(HEADER_ALIASES, key) || isPhoneHeader(key) ||
      ["email", "courriel", "iban", "bic", "code_postal", "adresse"].includes(key);
  }).length;
  // A single alias such as "Mobile" may be an ordinary value in a headerless row.
  // Preserve that row when another cell clearly contains a phone number.
  return recognizedCount >= 2 || (recognizedCount === 1 && !cells.some(isPhone));
}

function isPhone(value: string): boolean {
  const v = stripPhoneExtension(value);
  if (!/^\+?[\d\s().\-/]+$/.test(v)) return false;
  const digits = v.replace(/\D/g, "");
  return digits.length >= 8 && digits.length <= 15;
}

function stripPhoneExtension(value: string): string {
  return (value || "").trim().replace(/\s*(?:ext(?:ension)?\.?|poste|post)\s*(?:n[º°o.]*)?\s*[:#.-]?\s*\d+\s*$/i, "");
}

function normalizePhone(value: string): string {
  const v = stripPhoneExtension(value);
  const digits = v.replace(/\D/g, "");
  return v.startsWith("+") ? `+${digits}` : digits;
}

function detectDelimiter(raw: string): string {
  const counts = new Map<string, number>(DELIMITERS.map((d) => [d, 0]));
  let inQuotes = false;
  let records = 0;
  for (let i = 0; i < raw.length && records < 12; i++) {
    const ch = raw[i];
    if (ch === '"') {
      if (inQuotes && raw[i + 1] === '"') i++;
      else inQuotes = !inQuotes;
    } else if (!inQuotes && DELIMITERS.includes(ch as (typeof DELIMITERS)[number])) {
      counts.set(ch, (counts.get(ch) || 0) + 1);
    } else if (!inQuotes && (ch === "\n" || ch === "\r")) {
      records++;
      if (ch === "\r" && raw[i + 1] === "\n") i++;
    }
  }
  let best = ",";
  let bestCount = 0;
  for (const delimiter of DELIMITERS) {
    const count = counts.get(delimiter) || 0;
    if (count > bestCount) {
      best = delimiter;
      bestCount = count;
    }
  }
  return best;
}

function* readCsvRecords(raw: string, delimiter: string): Generator<CsvRecord> {
  let cells: string[] = [];
  let cell = "";
  let inQuotes = false;
  let afterQuote = false;
  let malformed = false;

  const finishRecord = (): CsvRecord => {
    cells.push(cell.trim());
    const record = { cells, malformed };
    cells = [];
    cell = "";
    malformed = false;
    afterQuote = false;
    return record;
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
          afterQuote = true;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === delimiter) {
      cells.push(cell.trim());
      cell = "";
      afterQuote = false;
    } else if (ch === "\n" || ch === "\r") {
      yield finishRecord();
      if (ch === "\r" && raw[i + 1] === "\n") i++;
    } else if (ch === '"' && cell.trim().length === 0 && !afterQuote) {
      cell = "";
      inQuotes = true;
    } else {
      if (ch === '"' || (afterQuote && !/\s/.test(ch))) malformed = true;
      if (!afterQuote || /\s/.test(ch)) cell += ch;
    }
  }

  if (inQuotes) malformed = true;
  if (cells.length > 0 || cell.length > 0 || malformed || raw.length > 0 && !/[\r\n]$/.test(raw)) {
    yield finishRecord();
  }
}

function uniqueColumns(headers: string[]): string[] {
  const seen = new Map<string, number>();
  return headers.map((header, index) => {
    const base = canonicalHeader(header) || `col${index + 1}`;
    const count = (seen.get(base) || 0) + 1;
    seen.set(base, count);
    return count === 1 ? base : `${base}_${count}`;
  });
}

/** Parse contact exports in cooperative batches so React Native can process UI events. */
export async function parseCsvContacts(
  input: string,
  onProgress?: (rowsRead: number) => void,
): Promise<CsvImportResult> {
  const raw = (input || "").replace(/^\uFEFF/, "");
  if (!raw.trim()) return { contacts: [], columns: [], rowsRead: 0, skippedRows: 0, malformedRows: 0 };

  const delimiter = detectDelimiter(raw);
  const records = readCsvRecords(raw, delimiter);
  const first = records.next();
  if (first.done) return { contacts: [], columns: [], rowsRead: 0, skippedRows: 0, malformedRows: 0 };

  const headerPresent = !first.value.malformed && isHeaderRow(first.value.cells);
  let columns: string[];
  let phoneIndices: number[] = [];
  let pendingFirst: CsvRecord | null = null;

  if (headerPresent) {
    columns = uniqueColumns(first.value.cells);
    phoneIndices = columns.flatMap((column, index) =>
      column === "telephone" || /^telephone_\d+$/.test(column) ? [index] : []
    );
  } else {
    const firstCells = first.value.cells;
    columns = firstCells.map((cell, index) => {
      const value = cell.trim();
      if (isPhone(value)) return "telephone";
      if (/^[A-Z]{2}\d{2}[\dA-Z\s]{8,}$/i.test(value.replace(/\s+/g, ""))) return "iban";
      if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(value) || /^\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}$/.test(value)) return "date_naissance";
      if (firstCells.length <= 3 && index === 0) return "prenom";
      if (firstCells.length <= 3 && index === 1) return "nom";
      return `col${index + 1}`;
    });
    phoneIndices = columns.flatMap((column, index) => column === "telephone" ? [index] : []);
    pendingFirst = first.value;
  }

  const contacts: ImportedContact[] = [];
  let rowsRead = 0;
  let skippedRows = 0;
  let malformedRows = 0;
  let batchCount = 0;

  const process = (record: CsvRecord) => {
    rowsRead++;
    if (record.malformed) {
      malformedRows++;
      skippedRows++;
      return;
    }
    const cells = record.cells;
    if (cells.every((cell) => !cell.trim())) return;

    let selectedPhone = "";
    if (phoneIndices.length > 0) {
      // Use the first valid value among explicitly named phone columns; never substitute an ID or IBAN.
      selectedPhone = phoneIndices.map((index) => cells[index] || "").find(isPhone) || "";
    } else {
      const candidate = cells.find((cell) => isPhone(cell));
      selectedPhone = candidate || "";
    }
    if (!isPhone(selectedPhone)) {
      skippedRows++;
      return;
    }

    const fields: Record<string, string> = {};
    for (let i = 0; i < cells.length; i++) {
      const key = columns[i] || `col${i + 1}`;
      fields[key] = cells[i] ?? "";
    }
    const telephone = normalizePhone(selectedPhone);
    fields.telephone = telephone;
    contacts.push({ telephone, fields });
  };

  if (pendingFirst) process(pendingFirst);
  while (true) {
    const next = records.next();
    if (next.done) break;
    process(next.value);
    batchCount++;
    if (batchCount >= BATCH_SIZE) {
      batchCount = 0;
      onProgress?.(rowsRead);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  const columnSet = new Set(columns);
  columnSet.add("telephone");
  onProgress?.(rowsRead);
  return {
    contacts,
    columns: Array.from(columnSet),
    rowsRead,
    skippedRows,
    malformedRows,
  };
}
