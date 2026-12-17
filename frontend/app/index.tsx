import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  TextInput,
  ScrollView,
  SafeAreaView,
  KeyboardAvoidingView,
  Platform,
  Linking,
  Alert,
  ActivityIndicator,
  PermissionsAndroid,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { Feather } from "@expo/vector-icons";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { parseCsvContacts } from "../lib/csv-import";
import { loadStoredContacts, saveStoredContacts } from "../lib/contact-storage";

// Native SMS sender — Android only, loaded conditionally to avoid web crashes
let NativeSms: { sendSms?: (phone: string, text: string, sim?: number) => Promise<void> } = {};
if (Platform.OS === "android") {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    NativeSms = require("expo-android-sms-sender");
  } catch {}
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

const FONT = Platform.select({ web: "system-ui", default: "System" });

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
};

const STORAGE_KEY = "milord.state.v2";
const TEMPLATE_STORAGE_KEY = "milord.state.v2.template";
const PROGRESS_STORAGE_KEY = "milord.state.v2.progress";
const DEFAULT_TEMPLATE = "Bonjour {prenom} {nom},";
const DEFAULT_DELAY_MS = 1500; // 1.5s between SMS

function slug(s: string): string {
  return (s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

// ---------- Helpers ----------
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

type PickedTextFile = { content: string; name: string };

async function pickTextFileWeb(): Promise<PickedTextFile | null> {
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
    const name = String(asset?.name || "Fichier importé");
    const extension = name.includes(".") ? name.slice(name.lastIndexOf(".")).toLowerCase() : "";
    if (extension && ![".csv", ".txt", ".tsv"].includes(extension)) {
      Alert.alert("Format non pris en charge", "Choisis un fichier .csv, .txt ou .tsv. Les classeurs Excel (.xlsx) doivent d’abord être exportés au format CSV.");
      return null;
    }

    // Prefer Expo FileSystem: DocumentPicker copies the selected file to app cache.
    const errors: string[] = [];
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const FSL = require("expo-file-system/legacy");
      const txt = await FSL.readAsStringAsync(uri, { encoding: "utf8" });
      if (typeof txt === "string" && txt.length > 0) return { content: txt, name };
      errors.push("FileSystem legacy : fichier vide");
    } catch (e: any) {
      errors.push(`FileSystem legacy : ${e?.message || e}`);
    }

    // Try the SDK 54 File API for providers whose cache URI needs the newer module.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const FSN = require("expo-file-system");
      if (FSN.File) {
        const txt = await new FSN.File(uri).text();
        if (typeof txt === "string" && txt.length > 0) return { content: txt, name };
      }
      errors.push("File API : fichier vide");
    } catch (e: any) {
      errors.push(`File API : ${e?.message || e}`);
    }

    // Last fallback for content:// providers that expose a fetch handler.
    try {
      const response = await fetch(uri);
      const txt = await response.text();
      if (response.ok && typeof txt === "string" && txt.length > 0) return { content: txt, name };
      errors.push(`fetch : ${response.status || "réponse vide"}`);
    } catch (e: any) {
      errors.push(`fetch : ${e?.message || e}`);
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
    input.accept = ".csv,.txt,.tsv,text/csv,text/plain,text/tab-separated-values";
    input.style.display = "none";
    input.onchange = () => {
      const file = input.files && input.files[0];
      if (!file) return resolve(null);
      if (!/\.(csv|txt|tsv)$/i.test(file.name)) {
        Alert.alert("Format non pris en charge", "Choisis un fichier .csv, .txt ou .tsv. Les classeurs Excel (.xlsx) doivent d’abord être exportés au format CSV.");
        return resolve(null);
      }
      const reader = new FileReader();
      reader.onload = () => resolve({ content: String(reader.result || ""), name: file.name });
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
  const stateRef = useRef(state);
  const storageWriteQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let active = true;
    Promise.all([
      AsyncStorage.getItem(STORAGE_KEY),
      AsyncStorage.getItem(TEMPLATE_STORAGE_KEY),
      AsyncStorage.getItem(PROGRESS_STORAGE_KEY),
    ]).then(async ([raw, templateRaw, progressRaw]) => {
      if (!active) return;
      try {
        const parsed = raw ? JSON.parse(raw) : {};
        const legacyContacts = Array.isArray(parsed.contacts) ? parsed.contacts : [];
        let fileContacts: Contact[] | null = null;
        try {
          fileContacts = await loadStoredContacts();
        } catch (error: any) {
          if (legacyContacts.length === 0) throw error;
          Alert.alert("Restauration partielle", `La sauvegarde moderne est illisible; récupération de l’ancienne campagne. ${error?.message || error}`);
        }
        const sourceContacts = fileContacts ?? legacyContacts;
        const needsMigration = sourceContacts.some((c: any) => !c || !c.fields);
        const contacts = needsMigration
          ? sourceContacts.map((c: any) => {
              if (c?.fields) return c;
              const fields: Record<string, string> = {};
              if (c?.prenom != null) fields.prenom = String(c.prenom);
              if (c?.nom != null) fields.nom = String(c.nom);
              if (c?.telephone != null) fields.telephone = String(c.telephone);
              return { telephone: String(c?.telephone || ""), fields };
            })
          : sourceContacts;
        let savedTemplate: string | undefined;
        let savedProgress: number[] | undefined;
        try { savedTemplate = templateRaw ? JSON.parse(templateRaw) : undefined; } catch {}
        try {
          const value = progressRaw ? JSON.parse(progressRaw) : undefined;
          if (Array.isArray(value)) savedProgress = value.filter(Number.isInteger);
        } catch {}
        const restored: State = {
          contacts,
          template: savedTemplate || parsed.template || DEFAULT_TEMPLATE,
          sent: savedProgress || (Array.isArray(parsed.sent) ? parsed.sent : []),
          columns: Array.isArray(parsed.columns) ? parsed.columns : [],
        };
        stateRef.current = restored;
        setState(restored);
        // Migrate older campaigns out of AsyncStorage's small Android database quota.
        if (fileContacts === null && sourceContacts.length > 0) {
          await saveStoredContacts(contacts);
        }
        if (raw && (Array.isArray(parsed.contacts) || parsed.template || parsed.sent)) {
          await Promise.all([
            AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ columns: restored.columns })),
            AsyncStorage.setItem(TEMPLATE_STORAGE_KEY, JSON.stringify(restored.template)),
            AsyncStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(restored.sent)),
          ]);
        }
      } catch (e: any) {
        Alert.alert("Restauration impossible", `Les données locales n'ont pas pu être lues : ${e?.message || e}`);
      } finally {
        if (active) setLoaded(true);
      }
    }).catch((e: any) => {
      if (!active) return;
      Alert.alert("Stockage indisponible", `Le stockage local n'a pas répondu : ${e?.message || e}`);
      setLoaded(true);
    });
    return () => { active = false; };
  }, []);

  const update = async (patch: Partial<State>) => {
    const next = { ...stateRef.current, ...patch };
    stateRef.current = next;
    setState(next);
    const write = async () => {
      const writes: Promise<void>[] = [];
      if ("contacts" in patch || "columns" in patch) {
        if ("contacts" in patch) writes.push(saveStoredContacts(next.contacts));
        writes.push(AsyncStorage.setItem(STORAGE_KEY, JSON.stringify({ columns: next.columns || [] })));
      }
      if ("template" in patch) writes.push(AsyncStorage.setItem(TEMPLATE_STORAGE_KEY, JSON.stringify(next.template)));
      if ("sent" in patch || "contacts" in patch) {
        writes.push(AsyncStorage.setItem(PROGRESS_STORAGE_KEY, JSON.stringify(next.sent || [])));
      }
      await Promise.all(writes);
    };
    const queuedWrite = storageWriteQueueRef.current.catch(() => {}).then(write);
    storageWriteQueueRef.current = queuedWrite;
    try {
      await queuedWrite;
    } catch (e: any) {
      Alert.alert("Sauvegarde impossible", `L'espace de stockage local a refusé la sauvegarde : ${e?.message || e}`);
      throw e;
    }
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
  onNext: (c: Contact[], columns: string[]) => Promise<void> | void;
}) {
  const [raw, setRaw] = useState("");
  const sourceRef = useRef("");
  const [inputVersion, setInputVersion] = useState(0);
  const [fileName, setFileName] = useState<string>("");
  const [helpOpen, setHelpOpen] = useState(false);
  const [parsed, setParsed] = useState({ contacts: [] as Contact[], columns: [] as string[], rowsRead: 0, skippedRows: 0, malformedRows: 0 });
  const [parsing, setParsing] = useState(false);
  const [rowsInProgress, setRowsInProgress] = useState(0);
  const [parseError, setParseError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const savingRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    const source = sourceRef.current;
    if (!source.trim()) {
      setParsed({ contacts: [], columns: [], rowsRead: 0, skippedRows: 0, malformedRows: 0 });
      setParsing(false);
      setParseError(null);
      return () => { cancelled = true; };
    }
    setParsed({ contacts: [], columns: [], rowsRead: 0, skippedRows: 0, malformedRows: 0 });
    setParsing(true);
    setRowsInProgress(0);
    setParseError(null);
    const timer = setTimeout(() => {
      void parseCsvContacts(source, (rows) => {
        if (!cancelled) setRowsInProgress(rows);
      }).then((result) => {
        if (!cancelled) {
          setParsed(result);
          setRowsInProgress(result.rowsRead);
        }
      }).catch((error: any) => {
        if (!cancelled) setParseError(error?.message || "Le fichier n'a pas pu être analysé.");
      }).finally(() => {
        if (!cancelled) {
          setParsing(false);
          sourceRef.current = "";
        }
      });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [inputVersion]);

  const contacts = parsed.contacts;
  const columns = parsed.columns;

  const pickFile = async () => {
    try {
      const picked = await pickTextFileWeb();
      if (picked != null) {
        sourceRef.current = picked.content;
        setRaw("");
        setFileName(`${picked.name} · chargé`);
        setSaveError(null);
        setInputVersion((version) => version + 1);
      }
    } catch (e: any) {
      Alert.alert("Erreur", `Impossible de lire le fichier : ${e?.message || e}`);
    }
  };

  const canContinue = contacts.length > 0 && !parsing && !saving;
  const continueToTemplate = async () => {
    if (!canContinue || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      await onNext(contacts, columns);
    } catch (error: any) {
      setSaveError(`La campagne n’a pas pu être enregistrée. Vérifie l’espace libre puis réessaie. Détail : ${error?.message || error}`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <TopBack title="" onBack={onBack} />
      <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 140 }}>
        <Text style={styles.h1}>Importez votre fichier</Text>
        <Text style={styles.help}>
          Format <Text style={styles.tag}>.csv</Text> (virgules), <Text style={styles.tag}>.txt</Text> (barres verticales), tabulations ou points-virgules.
          Les guillemets CSV et les accents sont pris en charge; IBAN et dates restent du texte.
        </Text>
        {initial.length > 0 && (
          <Text style={[styles.help, { marginTop: 8 }]}>
            Campagne actuelle : {initial.length.toLocaleString("fr-FR")} contacts. Le nouveau fichier la remplacera après validation.
          </Text>
        )}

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
          onChangeText={(t) => {
            setRaw(t);
            sourceRef.current = t;
            setFileName("");
            setSaveError(null);
            setInputVersion((version) => version + 1);
          }}
          placeholder={"prenom,nom,telephone,email\nElisa,Charbonnel,0671178544,elisa@x.fr"}
          placeholderTextColor={C.mutedStrong}
          multiline
          textAlignVertical="top"
          style={[styles.input, { minHeight: 140, paddingTop: 14 }]}
          testID="contacts-raw-input"
        />

        {parsing && (
          <View style={[styles.previewBox, { backgroundColor: "rgba(255,255,255,0.04)", borderColor: C.border }]}>
            <ActivityIndicator size="small" color={C.primary} />
            <Text style={[styles.previewBoxText, { color: C.muted }]}>Analyse en cours · {rowsInProgress.toLocaleString("fr-FR")} lignes…</Text>
          </View>
        )}

        {!!parseError && (
          <View style={styles.errorBox}>
            <Feather name="alert-triangle" size={14} color="#FF6B6B" />
            <Text style={styles.errorText}>{parseError}</Text>
          </View>
        )}

        {!!saveError && (
          <View style={styles.errorBox}>
            <Feather name="alert-triangle" size={14} color="#FF6B6B" />
            <Text style={styles.errorText}>{saveError}</Text>
          </View>
        )}

        {!parsing && !parseError && contacts.length === 0 && (raw.length > 0 || fileName.length > 0) && (
          <Text style={[styles.help, { marginTop: 10 }]}>
            Aucun numéro valide détecté parmi {parsed.rowsRead.toLocaleString("fr-FR")} ligne(s) lue(s); {parsed.skippedRows.toLocaleString("fr-FR")} ligne(s) écartée(s). Colonnes reconnues : {columns.length ? columns.join(", ") : "aucune"}. Vérifie l’en-tête téléphone et les numéros.
          </Text>
        )}

        {!parsing && contacts.length > 0 && (
          <>
            <View style={styles.previewBox}>
              <Feather name="check-circle" size={16} color={C.imessage} />
              <Text style={styles.previewBoxText}>
                {contacts.length.toLocaleString("fr-FR")} contacts · {columns.length} colonnes · {parsed.rowsRead.toLocaleString("fr-FR")} lignes lues
              </Text>
            </View>
            {(parsed.skippedRows > 0 || parsed.malformedRows > 0) && (
              <Text style={[styles.help, { marginTop: 8 }]}>
                {parsed.skippedRows.toLocaleString("fr-FR")} ligne(s) ignorée(s) faute de numéro exploitable ou pour format malformé; les enregistrements CSV cassés sont comptés séparément ({parsed.malformedRows}). Vérifie ces lignes avant de continuer.
              </Text>
            )}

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
          onPress={() => { void continueToTemplate(); }}
          testID="continue-to-template-btn"
        >
          {saving ? <ActivityIndicator color="#FFFFFF" /> : <Text style={styles.btnPrimaryText}>{parsing ? "Analyse en cours…" : "Continuer  →"}</Text>}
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
  const sentSetRef = useRef<Set<number> | null>(null);
  if (!sentSetRef.current) sentSetRef.current = new Set(state.sent);
  const sentSet = sentSetRef.current;
  const [sentRevision, setSentRevision] = useState(0);
  const [listPage, setListPage] = useState(0);
  const [rapidMode, setRapidMode] = useState(false);
  const [startPending, setStartPending] = useState(false);
  const [loopBusy, setLoopBusy] = useState(false);
  const [currentIdx, setCurrentIdx] = useState<number | null>(null);
  const [delayMs, setDelayMs] = useState(DEFAULT_DELAY_MS);
  const [errorCount, setErrorCount] = useState(0);
  const [lastError, setLastError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const rapidRef = useRef({ active: false, queue: [] as number[] });
  const startLockRef = useRef(false);
  const nativeLoopRef = useRef(false);
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;

  const isAndroidNative = Platform.OS === "android" && !!NativeSms.sendSms;

  const total = state.contacts.length;
  const sent = sentSet.size;
  const remaining = total - sent;
  const pct = total > 0 ? (sent / total) * 100 : 0;
  const PAGE_SIZE = 100;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const pageStart = Math.min(listPage, pageCount - 1) * PAGE_SIZE;
  const visibleContacts = state.contacts.slice(pageStart, pageStart + PAGE_SIZE);

  const persistTimerRef = useRef<any>(null);
  const persist = () => {
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      void onUpdateRef.current({ sent: Array.from(sentSetRef.current || []) }).catch((e: any) => {
        setLastError(`La progression n'a pas pu être sauvegardée : ${e?.message || e}`);
      });
    }, 500);
  };

  const flushPersist = async () => {
    if (persistTimerRef.current) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
    }
    await onUpdateRef.current({ sent: Array.from(sentSetRef.current || []) });
  };

  useEffect(() => () => {
    rapidRef.current.active = false;
    rapidRef.current.queue = [];
    if (persistTimerRef.current) {
      clearTimeout(persistTimerRef.current);
      persistTimerRef.current = null;
      void onUpdateRef.current({ sent: Array.from(sentSetRef.current || []) }).catch(() => {});
    }
  }, []);

  const markSent = (i: number) => {
    if (sentSet.has(i)) return;
    sentSet.add(i);
    setSentRevision((revision) => revision + 1);
    persist();
  };

  const unmarkSent = (i: number) => {
    if (!sentSet.delete(i)) return;
    setSentRevision((revision) => revision + 1);
    persist();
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
  }, [state.contacts, state.template, sentRevision]);

  // Unified send loop — uses the native SIM sender on Android
  const runSendLoop = async () => {
    setLastError(null);
    try {
      for (let idx = 0; idx < state.contacts.length; idx++) {
        if (!rapidRef.current.active) break;
        if (sentSet.has(idx)) continue;
        const c = state.contacts[idx];
        if (!c) continue;
        const body = personalize(state.template, c);
        setCurrentIdx(idx);
        try {
          if (isAndroidNative) {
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
    } catch (e: any) {
      setLastError(`Erreur pendant la campagne : ${e?.message || e}`);
    } finally {
      rapidRef.current.active = false;
      nativeLoopRef.current = false;
      startLockRef.current = false;
      setStartPending(false);
      setLoopBusy(false);
      setRapidMode(false);
      setCurrentIdx(null);
      // Persist all confirmed sends even if the loop ended early.
      try {
        await flushPersist();
      } catch (e: any) {
        setLastError(`La progression n'a pas pu être sauvegardée : ${e?.message || e}`);
      }
    }
  };

  const startRapid = async () => {
    if (startLockRef.current || nativeLoopRef.current || rapidRef.current.active) return;
    if (remaining === 0) {
      Alert.alert("Terminé", "Tous les SMS ont déjà été envoyés.");
      return;
    }
    startLockRef.current = true;
    setStartPending(true);

    // ---------- Android-native (SIM) mode ----------
    if (isAndroidNative) {
      const ok = await requestAndroidPermission();
      if (!ok) {
        startLockRef.current = false;
        setStartPending(false);
        Alert.alert(
          "Permission refusée",
          "Milord a besoin de la permission SEND_SMS pour envoyer automatiquement les SMS. Activez-la dans les paramètres de l'application."
        );
        return;
      }
      const minutes = Math.ceil((remaining * delayMs) / 60000);
      Alert.alert(
        "Envoi automatique",
        `${remaining} SMS vont être envoyés automatiquement depuis votre carte SIM.\n\n⏱ Délai entre chaque : ${(delayMs / 1000).toFixed(1)}s\n⏳ Durée estimée : ~${minutes} min\n\n⚠️ Chaque SMS sera facturé selon votre forfait opérateur.`,
        [
          { text: "Annuler", style: "cancel", onPress: () => {
            startLockRef.current = false;
            setStartPending(false);
          } },
          {
            text: "Démarrer",
            onPress: () => {
              if (nativeLoopRef.current) return;
              setErrorCount(0);
              nativeLoopRef.current = true;
              rapidRef.current.active = true;
              startLockRef.current = false;
              setStartPending(false);
              setLoopBusy(true);
              setRapidMode(true);
              void runSendLoop();
            },
          },
        ],
        { cancelable: true, onDismiss: () => {
          if (!nativeLoopRef.current) {
            startLockRef.current = false;
            setStartPending(false);
          }
        } }
      );
      return;
    }

    // Web / iOS fallback (semi-automatic — opens Messages)
    const queue: number[] = [];
    for (let i = 0; i < state.contacts.length; i++) if (!sentSet.has(i)) queue.push(i);
    const confirmMsg =
      `Mode rapide : ${queue.length} SMS à envoyer.\n\n` +
      `⚠️ Cette plateforme ne permet pas l'envoi 100% automatique. ` +
      `Pour chaque SMS :\n1. Tapez sur "Envoyer" dans Messages\n2. Revenez dans Milord\n` +
      `Le SMS suivant s'ouvrira automatiquement.\n\n` +
      `➡️ Pour un envoi 100% automatique, installez l'APK Android de Milord.`;
    const go = () => {
      rapidRef.current.active = true;
      rapidRef.current.queue = queue.slice(1);
      startLockRef.current = false;
      setStartPending(false);
      setRapidMode(true);
      const first = queue[0];
      setCurrentIdx(first);
      openSmsFor(first);
      markSent(first);
    };
    if (Platform.OS === "web") {
      if (window.confirm(confirmMsg)) go();
      else {
        startLockRef.current = false;
        setStartPending(false);
      }
    } else {
      Alert.alert("Mode rapide", confirmMsg, [
        { text: "Annuler", style: "cancel", onPress: () => {
          startLockRef.current = false;
          setStartPending(false);
        } },
        { text: "Démarrer", onPress: go },
      ], { cancelable: true, onDismiss: () => {
        if (!rapidRef.current.active) {
          startLockRef.current = false;
          setStartPending(false);
        }
      } });
    }
  };

  const stopRapid = () => {
    rapidRef.current.active = false;
    rapidRef.current.queue = [];
    setRapidMode(false);
    setCurrentIdx(null);
  };

  const resetProgress = async () => {
    if (startLockRef.current || nativeLoopRef.current || rapidRef.current.active) {
      setLastError("Arrêtez la campagne avant de réinitialiser sa progression.");
      return;
    }
    sentSet.clear();
    setSentRevision((revision) => revision + 1);
    await flushPersist();
  };

  return (
    <View style={{ flex: 1 }}>
      {/* Top back */}
      <View style={styles.topBar}>
        <TouchableOpacity
          onPress={onBack}
          style={[styles.backBtn, (rapidMode || loopBusy || startPending) && { opacity: 0.5 }]}
          disabled={rapidMode || loopBusy || startPending}
          testID="back-btn"
        >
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
          {sent > 0 && !rapidMode && !loopBusy && !startPending && (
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
            <View style={[styles.modeChip, styles.modeChipActive]} testID="mode-sim">
              <Feather name="smartphone" size={14} color={C.primary} />
              <Text style={[styles.modeChipText, styles.modeChipTextActive]}>SIM</Text>
            </View>
          </View>

          {showSettings && (
            <View style={{ marginTop: 14 }}>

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
                Recommandé : 1,5s pour éviter le blocage opérateur (anti-spam).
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
              style={[styles.btnPrimary, { marginTop: 14, opacity: startPending || loopBusy ? 0.55 : 1 }]}
              onPress={startRapid}
              testID="rapid-send-btn"
              activeOpacity={0.85}
              disabled={startPending || loopBusy}
            >
              <Text style={styles.btnPrimaryText}>
                {startPending
                  ? "Préparation de l’envoi…"
                  : loopBusy
                    ? "Arrêt de l’envoi en cours…"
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
              {isAndroidNative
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
                  Essaie un délai plus long (10-30s) et vérifie la couverture et le crédit de ta carte SIM.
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
          <View style={styles.autoBadge}>
            <Feather name="zap" size={14} color={C.imessage} />
            <Text style={styles.autoBadgeText}>
              {isAndroidNative
                ? "Envoi 100% automatique via ta carte SIM"
                : "Envoi semi-automatique (1 tap par SMS)"}
            </Text>
          </View>
        )}

        <Text style={[styles.sectionLabel, { marginTop: 24 }]}>
          CONTACTS · {total === 0 ? 0 : pageStart + 1}–{Math.min(pageStart + PAGE_SIZE, total)} / {total.toLocaleString("fr-FR")}
        </Text>
        <Text style={[styles.delayHelp, { marginTop: 4, marginBottom: 10 }]}>
          Les contacts envoyés et restants sont accessibles par pages; seuls 100 au maximum sont affichés à la fois.
        </Text>
        {visibleContacts.map((c, offset) => {
          const i = pageStart + offset;
          const alreadySent = sentSet.has(i);
          return (
            <View key={i} style={[styles.contactCard, alreadySent && styles.contactCardSent]} testID={`contact-row-${i}`}>
              <Text style={styles.contactName} numberOfLines={1}>
                {contactDisplayName(c)}
              </Text>
              <Text style={styles.contactPhone}>{c.telephone}</Text>
              {alreadySent ? (
                <TouchableOpacity
                  onPress={() => unmarkSent(i)}
                  disabled={rapidMode || loopBusy || startPending}
                  style={{ paddingVertical: 8, alignSelf: "flex-start", opacity: rapidMode || loopBusy || startPending ? 0.5 : 1 }}
                  testID={`unmark-btn-${i}`}
                >
                  <Text style={styles.resetLink}>✓ Déjà envoyé · annuler</Text>
                </TouchableOpacity>
              ) : (
                <>
                  <Text style={styles.contactMsg} numberOfLines={3}>
                    {personalize(state.template, c)}
                  </Text>
                  <TouchableOpacity
                    style={[styles.btnSend, (rapidMode || loopBusy || startPending) && { opacity: 0.5 }]}
                    disabled={rapidMode || loopBusy || startPending}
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
                </>
              )}
            </View>
          );
        })}

        {pageCount > 1 && (
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginVertical: 16 }}>
            <TouchableOpacity
              style={[styles.btnGhost, listPage === 0 && { opacity: 0.4 }]}
              disabled={listPage === 0}
              onPress={() => setListPage((page) => Math.max(0, page - 1))}
              testID="contacts-prev-page"
            >
              <Text style={styles.btnGhostText}>← Précédents</Text>
            </TouchableOpacity>
            <Text style={styles.delayHelp}>Page {listPage + 1} / {pageCount}</Text>
            <TouchableOpacity
              style={[styles.btnGhost, listPage >= pageCount - 1 && { opacity: 0.4 }]}
              disabled={listPage >= pageCount - 1}
              onPress={() => setListPage((page) => Math.min(pageCount - 1, page + 1))}
              testID="contacts-next-page"
            >
              <Text style={styles.btnGhostText}>Suivants →</Text>
            </TouchableOpacity>
          </View>
        )}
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
