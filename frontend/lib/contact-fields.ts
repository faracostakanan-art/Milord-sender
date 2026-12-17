export type ContactFieldSource = {
  telephone?: string;
  prenom?: string;
  nom?: string;
  fields?: Record<string, string>;
};

const FIELD_ALIASES: Record<string, string> = {
  first: "prenom",
  firstname: "prenom",
  first_name: "prenom",
  given_name: "prenom",
  forename: "prenom",
  last: "nom",
  lastname: "nom",
  last_name: "nom",
  surname: "nom",
  family_name: "nom",
  nom_de_famille: "nom",
  telephone: "telephone",
  tel: "telephone",
  phone: "telephone",
  mobile: "telephone",
  portable: "telephone",
  gsm: "telephone",
  phone_number: "telephone",
  mobile_phone: "telephone",
  date_de_naissance: "date_naissance",
  naissance: "date_naissance",
  birth_date: "date_naissance",
  date_of_birth: "date_naissance",
  birthdate: "date_naissance",
  dob: "date_naissance",
};

const FIELD_FALLBACKS: Record<string, string[]> = {
  prenom: ["prenom", "first", "firstname", "first_name", "given_name", "forename"],
  nom: ["nom", "last", "lastname", "last_name", "surname", "family_name"],
  telephone: ["telephone", "tel", "phone", "mobile", "portable", "gsm", "phone_number", "mobile_phone"],
  date_naissance: ["date_naissance", "date_de_naissance", "naissance", "birth_date", "date_of_birth", "dob"],
};

export function normalizeFieldKey(value: string): string {
  return (value || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export function canonicalFieldKey(value: string): string {
  const key = normalizeFieldKey(value);
  return FIELD_ALIASES[key] || key;
}

export function getContactField(contact: ContactFieldSource, key: string): string {
  const fields = contact.fields || {};
  const normalized = normalizeFieldKey(key);
  const canonical = canonicalFieldKey(key);
  const candidates = Array.from(new Set([
    canonical,
    ...(FIELD_FALLBACKS[canonical] || []),
    normalized,
  ]));
  for (const candidate of candidates) {
    const value = fields[candidate];
    if (value != null && String(value) !== "") return String(value);
  }

  const legacy = contact as Record<string, unknown>;
  const legacyValue = legacy[canonical] ?? legacy[normalized];
  return legacyValue == null ? "" : String(legacyValue);
}

/** Resolve user-entered placeholders even when they contain accents, spaces, or common aliases. */
export function personalizeMessage(template: string, contact: ContactFieldSource): string {
  return (template || "").replace(/\{([^{}]+)\}/g, (_match, rawKey: string) =>
    getContactField(contact, rawKey)
  );
}

export function findUnknownPlaceholders(template: string, availableFields: string[]): string[] {
  const available = new Set(availableFields.flatMap((field) => {
    const normalized = normalizeFieldKey(field);
    return [normalized, canonicalFieldKey(normalized)];
  }));
  const unknown = new Set<string>();
  for (const match of (template || "").matchAll(/\{([^{}]+)\}/g)) {
    const requested = normalizeFieldKey(match[1]);
    if (!requested) continue;
    const canonical = canonicalFieldKey(requested);
    if (!available.has(requested) && !available.has(canonical)) unknown.add(match[1].trim());
  }
  return Array.from(unknown);
}
