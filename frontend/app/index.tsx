import React, { useEffect, useMemo, useRef, useState, useCallback } from "react";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  TextInput,
  ScrollView,
  FlatList,
  SafeAreaView,
  KeyboardAvoidingView,
  Platform,
  Linking,
  Alert,
  ActivityIndicator,
  PermissionsAndroid,
  InteractionManager,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { Feather } from "@expo/vector-icons";
import AsyncStorage from "@react-native-async-storage/async-storage";

// Native SMS sender — Android only, loaded conditionally to avoid web crashes
let NativeSms: { sendSms?: (phone: string, text: string, sim?: number) => Promise<void> } = {};
if (Platform.OS === "android") {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    NativeSms = require("expo-android-sms-sender");
  } catch (e) {
    NativeSms = {};
  }
}

// ---------- Colors (Crimson / Dark) ----------
const C = {
  bg: "#0A0A0A",
  surface: "#1A1A1A",
  surfaceElev: "#242424",
  primary: "#FF3B5C", // crimson/coral
  primaryDim: "rgba(255,59,92,0.15)",
  primarySoft: "rgba(255,59,92,0.08)",
  primaryGlow: "rgba(255,59,92,0.5)",
  text: "#FFFFFF",
  muted: "#9A9A9A",
  mutedStrong: "#6A6A6A",
  border: "rgba(255,255,255,0.08)",
  imessage: "#34C759",
  imessageDim: "rgba(52,199,89,0.15)",
};

const FONT = Platform.select({ web: "'Manrope', sans-serif", default: "System" });

// ---------- Types ----------
type Contact = {
  telephone: string;
  fields: Record<string, string>; // all columns by name (lowercase, slugified)
};

type State = {
  contacts: Contact[];
  template: string;
  sent: number[]; // indices of sent contacts
  columns?: string[]; // detected column names
  sendMode?: "sim" | "infobip" | "ovh"; // SIM card / Infobip API / OVH API
  senderId?: string; // alphanumeric sender used in API modes
};

const STORAGE_KEY = "milord.state.v2";
const DEFAULT_TEMPLATE = "Bonjour {prenom} {nom},";
const DEFAULT_DELAY_MS = 1500; // 1.5s between SMS
const DEFAULT_SENDER_ID = "INFO SG";

const BACKEND_URL = process.env.EXPO_PUBLIC_BACKEND_URL || "";
const API_BASE = `${BACKEND_URL}/api`;

const PHONE_HINTS = [
  "telephone", "tel", "phone", "mobile", "portable",
  "numero", "num", "gsm", "cellular", "cell", "sms",
];

function looksLikePhone(s: string): boolean {
  return /^[+\d][\d\s().-]{5,}$/.test((s || "").trim());
}

function detectColumnType(value: string): string | null {
  const v = (value || "").trim();
  if (!v) return null;
  if (looksLikePhone(v)) return "telephone";
  if (/@/.test(v) && /\.[a-z]{2,}$/i.test(v)) return "email";
  if (/^[A-Z]{2}\d{2}[\dA-Z\s]{8,}$/i.test(v.replace(/\s+/g, ""))) return "iban";
  if (/^[A-Z]{4}[A-Z0-9]{4}([A-Z0-9]{3})?$/.test(v)) return "bic";
  if (/^\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}$/.test(v)) return "date_naissance";
  if (/[A-Za-zÀ-ÿ]+\s*\(\d{4,5}\)/.test(v)) return "ville";
  if (/^\d{5}$/.test(v)) return "code_postal";
  if (/^\d+\s+[A-Za-zÀ-ÿ]/.test(v) && v.length > 6) return "adresse";
  if (/^[A-ZÀ-Ÿ][a-zà-ÿ]+(\s+[A-ZÀ-Ÿ][a-zà-ÿ]+)+$/.test(v)) return "nom";
  return null;
}

function slug(s: string): string {
  return (s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// ---------- Helpers ----------
function parseContacts(raw: string): { contacts: Contact[]; columns: string[] } {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return { contacts: [], columns: [] };

  // Detect best separator on first line: tab, pipe, semicolon, comma
  const seps: { ch: string; re: RegExp; count: number }[] = [
    { ch: "\t", re: /\t/g, count: 0 },
    { ch: "|", re: /\|/g, count: 0 },
    { ch: ";", re: /;/g, count: 0 },
    { ch: ",", re: /,/g, count: 0 },
  ];
  for (const s of seps) s.count = (lines[0].match(s.re) || []).length;
  seps.sort((a, b) => b.count - a.count);
  const sepCh = seps[0].count > 0 ? seps[0].ch : ",";
  const splitRe = new RegExp(
    sepCh === "\t" ? "\\t" : sepCh === "|" ? "\\|" : sepCh === ";" ? ";" : ","
  );

  const splitLine = (line: string) =>
    line.split(splitRe).map((c) => c.replace(/^\s*"|"\s*$/g, "").trim());

  // Detect header row: at least one cell that does NOT look like a phone AND no cell looks like an email
  const firstCells = splitLine(lines[0]);
  const anyPhone = firstCells.some((c) => looksLikePhone(c));
  const anyEmail = firstCells.some((c) => /@/.test(c));
  const hasHeader = !anyPhone && !anyEmail && firstCells.length >= 2;

  let columns: string[];
  let dataLines: string[];
  if (hasHeader) {
    columns = firstCells.map((h, i) => slug(h) || `col${i + 1}`);
    dataLines = lines.slice(1);
  } else {
    // Smart detection: scan first data row to guess column types
    const used = new Set<string>();
    columns = firstCells.map((cell, i) => {
      const t = detectColumnType(cell);
      if (t && !used.has(t)) {
        used.add(t);
        return t;
      }
      // legacy fallback for first 3 cols when no detection
      if (i === 0 && firstCells.length <= 3 && !used.has("prenom")) { used.add("prenom"); return "prenom"; }
      if (i === 1 && firstCells.length <= 3 && !used.has("nom")) { used.add("nom"); return "nom"; }
      if (i === 2 && firstCells.length <= 3 && !used.has("telephone")) { used.add("telephone"); return "telephone"; }
      return `col${i + 1}`;
    });
    // Ensure at least one telephone column
    if (!columns.includes("telephone")) {
      const phoneCellIdx = firstCells.findIndex((c) => looksLikePhone(c));
      if (phoneCellIdx >= 0) columns[phoneCellIdx] = "telephone";
    }
    dataLines = lines;
  }

  // Find phone column index by name hint, else by content scan
  let phoneIdx = columns.findIndex((c) => PHONE_HINTS.some((h) => c.includes(h)));

  const contacts: Contact[] = [];
  for (const line of dataLines) {
    const cells = splitLine(line);
    if (cells.every((c) => !c)) continue;

    // detect phone for this row
    let telephone = "";
    let usedIdx = phoneIdx;
    if (phoneIdx >= 0 && cells[phoneIdx] && looksLikePhone(cells[phoneIdx])) {
      telephone = cells[phoneIdx];
    } else {
      const idx = cells.findIndex((c) => looksLikePhone(c));
      if (idx >= 0) {
        telephone = cells[idx];
        usedIdx = idx;
      }
    }
    if (!telephone) continue;
    telephone = telephone.replace(/\s+/g, "");

    // build fields dictionary
    const fields: Record<string, string> = {};
    for (let i = 0; i < cells.length; i++) {
      const key = columns[i] || `col${i + 1}`;
      fields[key] = cells[i] || "";
    }
    // ensure 'telephone' alias is set so {telephone} works in templates
    if (!fields["telephone"]) fields["telephone"] = telephone;
    if (usedIdx >= 0 && columns[usedIdx]) {
      // also alias the detected column under its real name
    }

    contacts.push({ telephone, fields });
  }

  // Recompute final columns from any contact (in case header missed cols)
  const colSet = new Set<string>(columns);
  for (const c of contacts) Object.keys(c.fields).forEach((k) => colSet.add(k));
  return { contacts, columns: Array.from(colSet) };
}

function personalize(tpl: string, c: Contact): string {
  return (tpl || "").replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key) => {
    const k = slug(key);
    if (c.fields && Object.prototype.hasOwnProperty.call(c.fields, k)) {
      return c.fields[k] || "";
    }
    // backwards-compat: if old contacts only had prenom/nom/telephone direct props
    const anyC = c as any;
    if (k === "prenom" && anyC.prenom) return anyC.prenom;
    if (k === "nom" && anyC.nom) return anyC.nom;
    if (k === "telephone" && anyC.telephone) return anyC.telephone;
    return "";
  });
}

// Get a friendly display name for a contact
function contactDisplayName(c: Contact): string {
  const f = c.fields || {};
  const parts: string[] = [];
  for (const k of ["prenom", "first", "firstname", "first_name", "name"]) {
    if (f[k]) { parts.push(f[k]); break; }
  }
  for (const k of ["nom", "last", "lastname", "last_name", "surname"]) {
    if (f[k]) { parts.push(f[k]); break; }
  }
  if (parts.length > 0) return parts.join(" ").trim();
  return c.telephone;
}

function cleanPhone(raw: string): string {
  // Keep leading + if present, strip all non-digits otherwise
  const trimmed = (raw || "").trim();
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/[^\d]/g, "");
  return hasPlus ? `+${digits}` : digits;
}

function normalizePhoneIntl(raw: string): string {
  // Convert French national '06xxxxxxxx' to international '+336xxxxxxxx'
  const cleaned = cleanPhone(raw);
  if (cleaned.startsWith("+")) return cleaned;
  if (cleaned.startsWith("00")) return "+" + cleaned.slice(2);
  if (cleaned.startsWith("0") && cleaned.length >= 10) return "+33" + cleaned.slice(1);
  if (cleaned.startsWith("33")) return "+" + cleaned;
  return "+" + cleaned;
}

function buildSmsUrl(phone: string, body: string): string {
  const cleaned = cleanPhone(phone);
  const encoded = encodeURIComponent(body);
  // iOS uses '&body=' after the phone number (iOS 6+)
  return `sms:${cleaned}&body=${encoded}`;
}

function triggerSmsUrl(url: string): boolean {
  if (Platform.OS !== "web") {
    Linking.openURL(url).catch(() => {});
    return true;
  }
  try {
    // Prefer an anchor click with target="_top" so it escapes any iframe context
    const a = document.createElement("a");
    a.href = url;
    a.target = "_top";
    a.rel = "noopener";
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try { document.body.removeChild(a); } catch {}
    }, 1000);
    return true;
  } catch {
    try {
      // Fallback to window.top.location for iframe breakout
      if (window.top) window.top.location.href = url;
      else window.location.href = url;
      return true;
    } catch {
      return false;
    }
  }
}

async function pickTextFileWeb(): Promise<string | null> {
  if (Platform.OS !== "web") {
    let DocumentPicker: any;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      DocumentPicker = require("expo-document-picker");
    } catch (e: any) {
      Alert.alert("Erreur", `Module DocumentPicker introuvable : ${e?.message || e}`);
      return null;
    }
    let res: any;
    try {
      res = await DocumentPicker.getDocumentAsync({
        type: "*/*",
        copyToCacheDirectory: true,
        multiple: false,
      });
    } catch (e: any) {
      Alert.alert("Erreur sélecteur", `Impossible d'ouvrir le sélecteur : ${e?.message || e}`);
      return null;
    }
    if (res?.canceled) return null;
    const asset = res?.assets?.[0] || res; // SDK 50+ vs older
    const uri = asset?.uri;
    if (!uri) {
      Alert.alert("Erreur", "Aucun fichier sélectionné (URI vide).");
      return null;
    }

    // Try multiple strategies to read the content (Android content:// URIs are tricky)
    const errors: string[] = [];

    // Strategy 1 — fetch() works for content:// and file:// on Android
    try {
      const r = await fetch(uri);
      const txt = await r.text();
      if (typeof txt === "string" && txt.length > 0) return txt;
      errors.push("fetch: vide");
    } catch (e: any) {
      errors.push(`fetch: ${e?.message || e}`);
    }

    // Strategy 2 — expo-file-system legacy API
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const FSL = require("expo-file-system/legacy");
      const txt = await FSL.readAsStringAsync(uri, { encoding: "utf8" });
      if (typeof txt === "string" && txt.length > 0) return txt;
      errors.push("FS-legacy: vide");
    } catch (e: any) {
      errors.push(`FS-legacy: ${e?.message || e}`);
    }

    // Strategy 3 — expo-file-system new API
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const FSN = require("expo-file-system");
      if (FSN.File) {
        const f = new FSN.File(uri);
        const txt = await f.text();
        if (typeof txt === "string" && txt.length > 0) return txt;
        errors.push("FS-new: vide");
      } else if (FSN.readAsStringAsync) {
        const txt = await FSN.readAsStringAsync(uri, { encoding: "utf8" });
        if (typeof txt === "string" && txt.length > 0) return txt;
        errors.push("FS-readAs: vide");
      }
    } catch (e: any) {
      errors.push(`FS-new: ${e?.message || e}`);
    }

    Alert.alert(
      "Lecture impossible",
      `Le fichier a été sélectionné mais n'a pas pu être lu.\n\nURI : ${uri.slice(0, 80)}\n\nDétails :\n${errors.join("\n")}`
    );
    return null;
  }

  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".csv,.txt,text/csv,text/plain";
    input.style.display = "none";
    input.onchange = () => {
      const file = input.files && input.files[0];
      if (!file) return resolve(null);
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => resolve(null);
      reader.readAsText(file);
    };
    document.body.appendChild(input);
    input.click();
    setTimeout(() => {
      try { document.body.removeChild(input); } catch {}
    }, 60000);
  });
}

// ---------- Screens ----------
type Screen = "home" | "import" | "template" | "send";

export default function App() {
  const [screen, setScreen] = useState<Screen>("home");
  const [state, setState] = useState<State>({ contacts: [], template: DEFAULT_TEMPLATE, sent: [], columns: [] });
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    AsyncStorage.getItem(STORAGE_KEY).then((raw) => {
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          // migrate old format ({prenom, nom, telephone}) to new ({telephone, fields})
          const migrated = (parsed.contacts || []).map((c: any) => {
            if (c && c.fields) return c;
            const fields: Record<string, string> = {};
            if (c?.prenom) fields["prenom"] = c.prenom;
            if (c?.nom) fields["nom"] = c.nom;
            if (c?.telephone) fields["telephone"] = c.telephone;
            return { telephone: c?.telephone || "", fields };
          });
          setState({
            contacts: migrated,
            template: parsed.template || DEFAULT_TEMPLATE,
            sent: parsed.sent || [],
            columns: parsed.columns || [],
            sendMode: parsed.sendMode || "sim",
            senderId: parsed.senderId || DEFAULT_SENDER_ID,
          });
        } catch {}
      }
      setLoaded(true);
    });
  }, []);

  const update = async (patch: Partial<State>) => {
    const next = { ...state, ...patch };
    setState(next);
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  };

  if (!loaded) {
    return (
      <View style={[styles.center, { flex: 1, backgroundColor: C.bg }]}>
        <ActivityIndicator color={C.primary} />
      </View>
    );
  }

  return (
    <SafeAreaView style={styles.safe} testID="milord-root">
      <StatusBar style="light" />
      <View style={styles.appWrap}>
        <View style={styles.mobileFrame}>
          {screen === "home" && (
            <HomeScreen
              hasDraft={state.contacts.length > 0}
              onStart={() => setScreen(state.contacts.length > 0 ? "send" : "import")}
              onGoImport={() => setScreen("import")}
              onReset={async () => {
                await update({ contacts: [], template: DEFAULT_TEMPLATE, sent: [], columns: [] });
              }}
            />
          )}
          {screen === "import" && (
            <ImportScreen
              initial={state.contacts}
              onBack={() => setScreen("home")}
              onNext={async (contacts, columns) => {
                await update({ contacts, columns, sent: [] });
                setScreen("template");
              }}
            />
          )}
          {screen === "template" && (
            <TemplateScreen
              template={state.template}
              contacts={state.contacts}
              columns={state.columns || []}
              onBack={() => setScreen("import")}
              onNext={async (template) => {
                await update({ template });
                setScreen("send");
              }}
            />
          )}
          {screen === "send" && (
            <SendScreen
              state={state}
              onBack={() => setScreen("template")}
              onUpdate={update}
            />
          )}
        </View>
      </View>
    </SafeAreaView>
  );
}

// ---------- HOME ----------
function HomeScreen({
  hasDraft,
  onStart,
  onGoImport,
  onReset,
}: {
  hasDraft: boolean;
  onStart: () => void;
  onGoImport: () => void;
  onReset: () => void;
}) {
  return (
    <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 60 }} testID="home-screen">
      {/* Hero */}
      <View style={{ alignItems: "center", marginTop: 12 }}>
        <View style={styles.heroLogo}>
          <Feather name="send" size={44} color="#FFFFFF" />
        </View>
        <Text style={styles.heroTitle}>MILORD SENDER</Text>
        <Text style={styles.heroSub}>
          Envois SMS personnalisés depuis votre fichier clients
        </Text>
      </View>

      {/* Steps */}
      <View style={{ marginTop: 32, gap: 12 }}>
        <StepCard
          n={1}
          title="Importez votre fichier"
          sub={
            <Text style={styles.stepSub}>
              CSV avec virgules ou TXT avec <Text style={styles.kbd}>|</Text>
            </Text>
          }
        />
        <StepCard
          n={2}
          title="Rédigez votre message"
          sub={
            <Text style={styles.stepSub}>
              Utilisez <Text style={styles.tag}>{"{prenom}"}</Text> et{" "}
              <Text style={styles.tag}>{"{nom}"}</Text>
            </Text>
          }
        />
        <StepCard
          n={3}
          title="Envoyer tout d'un coup"
          sub={<Text style={styles.stepSub}>Un seul bouton lance tous les SMS en chaîne</Text>}
        />
      </View>

      {/* CTA */}
      <TouchableOpacity
        style={[styles.btnPrimary, { marginTop: 28 }]}
        onPress={onStart}
        testID="start-btn"
        activeOpacity={0.85}
      >
        <Text style={styles.btnPrimaryText}>
          {hasDraft ? "Reprendre l'envoi  →" : "Commencer  →"}
        </Text>
      </TouchableOpacity>

      {hasDraft && (
        <View style={{ flexDirection: "row", gap: 10, marginTop: 10 }}>
          <TouchableOpacity
            style={[styles.btnGhost, { flex: 1 }]}
            onPress={onGoImport}
            testID="new-campaign-btn"
          >
            <Text style={styles.btnGhostText}>Nouveau fichier</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.btnGhost, { flex: 1 }]}
            onPress={() => {
              if (Platform.OS === "web") {
                if (window.confirm("Effacer la campagne en cours ?")) onReset();
              } else {
                Alert.alert("Réinitialiser", "Effacer la campagne en cours ?", [
                  { text: "Annuler", style: "cancel" },
                  { text: "Effacer", style: "destructive", onPress: onReset },
                ]);
              }
            }}
            testID="reset-all-btn"
          >
            <Text style={[styles.btnGhostText, { color: C.muted }]}>Effacer</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Tip */}
      <View style={styles.tipBox}>
        <Feather name="smartphone" size={14} color={C.muted} />
        <Text style={styles.tipText}>
          Ajoutez cette page à votre écran d&apos;accueil pour l&apos;utiliser comme une vraie app
          (Safari → Partager → &quot;Sur l&apos;écran d&apos;accueil&quot;).
        </Text>
      </View>
    </ScrollView>
  );
}

function StepCard({ n, title, sub }: { n: number; title: string; sub: React.ReactNode }) {
  return (
    <View style={styles.stepCard}>
      <View style={styles.stepBadge}>
        <Text style={styles.stepBadgeText}>{n}</Text>
      </View>
      <View style={{ flex: 1 }}>
        <Text style={styles.stepTitle}>{title}</Text>
        {sub}
      </View>
    </View>
  );
}

// ---------- IMPORT ----------
function ImportScreen({
  initial,
  onBack,
  onNext,
}: {
  initial: Contact[];
  onBack: () => void;
  onNext: (c: Contact[], columns: string[]) => void;
}) {
  // Rebuild raw text from existing contacts (preserve all columns)
  const initialRaw = useMemo(() => {
    if (!initial || initial.length === 0) return "";
    const cols = Array.from(
      new Set(initial.flatMap((c) => Object.keys(c.fields || {})))
    );
    const header = cols.join(",");
    const lines = initial.map((c) => cols.map((k) => c.fields?.[k] ?? "").join(","));
    return [header, ...lines].join("\n");
  }, [initial]);

  const [raw, setRaw] = useState(initialRaw);
  const [fileName, setFileName] = useState<string>("");
  const [helpOpen, setHelpOpen] = useState(false);

  // Debounced parsing: avoids re-parsing 5000+ rows on every keystroke
  const [parsed, setParsed] = useState<{ contacts: Contact[]; columns: string[] }>({ contacts: [], columns: [] });
  const [parsing, setParsing] = useState(false);
  useEffect(() => {
    if (!raw) {
      setParsed({ contacts: [], columns: [] });
      setParsing(false);
      return;
    }
    setParsing(true);
    const timer = setTimeout(() => {
      InteractionManager.runAfterInteractions(() => {
        try {
          const result = parseContacts(raw);
          setParsed(result);
        } catch {
          setParsed({ contacts: [], columns: [] });
        }
        setParsing(false);
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [raw]);

  const contacts = parsed.contacts;
  const columns = parsed.columns;

  const pickFile = async () => {
    try {
      const content = await pickTextFileWeb();
      if (content != null) {
        setRaw(content);
        setFileName("Fichier chargé ✓");
      }
    } catch (e: any) {
      Alert.alert("Erreur", `Impossible de lire le fichier : ${e?.message || e}`);
    }
  };

  const canContinue = contacts.length > 0;

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <TopBack title="" onBack={onBack} />
      <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 140 }}>
        <Text style={styles.h1}>Importez votre fichier</Text>
        <Text style={styles.help}>
          Format <Text style={styles.tag}>.csv</Text> (virgules), <Text style={styles.tag}>.txt</Text> (barres verticales), tabulations ou points-virgules.
          La 1<Text style={{ fontSize: 9 }}>ère</Text> ligne peut contenir les noms de colonnes.
        </Text>

        <TouchableOpacity
          onPress={pickFile}
          style={styles.dropZone}
          activeOpacity={0.8}
          testID="pick-file-btn"
        >
          <View style={styles.fileIcon}>
            <Feather name="file-text" size={34} color="#E8E8E8" />
          </View>
          <Text style={styles.dropTitle}>
            {fileName || "Choisir un fichier"}
          </Text>
          <Text style={styles.dropSub}>CSV ou TXT</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={styles.helpRow}
          onPress={() => setHelpOpen((v) => !v)}
          testID="help-toggle"
        >
          <Feather
            name={helpOpen ? "chevron-down" : "chevron-right"}
            size={16}
            color={C.muted}
          />
          <Text style={styles.helpLink}>Formats acceptés (aide)</Text>
        </TouchableOpacity>
        {helpOpen && (
          <View style={styles.helpBox}>
            <Text style={styles.helpBoxTitle}>Avec en-têtes (recommandé)</Text>
            <Text style={styles.code}>{"prenom,nom,telephone,email,iban\nElisa,Charbonnel,0671178544,elisa@x.fr,FR76123…\nNadia,Mecherfi,0649771315,nadia@x.fr,FR76456…"}</Text>
            <Text style={[styles.helpBoxTitle, { marginTop: 14 }]}>Sans en-tête (legacy 3 cols)</Text>
            <Text style={styles.code}>Elisa,Charbonnel,0671178544{"\n"}Nadia,Mecherfi,0649771315</Text>
            <Text style={[styles.help, { marginTop: 12 }]}>
              Toutes les colonnes deviennent utilisables comme placeholder dans le message :{" "}
              <Text style={styles.tag}>{"{nom_colonne}"}</Text>.
            </Text>
          </View>
        )}

        {/* Or paste manually */}
        <Text style={[styles.label, { marginTop: 24 }]}>Ou collez directement :</Text>
        <TextInput
          value={raw}
          onChangeText={(t) => { setRaw(t); setFileName(""); }}
          placeholder={"prenom,nom,telephone,email\nElisa,Charbonnel,0671178544,elisa@x.fr"}
          placeholderTextColor={C.mutedStrong}
          multiline
          textAlignVertical="top"
          style={[styles.input, { minHeight: 140, paddingTop: 14 }]}
          testID="contacts-raw-input"
        />

        {parsing && raw && (
          <View style={[styles.previewBox, { backgroundColor: "rgba(255,255,255,0.04)", borderColor: C.border }]}>
            <ActivityIndicator size="small" color={C.primary} />
            <Text style={[styles.previewBoxText, { color: C.muted }]}>Analyse du fichier…</Text>
          </View>
        )}

        {!parsing && contacts.length > 0 && (
          <>
            <View style={styles.previewBox}>
              <Feather name="check-circle" size={16} color={C.imessage} />
              <Text style={styles.previewBoxText}>
                {contacts.length} contact{contacts.length > 1 ? "s" : ""} · {columns.length} colonne{columns.length > 1 ? "s" : ""}
              </Text>
            </View>

            {/* Detected columns */}
            <View style={styles.colsBox}>
              <Text style={styles.colsTitle}>Colonnes détectées</Text>
              <View style={styles.colsRow}>
                {columns.map((col) => (
                  <View key={col} style={styles.colChip}>
                    <Text style={styles.colChipText}>{`{${col}}`}</Text>
                  </View>
                ))}
              </View>
              <Text style={styles.colsHelp}>
                Tu pourras utiliser ces noms entre accolades dans ton message.
              </Text>
            </View>
          </>
        )}
      </ScrollView>

      <BottomBar>
        <TouchableOpacity
          style={[styles.btnPrimary, !canContinue && { opacity: 0.35 }]}
          disabled={!canContinue}
          onPress={() => onNext(contacts, columns)}
          testID="continue-to-template-btn"
        >
          <Text style={styles.btnPrimaryText}>Continuer  →</Text>
        </TouchableOpacity>
      </BottomBar>
    </KeyboardAvoidingView>
  );
}

// ---------- TEMPLATE ----------
function TemplateScreen({
  template,
  contacts,
  columns,
  onBack,
  onNext,
}: {
  template: string;
  contacts: Contact[];
  columns: string[];
  onBack: () => void;
  onNext: (t: string) => void;
}) {
  const [tpl, setTpl] = useState(template || DEFAULT_TEMPLATE);
  const inputRef = useRef<TextInput>(null);
  const [selection, setSelection] = useState({ start: tpl.length, end: tpl.length });

  const insert = (token: string) => {
    const s = selection.start ?? tpl.length;
    const e = selection.end ?? tpl.length;
    const next = tpl.slice(0, s) + token + tpl.slice(e);
    setTpl(next);
    const pos = s + token.length;
    setTimeout(() => {
      setSelection({ start: pos, end: pos });
      inputRef.current?.focus();
    }, 15);
  };

  const first = contacts[0];
  const preview = first ? personalize(tpl, first) : tpl;
  const canSave = tpl.trim().length > 0;

  // Use detected columns; fallback to keys from first contact if empty
  const placeholders = useMemo(() => {
    if (columns && columns.length > 0) return columns;
    const set = new Set<string>();
    contacts.forEach((c) => Object.keys(c.fields || {}).forEach((k) => set.add(k)));
    return Array.from(set);
  }, [columns, contacts]);

  const previewName = first ? contactDisplayName(first).toUpperCase() : "";

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <TopBack title="" onBack={onBack} />
      <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 140 }}>
        <Text style={styles.h1}>Votre message</Text>
        <Text style={styles.help}>
          Tape une variable entre accolades — elle sera remplacée par la valeur de cette colonne pour chaque contact.
        </Text>

        {/* Dynamic placeholder pills */}
        {placeholders.length > 0 && (
          <View style={styles.pillsWrap}>
            {placeholders.map((key) => (
              <TouchableOpacity
                key={key}
                style={styles.pill}
                onPress={() => insert(`{${key}}`)}
                testID={`insert-${key}-btn`}
              >
                <Feather name="plus" size={12} color={C.primary} />
                <Text style={styles.pillText}>{`{${key}}`}</Text>
              </TouchableOpacity>
            ))}
          </View>
        )}

        <TextInput
          ref={inputRef}
          value={tpl}
          onChangeText={setTpl}
          onSelectionChange={(e) => setSelection(e.nativeEvent.selection)}
          selection={selection}
          multiline
          textAlignVertical="top"
          placeholder="Votre message…"
          placeholderTextColor={C.mutedStrong}
          style={[styles.input, { minHeight: 180, paddingTop: 16, fontSize: 17 }]}
          testID="template-input"
        />

        {first ? (
          <View style={{ marginTop: 24 }}>
            <Text style={styles.sectionLabel}>
              APERÇU POUR {previewName} :
            </Text>
            <View style={styles.imessageBubble}>
              <Text style={styles.imessageText} testID="template-preview">
                {preview}
              </Text>
            </View>
          </View>
        ) : (
          <Text style={[styles.help, { marginTop: 20 }]}>Aucun contact pour l&apos;aperçu.</Text>
        )}
      </ScrollView>

      <BottomBar>
        <TouchableOpacity
          style={[styles.btnPrimary, !canSave && { opacity: 0.35 }]}
          disabled={!canSave}
          onPress={() => onNext(tpl)}
          testID="save-campaign-btn"
        >
          <Text style={styles.btnPrimaryText}>
            Voir mes {contacts.length} contact{contacts.length > 1 ? "s" : ""}  →
          </Text>
        </TouchableOpacity>
      </BottomBar>
    </KeyboardAvoidingView>
  );
}

// ---------- SEND ----------
function SendScreen({
  state,
  onBack,
  onUpdate,
}: {
  state: State;
  onBack: () => void;
  onUpdate: (patch: Partial<State>) => Promise<void>;
}) {
  const [sentSet, setSentSet] = useState<Set<number>>(new Set(state.sent));
  const [rapidMode, setRapidMode] = useState(false);
  const [currentIdx, setCurrentIdx] = useState<number | null>(null);
  const [delayMs, setDelayMs] = useState(DEFAULT_DELAY_MS);
  const [errorCount, setErrorCount] = useState(0);
  const [lastError, setLastError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [sendMode, setSendMode] = useState<"sim" | "infobip" | "ovh">(state.sendMode || "sim");
  const [senderId, setSenderId] = useState(state.senderId || DEFAULT_SENDER_ID);
  const rapidRef = useRef({ active: false, queue: [] as number[] });

  // Persist mode + sender preferences whenever they change
  useEffect(() => {
    onUpdate({ sendMode, senderId });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sendMode, senderId]);

  const isAndroidNative = Platform.OS === "android" && !!NativeSms.sendSms;
  const isInfobipMode = sendMode === "infobip";
  const isOvhMode = sendMode === "ovh";
  const isApiMode = isInfobipMode || isOvhMode;

  const total = state.contacts.length;
  const sent = sentSet.size;
  const remaining = total - sent;
  const pct = total > 0 ? (sent / total) * 100 : 0;

  const persistTimerRef = useRef<any>(null);
  const persist = (set: Set<number>) => {
    // Debounce AsyncStorage writes — for huge campaigns (5000+ SMS), avoid 5000 writes
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      onUpdate({ sent: Array.from(set) });
    }, 500);
  };

  const flushPersist = async (set: Set<number>) => {
    if (persistTimerRef.current) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    await onUpdate({ sent: Array.from(set) });
  };

  const markSent = (i: number) => {
    setSentSet((prev) => {
      const next = new Set(prev);
      next.add(i);
      persist(next);
      return next;
    });
  };

  const openSmsFor = (idx: number): boolean => {
    const c = state.contacts[idx];
    if (!c) return false;
    const body = personalize(state.template, c);
    const url = buildSmsUrl(c.telephone, body);
    return triggerSmsUrl(url);
  };

  // Ask for Android SEND_SMS + READ_PHONE_STATE once
  const requestAndroidPermission = async (): Promise<boolean> => {
    if (Platform.OS !== "android") return true;
    try {
      const res = await PermissionsAndroid.requestMultiple([
        PermissionsAndroid.PERMISSIONS.SEND_SMS,
        PermissionsAndroid.PERMISSIONS.READ_PHONE_STATE,
      ]);
      return res["android.permission.SEND_SMS"] === PermissionsAndroid.RESULTS.GRANTED;
    } catch {
      return false;
    }
  };

  // Rapid mode on web/iOS: open next in queue when user returns to app
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const handler = () => {
      if (!rapidRef.current.active) return;
      if (document.visibilityState !== "visible") return;
      setTimeout(() => {
        if (!rapidRef.current.active) return;
        const q = rapidRef.current.queue;
        if (q.length === 0) {
          rapidRef.current.active = false;
          setRapidMode(false);
          setCurrentIdx(null);
          return;
        }
        const nextIdx = q.shift()!;
        setCurrentIdx(nextIdx);
        openSmsFor(nextIdx);
        markSent(nextIdx);
      }, 600);
    };
    document.addEventListener("visibilitychange", handler);
    return () => document.removeEventListener("visibilitychange", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.contacts, state.template, sentSet]);

  // Send SMS through API backend (Infobip or OVH)
  const sendViaApi = async (phone: string, text: string): Promise<{ ok: boolean; error?: string }> => {
    try {
      const res = await fetch(`${API_BASE}/sms/send`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          to: phone,
          text,
          sender: senderId || DEFAULT_SENDER_ID,
          provider: isOvhMode ? "ovh" : "infobip",
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.success) return { ok: true };
      return { ok: false, error: data?.error || `HTTP ${res.status}` };
    } catch (e: any) {
      return { ok: false, error: e?.message || "Erreur réseau" };
    }
  };

  // Unified send loop — works for SIM-native (Android) and API modes (Infobip/OVH)
  const runSendLoop = async (queue: number[]) => {
    setLastError(null);
    for (const idx of queue) {
      if (!rapidRef.current.active) break;
      const c = state.contacts[idx];
      if (!c) continue;
      const body = personalize(state.template, c);
      setCurrentIdx(idx);
      try {
        if (isApiMode) {
          const phone = cleanPhone(c.telephone);
          const r = await sendViaApi(phone, body);
          if (!r.ok) {
            setErrorCount((n) => n + 1);
            setLastError(r.error || "Erreur API inconnue");
            console.warn("API failed for", phone, r.error);
          } else {
            markSent(idx);
          }
        } else if (isAndroidNative) {
          await NativeSms.sendSms!(normalizePhoneIntl(c.telephone), body);
          markSent(idx);
        } else {
          setLastError("Mode SIM non disponible sur cette plateforme.");
          break;
        }
      } catch (e: any) {
        setErrorCount((n) => n + 1);
        const errMsg = e?.message || e?.code || String(e);
        setLastError(errMsg);
        console.warn("Send failed for", c.telephone, errMsg);
      }
      if (rapidRef.current.active) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    rapidRef.current.active = false;
    setRapidMode(false);
    setCurrentIdx(null);
    // ensure final state is saved to disk
    setSentSet((s) => { flushPersist(s); return s; });
  };

  const startRapid = async () => {
    const queue: number[] = [];
    for (let i = 0; i < state.contacts.length; i++) {
      if (!sentSet.has(i)) queue.push(i);
    }
    if (queue.length === 0) {
      Alert.alert("Terminé", "Tous les SMS ont déjà été envoyés.");
      return;
    }

    // ---------- API mode (Infobip or OVH) — works on every platform ----------
    if (isApiMode) {
      const cleanedSender = (senderId || "").trim();
      if (isInfobipMode && !cleanedSender) {
        Alert.alert("Sender ID manquant", "Configurez un sender ID (ex : INFO SG) dans les paramètres.");
        return;
      }
      const providerLabel = isInfobipMode ? "Infobip" : "OVH";
      const minutes = Math.ceil((queue.length * delayMs) / 60000);
      const senderLine = cleanedSender ? `Expéditeur affiché : ${cleanedSender}` : "Expéditeur : numéro court automatique OVH";
      const confirmMsg = `${queue.length} SMS via API ${providerLabel}\n\n${senderLine}\n⏱ Délai entre chaque : ${(delayMs / 1000).toFixed(1)}s\n⏳ Durée estimée : ~${minutes} min\n\n💰 Chaque SMS sera facturé sur ton compte ${providerLabel}.`;
      const go = () => {
        setErrorCount(0);
        rapidRef.current.active = true;
        setRapidMode(true);
        runSendLoop(queue);
      };
      if (Platform.OS === "web") {
        if (window.confirm(confirmMsg)) go();
      } else {
        Alert.alert(`Envoi automatique (${providerLabel})`, confirmMsg, [
          { text: "Annuler", style: "cancel" },
          { text: "Démarrer", onPress: go },
        ]);
      }
      return;
    }

    // ---------- Android-native (SIM) mode ----------
    if (isAndroidNative) {
      const ok = await requestAndroidPermission();
      if (!ok) {
        Alert.alert(
          "Permission refusée",
          "Milord a besoin de la permission SEND_SMS pour envoyer automatiquement les SMS. Activez-la dans les paramètres de l'application."
        );
        return;
      }
      const minutes = Math.ceil((queue.length * delayMs) / 60000);
      Alert.alert(
        "Envoi automatique",
        `${queue.length} SMS vont être envoyés automatiquement depuis votre carte SIM.\n\n⏱ Délai entre chaque : ${(delayMs / 1000).toFixed(1)}s\n⏳ Durée estimée : ~${minutes} min\n\n⚠️ Chaque SMS sera facturé selon votre forfait opérateur.`,
        [
          { text: "Annuler", style: "cancel" },
          {
            text: "Démarrer",
            onPress: () => {
              setErrorCount(0);
              rapidRef.current.active = true;
              setRapidMode(true);
              runSendLoop(queue);
            },
          },
        ]
      );
      return;
    }

    // Web / iOS fallback (semi-automatic — opens Messages)
    const confirmMsg =
      `Mode rapide : ${queue.length} SMS à envoyer.\n\n` +
      `⚠️ Cette plateforme ne permet pas l'envoi 100% automatique. ` +
      `Pour chaque SMS :\n1. Tapez sur "Envoyer" dans Messages\n2. Revenez dans Milord\n` +
      `Le SMS suivant s'ouvrira automatiquement.\n\n` +
      `➡️ Pour un envoi 100% automatique, installez l'APK Android de Milord OU activez le mode API Infobip dans les paramètres.`;
    const go = () => {
      rapidRef.current.active = true;
      rapidRef.current.queue = queue.slice(1);
      setRapidMode(true);
      const first = queue[0];
      setCurrentIdx(first);
      openSmsFor(first);
      markSent(first);
    };
    if (Platform.OS === "web") {
      if (window.confirm(confirmMsg)) go();
    } else {
      Alert.alert("Mode rapide", confirmMsg, [
        { text: "Annuler", style: "cancel" },
        { text: "Démarrer", onPress: go },
      ]);
    }
  };

  const stopRapid = () => {
    rapidRef.current.active = false;
    rapidRef.current.queue = [];
    setRapidMode(false);
    setCurrentIdx(null);
  };

  const resetProgress = async () => {
    setSentSet(new Set());
    await flushPersist(new Set());
  };

  return (
    <View style={{ flex: 1 }}>
      {/* Top back */}
      <View style={styles.topBar}>
        <TouchableOpacity onPress={onBack} style={styles.backBtn} testID="back-btn">
          <Feather name="chevron-left" size={22} color={C.primary} />
          <Text style={styles.backText}>Modifier le message</Text>
        </TouchableOpacity>
      </View>

      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 40 }}>
        {/* Progress card */}
        <View style={styles.progressCard}>
          <View style={{ flexDirection: "row", alignItems: "baseline" }}>
            <Text style={styles.progressNum}>{sent}</Text>
            <Text style={styles.progressDenom}>  / {total}</Text>
            <Text style={styles.progressLbl}>  envoyés</Text>
          </View>
          <View style={styles.progressTrack}>
            <View style={[styles.progressFill, { width: `${pct}%` }]} />
          </View>
          <Text style={styles.progressRemain}>
            {remaining > 0 ? `${remaining} restants à envoyer` : "Campagne terminée ✓"}
          </Text>
          {sent > 0 && (
            <TouchableOpacity
              onPress={() => {
                if (Platform.OS === "web") {
                  if (window.confirm("Réinitialiser la progression ?")) resetProgress();
                } else {
                  Alert.alert("Réinitialiser", "Réinitialiser la progression ?", [
                    { text: "Annuler", style: "cancel" },
                    { text: "Réinitialiser", onPress: resetProgress },
                  ]);
                }
              }}
              style={{ alignSelf: "flex-start", marginTop: 10 }}
              testID="reset-progress-btn"
            >
              <Text style={styles.resetLink}>↺ Réinitialiser la progression</Text>
            </TouchableOpacity>
          )}
        </View>

        {/* Mode selector + Sender settings */}
        <View style={styles.delayBox}>
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
            <Text style={styles.delayLabel}>Mode d&apos;envoi</Text>
            <TouchableOpacity onPress={() => setShowSettings((v) => !v)} testID="toggle-settings-btn">
              <Feather name={showSettings ? "chevron-up" : "chevron-down"} size={18} color={C.muted} />
            </TouchableOpacity>
          </View>
          <View style={{ flexDirection: "row", gap: 8, marginTop: 10 }}>
            <TouchableOpacity
              style={[styles.modeChip, sendMode === "sim" && styles.modeChipActive]}
              onPress={() => setSendMode("sim")}
              testID="mode-sim-btn"
            >
              <Feather name="smartphone" size={14} color={sendMode === "sim" ? C.primary : C.muted} />
              <Text style={[styles.modeChipText, sendMode === "sim" && styles.modeChipTextActive]}>
                SIM
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.modeChip, sendMode === "infobip" && styles.modeChipActive]}
              onPress={() => setSendMode("infobip")}
              testID="mode-infobip-btn"
            >
              <Feather name="globe" size={14} color={sendMode === "infobip" ? C.primary : C.muted} />
              <Text style={[styles.modeChipText, sendMode === "infobip" && styles.modeChipTextActive]}>
                Infobip
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.modeChip, sendMode === "ovh" && styles.modeChipActive]}
              onPress={() => setSendMode("ovh")}
              testID="mode-ovh-btn"
            >
              <Feather name="cloud" size={14} color={sendMode === "ovh" ? C.primary : C.muted} />
              <Text style={[styles.modeChipText, sendMode === "ovh" && styles.modeChipTextActive]}>
                OVH
              </Text>
            </TouchableOpacity>
          </View>

          {showSettings && (
            <View style={{ marginTop: 14 }}>
              {isApiMode && (
                <>
                  <Text style={[styles.delayLabel, { marginTop: 4 }]}>
                    Sender ID {isOvhMode ? "(optionnel)" : "(3-11 caractères)"}
                  </Text>
                  <TextInput
                    value={senderId}
                    onChangeText={(t) => setSenderId(t.replace(/[^A-Za-z0-9 _-]/g, "").slice(0, 11))}
                    placeholder={isOvhMode ? "vide = numéro court auto" : "INFO SG"}
                    placeholderTextColor={C.mutedStrong}
                    style={[styles.input, { marginTop: 6, minHeight: 44 }]}
                    autoCapitalize="characters"
                    testID="sender-id-input"
                  />
                  <Text style={styles.delayHelp}>
                    {isOvhMode
                      ? "Doit être créé sur ovh.com/manager/sms/ → Senders. Si vide, OVH utilise un numéro court automatique."
                      : "Nom affiché aux destinataires (ex : INFO SG, MILORD)."}
                  </Text>
                </>
              )}

              <Text style={[styles.delayLabel, { marginTop: 14 }]}>Délai entre chaque SMS</Text>
              <View style={{ flexDirection: "row", gap: 8, marginTop: 8, flexWrap: "wrap" }}>
                {[1000, 3000, 5000, 10000, 15000, 30000].map((ms) => (
                  <TouchableOpacity
                    key={ms}
                    style={[styles.delayChip, delayMs === ms && styles.delayChipActive]}
                    onPress={() => setDelayMs(ms)}
                    testID={`delay-${ms}-btn`}
                  >
                    <Text style={[styles.delayChipText, delayMs === ms && styles.delayChipTextActive]}>
                      {(ms / 1000).toFixed(0)}s
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
              <Text style={styles.delayHelp}>
                {isOvhMode
                  ? "Délai recommandé : 1s minimum pour respecter les rate-limits OVH."
                  : isInfobipMode
                    ? "Délai recommandé : 1s minimum pour rester sous le rate-limit Infobip."
                    : "Recommandé : 1,5s pour éviter le blocage opérateur (anti-spam)."}
              </Text>
            </View>
          )}
        </View>

        {/* Rapid mode button */}
        {remaining > 0 && (
          rapidMode ? (
            <TouchableOpacity
              style={[styles.btnPrimary, { marginTop: 14, backgroundColor: "#333" }]}
              onPress={stopRapid}
              testID="stop-rapid-btn"
            >
              <Feather name="pause" size={18} color="#FFFFFF" />
              <Text style={styles.btnPrimaryText}>  Arrêter l&apos;envoi</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              style={[styles.btnPrimary, { marginTop: 14 }]}
              onPress={startRapid}
              testID="rapid-send-btn"
              activeOpacity={0.85}
            >
              <Text style={styles.btnPrimaryText}>
                {isApiMode
                  ? `⚡  Envoyer ${remaining} SMS via ${isOvhMode ? "OVH" : (senderId || "API")}`
                  : isAndroidNative
                    ? `⚡  Envoyer les ${remaining} SMS automatiquement`
                    : `⚡  Envoyer les ${remaining} SMS (mode rapide)`}
              </Text>
            </TouchableOpacity>
          )
        )}

        {/* Rapid mode hint */}
        {rapidMode && (
          <View style={styles.rapidHint}>
            <Feather name="zap" size={14} color={C.primary} />
            <Text style={styles.rapidHintText}>
              {(isApiMode || isAndroidNative)
                ? (currentIdx !== null && state.contacts[currentIdx]
                    ? `Envoi en cours : ${contactDisplayName(state.contacts[currentIdx])}${errorCount > 0 ? `  ·  ${errorCount} échec${errorCount > 1 ? "s" : ""}` : ""}`
                    : "Envoi automatique en cours…")
                : "Mode rapide actif. Envoyez le SMS dans Messages puis revenez dans Milord — le suivant s'ouvrira tout seul."}
            </Text>
          </View>
        )}

        {/* Last error display — visible debugging */}
        {lastError && (
          <View style={styles.errorBox}>
            <Feather name="alert-triangle" size={14} color="#FF6B6B" />
            <View style={{ flex: 1 }}>
              <Text style={styles.errorTitle}>Dernière erreur</Text>
              <Text style={styles.errorText} selectable>{lastError}</Text>
              {/Generic failure|GENERIC_FAILURE|RADIO|NETWORK|LIMIT/i.test(lastError) && (
                <Text style={[styles.errorText, { marginTop: 6, fontStyle: "italic", color: C.muted }]}>
                  Cette erreur vient de ta carte SIM ou de l&apos;opérateur (anti-spam carrier).
                  Essaie un délai plus long (10-30s), ou utilise le mode OVH/Infobip pour les envois en masse.
                </Text>
              )}
              {/PERMISSION/i.test(lastError) && (
                <Text style={[styles.errorText, { marginTop: 6, fontStyle: "italic", color: C.muted }]}>
                  Va dans Paramètres Android → Applications → Milord Sender → Autorisations → active SMS et Téléphone.
                </Text>
              )}
            </View>
            <TouchableOpacity onPress={() => setLastError(null)} testID="dismiss-error-btn">
              <Feather name="x" size={16} color={C.muted} />
            </TouchableOpacity>
          </View>
        )}

        {/* Mode info badge */}
        {!rapidMode && remaining > 0 && (
          <View style={[styles.autoBadge, isApiMode && { backgroundColor: C.primaryDim, borderColor: C.primary }]}>
            <Feather name="zap" size={14} color={isApiMode ? C.primary : C.imessage} />
            <Text style={[styles.autoBadgeText, isApiMode && { color: C.primary }]}>
              {isInfobipMode
                ? `Envoi via API Infobip · expéditeur : ${senderId || "—"}`
                : isOvhMode
                  ? `Envoi via API OVH · expéditeur : ${senderId || "numéro court auto"}`
                  : isAndroidNative
                    ? "Envoi 100% automatique via ta carte SIM"
                    : "Envoi semi-automatique (1 tap par SMS)"}
            </Text>
          </View>
        )}

        {/* List — capped at MAX_VISIBLE for performance on huge lists */}
        <Text style={[styles.sectionLabel, { marginTop: 24 }]}>
          À ENVOYER ({remaining})
        </Text>
        {(() => {
          const MAX_VISIBLE = 100;
          const pending = state.contacts
            .map((c, i) => ({ c, i }))
            .filter(({ i }) => !sentSet.has(i));
          const visible = pending.slice(0, MAX_VISIBLE);
          const hidden = pending.length - visible.length;
          return (
            <>
              {visible.map(({ c, i }) => {
                const msg = personalize(state.template, c);
                return (
                  <View key={i} style={styles.contactCard} testID={`contact-row-${i}`}>
                    <Text style={styles.contactName} numberOfLines={1}>
                      {contactDisplayName(c)}
                    </Text>
                    <Text style={styles.contactPhone}>{c.telephone}</Text>
                    <Text style={styles.contactMsg} numberOfLines={3}>
                      {msg}
                    </Text>
                    <TouchableOpacity
                      style={styles.btnSend}
                      onPress={() => {
                        openSmsFor(i);
                        markSent(i);
                      }}
                      testID={`send-btn-${i}`}
                      activeOpacity={0.85}
                    >
                      <Feather name="send" size={16} color="#FFFFFF" />
                      <Text style={styles.btnSendText}>  Envoyer</Text>
                    </TouchableOpacity>
                  </View>
                );
              })}
              {hidden > 0 && (
                <View style={[styles.contactCard, { alignItems: "center", paddingVertical: 18 }]}>
                  <Text style={[styles.contactPhone, { textAlign: "center" }]}>
                    + {hidden} autre{hidden > 1 ? "s" : ""} contact{hidden > 1 ? "s" : ""} en attente
                  </Text>
                  <Text style={[styles.delayHelp, { textAlign: "center", marginTop: 4 }]}>
                    Utilisez le bouton « Envoyer » en haut pour tout traiter automatiquement.
                  </Text>
                </View>
              )}
            </>
          );
        })()}

        {/* Sent — also capped */}
        {sent > 0 && (() => {
          const MAX_VISIBLE_SENT = 50;
          const sentList = state.contacts
            .map((c, i) => ({ c, i }))
            .filter(({ i }) => sentSet.has(i));
          const visibleSent = sentList.slice(0, MAX_VISIBLE_SENT);
          const hiddenSent = sentList.length - visibleSent.length;
          return (
            <>
              <Text style={[styles.sectionLabel, { marginTop: 24 }]}>
                ENVOYÉS ({sent})
              </Text>
              {visibleSent.map(({ c, i }) => (
                <View key={i} style={[styles.contactCard, styles.contactCardSent]}>
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    <Feather name="check-circle" size={14} color={C.imessage} />
                    <Text style={[styles.contactName, { marginLeft: 8, flex: 1 }]} numberOfLines={1}>
                      {contactDisplayName(c)}
                    </Text>
                    <TouchableOpacity
                      onPress={() => {
                        const next = new Set(sentSet);
                        next.delete(i);
                        setSentSet(next);
                        persist(next);
                      }}
                      testID={`unmark-btn-${i}`}
                      style={{ padding: 6 }}
                    >
                      <Feather name="rotate-ccw" size={14} color={C.muted} />
                    </TouchableOpacity>
                  </View>
                  <Text style={[styles.contactPhone, { marginTop: 2 }]}>{c.telephone}</Text>
                </View>
              ))}
              {hiddenSent > 0 && (
                <Text style={[styles.delayHelp, { textAlign: "center", marginTop: 8 }]}>
                  + {hiddenSent} autre{hiddenSent > 1 ? "s" : ""} envoyé{hiddenSent > 1 ? "s" : ""}
                </Text>
              )}
            </>
          );
        })()}
      </ScrollView>
    </View>
  );
}

// ---------- Reusable ----------
function TopBack({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <View style={styles.topBar}>
      <TouchableOpacity onPress={onBack} style={styles.backBtn} testID="back-btn">
        <Feather name="chevron-left" size={22} color={C.primary} />
        <Text style={styles.backText}>Retour{title ? ` · ${title}` : ""}</Text>
      </TouchableOpacity>
    </View>
  );
}

function BottomBar({ children }: { children: React.ReactNode }) {
  return <View style={styles.bottomBar}>{children}</View>;
}

// ---------- Styles ----------
const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: C.bg },
  appWrap: { flex: 1, backgroundColor: C.bg, alignItems: "center" },
  mobileFrame: { flex: 1, width: "100%", maxWidth: 520, backgroundColor: C.bg },
  center: { alignItems: "center", justifyContent: "center" },

  // hero
  heroLogo: {
    width: 104,
    height: 104,
    borderRadius: 26,
    backgroundColor: C.primary,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: C.primary,
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.5,
    shadowRadius: 24,
    elevation: 12,
  },
  heroTitle: {
    fontFamily: FONT,
    fontSize: 30,
    fontWeight: "800",
    color: C.text,
    letterSpacing: 1.5,
    marginTop: 22,
    textAlign: "center",
  },
  heroSub: {
    fontFamily: FONT,
    fontSize: 14,
    color: C.muted,
    marginTop: 8,
    textAlign: "center",
    lineHeight: 20,
    maxWidth: 320,
  },

  // steps
  stepCard: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: C.surface,
    borderRadius: 18,
    padding: 16,
    gap: 14,
    borderWidth: 1,
    borderColor: C.border,
  },
  stepBadge: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: C.primary,
    alignItems: "center",
    justifyContent: "center",
  },
  stepBadgeText: {
    color: "#FFFFFF",
    fontWeight: "800",
    fontSize: 15,
    fontFamily: FONT,
  },
  stepTitle: {
    color: C.text,
    fontSize: 15,
    fontWeight: "700",
    fontFamily: FONT,
    marginBottom: 2,
  },
  stepSub: {
    color: C.muted,
    fontSize: 13,
    fontFamily: FONT,
  },

  // typography
  h1: {
    fontFamily: FONT,
    fontSize: 28,
    fontWeight: "800",
    color: C.text,
    marginBottom: 8,
  },
  help: {
    color: C.muted,
    fontSize: 14,
    lineHeight: 20,
    fontFamily: FONT,
  },
  label: {
    color: C.muted,
    fontSize: 12,
    fontWeight: "600",
    fontFamily: FONT,
    letterSpacing: 0.8,
    textTransform: "uppercase",
    marginBottom: 8,
  },
  sectionLabel: {
    color: C.muted,
    fontSize: 11,
    fontWeight: "700",
    fontFamily: FONT,
    letterSpacing: 1.2,
    textTransform: "uppercase",
    marginBottom: 10,
  },
  tag: {
    color: C.primary,
    backgroundColor: C.primaryDim,
    fontFamily: Platform.select({ web: "ui-monospace, monospace", default: "Courier" }),
    fontSize: 13,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
  },
  kbd: {
    color: C.primary,
    backgroundColor: C.primaryDim,
    fontFamily: Platform.select({ web: "ui-monospace, monospace", default: "Courier" }),
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
  },

  // drop zone
  dropZone: {
    borderWidth: 2,
    borderColor: C.primary,
    borderStyle: "dashed",
    borderRadius: 18,
    paddingVertical: 44,
    paddingHorizontal: 20,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: C.primarySoft,
    marginTop: 16,
  },
  fileIcon: {
    width: 60,
    height: 74,
    backgroundColor: "#EDEDED",
    borderRadius: 6,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 14,
  },
  dropTitle: {
    color: C.text,
    fontSize: 18,
    fontWeight: "700",
    fontFamily: FONT,
    marginBottom: 4,
  },
  dropSub: {
    color: C.muted,
    fontSize: 13,
    fontFamily: FONT,
  },

  // help
  helpRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: C.surface,
    padding: 14,
    borderRadius: 12,
    marginTop: 12,
    borderWidth: 1,
    borderColor: C.border,
  },
  helpLink: {
    color: C.text,
    fontSize: 14,
    fontWeight: "600",
    fontFamily: FONT,
  },
  helpBox: {
    backgroundColor: C.surface,
    borderRadius: 12,
    padding: 16,
    marginTop: 8,
    borderWidth: 1,
    borderColor: C.border,
  },
  helpBoxTitle: {
    color: C.text,
    fontSize: 12,
    fontWeight: "700",
    fontFamily: FONT,
    letterSpacing: 0.8,
    textTransform: "uppercase",
    marginBottom: 6,
  },
  code: {
    color: "#E0E0E0",
    backgroundColor: "#000",
    fontFamily: Platform.select({ web: "ui-monospace, monospace", default: "Courier" }),
    fontSize: 12,
    padding: 10,
    borderRadius: 8,
    lineHeight: 18,
  },

  // input
  input: {
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 14,
    paddingHorizontal: 16,
    paddingVertical: 14,
    color: C.text,
    fontSize: 16,
    fontFamily: FONT,
    minHeight: 52,
  },

  // pills
  pillsWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginTop: 16,
    marginBottom: 10,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    backgroundColor: C.primaryDim,
    borderColor: C.primary,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  pillText: {
    color: C.primary,
    fontWeight: "700",
    fontSize: 13,
    fontFamily: Platform.select({ web: "ui-monospace, monospace", default: "Courier" }),
  },

  // detected columns
  colsBox: {
    backgroundColor: C.surface,
    borderRadius: 14,
    padding: 14,
    marginTop: 14,
    borderWidth: 1,
    borderColor: C.border,
  },
  colsTitle: {
    color: C.text,
    fontSize: 13,
    fontWeight: "700",
    fontFamily: FONT,
    marginBottom: 10,
  },
  colsRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  colChip: {
    backgroundColor: C.bg,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  colChipText: {
    color: C.primary,
    fontSize: 12,
    fontWeight: "600",
    fontFamily: Platform.select({ web: "ui-monospace, monospace", default: "Courier" }),
  },
  colsHelp: {
    color: C.muted,
    fontSize: 11,
    fontFamily: FONT,
    marginTop: 10,
  },

  // preview
  previewBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: C.imessageDim,
    padding: 12,
    borderRadius: 10,
    marginTop: 14,
  },
  previewBoxText: {
    color: C.imessage,
    fontWeight: "700",
    fontSize: 14,
    fontFamily: FONT,
  },

  // imessage bubble
  imessageBubble: {
    alignSelf: "flex-start",
    maxWidth: "90%",
    backgroundColor: C.imessage,
    borderRadius: 22,
    paddingHorizontal: 18,
    paddingVertical: 12,
    marginTop: 8,
  },
  imessageText: {
    color: "#FFFFFF",
    fontSize: 17,
    fontWeight: "600",
    fontFamily: FONT,
    lineHeight: 22,
  },

  // buttons
  btnPrimary: {
    backgroundColor: C.primary,
    borderRadius: 16,
    minHeight: 58,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 24,
    shadowColor: C.primary,
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.5,
    shadowRadius: 16,
    elevation: 8,
  },
  btnPrimaryText: {
    color: "#FFFFFF",
    fontSize: 17,
    fontWeight: "800",
    fontFamily: FONT,
    letterSpacing: 0.2,
    textAlign: "center",
  },
  btnGhost: {
    backgroundColor: C.surface,
    borderRadius: 14,
    minHeight: 48,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: C.border,
  },
  btnGhostText: {
    color: C.text,
    fontSize: 14,
    fontWeight: "600",
    fontFamily: FONT,
  },
  btnSend: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: C.imessage,
    borderRadius: 12,
    paddingVertical: 14,
    marginTop: 10,
  },
  btnSendText: {
    color: "#FFFFFF",
    fontWeight: "700",
    fontSize: 15,
    fontFamily: FONT,
  },

  // top bar
  topBar: {
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 4,
  },
  backBtn: {
    flexDirection: "row",
    alignItems: "center",
    alignSelf: "flex-start",
    paddingVertical: 8,
    paddingRight: 12,
  },
  backText: {
    color: C.primary,
    fontSize: 17,
    fontWeight: "700",
    fontFamily: FONT,
  },

  // bottom bar
  bottomBar: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    padding: 16,
    paddingBottom: Platform.OS === "ios" ? 28 : 16,
    backgroundColor: "rgba(10,10,10,0.95)",
    borderTopWidth: 1,
    borderTopColor: C.border,
  },

  // progress
  progressCard: {
    backgroundColor: C.surface,
    borderRadius: 18,
    padding: 20,
    borderWidth: 1,
    borderColor: C.border,
  },
  progressNum: {
    color: C.text,
    fontSize: 38,
    fontWeight: "800",
    fontFamily: FONT,
  },
  progressDenom: {
    color: C.muted,
    fontSize: 20,
    fontWeight: "600",
    fontFamily: FONT,
  },
  progressLbl: {
    color: C.muted,
    fontSize: 14,
    fontFamily: FONT,
  },
  progressTrack: {
    height: 6,
    backgroundColor: "rgba(255,255,255,0.08)",
    borderRadius: 999,
    overflow: "hidden",
    marginTop: 14,
  },
  progressFill: {
    height: "100%",
    backgroundColor: C.primary,
    borderRadius: 999,
  },
  progressRemain: {
    color: C.muted,
    fontSize: 13,
    fontFamily: FONT,
    marginTop: 10,
  },
  resetLink: {
    color: C.muted,
    fontSize: 13,
    fontFamily: FONT,
    textDecorationLine: "underline",
  },

  // rapid hint
  rapidHint: {
    flexDirection: "row",
    gap: 10,
    backgroundColor: C.primarySoft,
    borderWidth: 1,
    borderColor: C.primaryDim,
    borderRadius: 12,
    padding: 12,
    marginTop: 10,
    alignItems: "flex-start",
  },
  rapidHintText: {
    flex: 1,
    color: C.text,
    fontSize: 12,
    lineHeight: 17,
    fontFamily: FONT,
  },

  // mode chips
  modeChip: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 12,
    paddingHorizontal: 8,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: C.border,
    backgroundColor: C.bg,
  },
  modeChipActive: {
    backgroundColor: C.primaryDim,
    borderColor: C.primary,
  },
  modeChipText: {
    color: C.muted,
    fontSize: 13,
    fontWeight: "700",
    fontFamily: FONT,
  },
  modeChipTextActive: {
    color: C.primary,
  },

  // delay selector
  delayBox: {
    backgroundColor: C.surface,
    borderRadius: 14,
    padding: 14,
    marginTop: 14,
    borderWidth: 1,
    borderColor: C.border,
  },
  delayLabel: {
    color: C.text,
    fontSize: 13,
    fontWeight: "700",
    fontFamily: FONT,
  },
  delayChip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: C.border,
    backgroundColor: C.bg,
  },
  delayChipActive: {
    backgroundColor: C.primaryDim,
    borderColor: C.primary,
  },
  delayChipText: {
    color: C.muted,
    fontSize: 13,
    fontWeight: "700",
    fontFamily: FONT,
  },
  delayChipTextActive: {
    color: C.primary,
  },
  delayHelp: {
    color: C.muted,
    fontSize: 11,
    fontFamily: FONT,
    marginTop: 10,
    lineHeight: 15,
  },

  // auto badge
  autoBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    backgroundColor: C.imessageDim,
    borderWidth: 1,
    borderColor: "rgba(52,199,89,0.3)",
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginTop: 10,
  },
  autoBadgeText: {
    color: C.imessage,
    fontSize: 12,
    fontWeight: "700",
    fontFamily: FONT,
  },

  // error box
  errorBox: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
    backgroundColor: "rgba(255,107,107,0.1)",
    borderWidth: 1,
    borderColor: "rgba(255,107,107,0.4)",
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginTop: 10,
  },
  errorTitle: {
    color: "#FF6B6B",
    fontSize: 11,
    fontWeight: "800",
    fontFamily: FONT,
    letterSpacing: 0.5,
    textTransform: "uppercase",
    marginBottom: 2,
  },
  errorText: {
    color: C.text,
    fontSize: 12,
    fontFamily: FONT,
    lineHeight: 16,
  },

  // contact card
  contactCard: {
    backgroundColor: C.surface,
    borderRadius: 16,
    padding: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: C.border,
  },
  contactCardSent: {
    backgroundColor: "rgba(52,199,89,0.06)",
    borderColor: "rgba(52,199,89,0.2)",
  },
  contactName: {
    color: C.text,
    fontSize: 16,
    fontWeight: "800",
    fontFamily: FONT,
  },
  contactPhone: {
    color: C.muted,
    fontSize: 14,
    fontFamily: FONT,
    marginTop: 2,
  },
  contactMsg: {
    color: "#D8D8D8",
    backgroundColor: "#0E0E0E",
    borderRadius: 10,
    padding: 12,
    fontSize: 14,
    fontFamily: FONT,
    marginTop: 10,
    lineHeight: 20,
  },

  // tips
  tipBox: {
    marginTop: 20,
    flexDirection: "row",
    gap: 10,
    alignItems: "flex-start",
    paddingHorizontal: 8,
  },
  tipText: {
    flex: 1,
    color: C.muted,
    fontSize: 12,
    lineHeight: 18,
    fontFamily: FONT,
  },
});
