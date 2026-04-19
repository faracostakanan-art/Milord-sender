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
type Contact = { prenom: string; nom: string; telephone: string };

type State = {
  contacts: Contact[];
  template: string;
  sent: number[]; // indices of sent contacts
};

const STORAGE_KEY = "milord.state.v2";
const DEFAULT_TEMPLATE = "Bonjour {prenom} {nom},";
const DEFAULT_DELAY_MS = 1500; // 1.5s between SMS

// ---------- Helpers ----------
function parseContacts(raw: string): Contact[] {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out: Contact[] = [];
  for (const line of lines) {
    // support pipes, commas, semicolons, tabs
    const parts = line.split(/[,;|\t]/).map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) continue;
    const phoneIdx = parts.findIndex((p) => /^[+\d][\d\s().-]{5,}$/.test(p));
    let prenom = "", nom = "", telephone = "";
    if (phoneIdx >= 0) {
      telephone = parts[phoneIdx].replace(/\s+/g, "");
      const others = parts.filter((_, i) => i !== phoneIdx);
      prenom = others[0] || "";
      nom = others[1] || "";
    } else {
      telephone = (parts[parts.length - 1] || "").replace(/\s+/g, "");
      prenom = parts[0] || "";
      nom = parts[1] || "";
    }
    if (telephone) out.push({ prenom, nom, telephone });
  }
  return out;
}

function personalize(tpl: string, c: Contact): string {
  return tpl
    .replace(/\{prenom\}/gi, c.prenom || "")
    .replace(/\{nom\}/gi, c.nom || "");
}

function cleanPhone(raw: string): string {
  // Keep leading + if present, strip all non-digits otherwise
  const trimmed = (raw || "").trim();
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/[^\d]/g, "");
  return hasPlus ? `+${digits}` : digits;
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
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const DocumentPicker = require("expo-document-picker");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const FileSystem = require("expo-file-system");
      const res = await DocumentPicker.getDocumentAsync({
        type: ["text/csv", "text/plain", "text/comma-separated-values", "application/csv", "*/*"],
        copyToCacheDirectory: true,
        multiple: false,
      });
      if (res.canceled) return null;
      const asset = res.assets && res.assets[0];
      if (!asset) return null;
      const content = await FileSystem.readAsStringAsync(asset.uri, {
        encoding: FileSystem.EncodingType?.UTF8 || "utf8",
      });
      return String(content || "");
    } catch (e) {
      return null;
    }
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
  const [state, setState] = useState<State>({ contacts: [], template: DEFAULT_TEMPLATE, sent: [] });
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    AsyncStorage.getItem(STORAGE_KEY).then((raw) => {
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          setState({
            contacts: parsed.contacts || [],
            template: parsed.template || DEFAULT_TEMPLATE,
            sent: parsed.sent || [],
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
                await update({ contacts: [], template: DEFAULT_TEMPLATE, sent: [] });
              }}
            />
          )}
          {screen === "import" && (
            <ImportScreen
              initial={state.contacts}
              onBack={() => setScreen("home")}
              onNext={async (contacts) => {
                await update({ contacts, sent: [] });
                setScreen("template");
              }}
            />
          )}
          {screen === "template" && (
            <TemplateScreen
              template={state.template}
              contacts={state.contacts}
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
  onNext: (c: Contact[]) => void;
}) {
  const [raw, setRaw] = useState(
    initial && initial.length
      ? initial.map((c) => `${c.prenom},${c.nom},${c.telephone}`).join("\n")
      : ""
  );
  const [fileName, setFileName] = useState<string>("");
  const [helpOpen, setHelpOpen] = useState(false);
  const contacts = useMemo(() => parseContacts(raw), [raw]);

  const pickFile = async () => {
    const content = await pickTextFileWeb();
    if (content != null) {
      setRaw(content);
      setFileName("Fichier chargé ✓");
    }
  };

  const canContinue = contacts.length > 0;

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <TopBack title="" onBack={onBack} />
      <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 140 }}>
        <Text style={styles.h1}>Importez votre fichier</Text>
        <Text style={styles.help}>
          Le fichier peut être au format <Text style={styles.tag}>.csv</Text> (virgules) ou{" "}
          <Text style={styles.tag}>.txt</Text> (barres verticales).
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
            <Text style={styles.helpBoxTitle}>CSV (virgules)</Text>
            <Text style={styles.code}>Elisa,Charbonnel,0671178544{"\n"}Nadia,Mecherfi,0649771315</Text>
            <Text style={[styles.helpBoxTitle, { marginTop: 14 }]}>TXT (barres verticales)</Text>
            <Text style={styles.code}>Elisa|Charbonnel|0671178544{"\n"}Nadia|Mecherfi|0649771315</Text>
            <Text style={[styles.help, { marginTop: 12 }]}>
              L&apos;ordre des colonnes est détecté automatiquement (le téléphone est reconnu par son format).
            </Text>
          </View>
        )}

        {/* Or paste manually */}
        <Text style={[styles.label, { marginTop: 24 }]}>Ou collez directement :</Text>
        <TextInput
          value={raw}
          onChangeText={(t) => { setRaw(t); setFileName(""); }}
          placeholder={"Elisa,Charbonnel,0671178544\nNadia,Mecherfi,0649771315"}
          placeholderTextColor={C.mutedStrong}
          multiline
          textAlignVertical="top"
          style={[styles.input, { minHeight: 140, paddingTop: 14 }]}
          testID="contacts-raw-input"
        />

        {contacts.length > 0 && (
          <View style={styles.previewBox}>
            <Feather name="check-circle" size={16} color={C.imessage} />
            <Text style={styles.previewBoxText}>
              {contacts.length} contact{contacts.length > 1 ? "s" : ""} détecté
              {contacts.length > 1 ? "s" : ""}
            </Text>
          </View>
        )}
      </ScrollView>

      <BottomBar>
        <TouchableOpacity
          style={[styles.btnPrimary, !canContinue && { opacity: 0.35 }]}
          disabled={!canContinue}
          onPress={() => onNext(contacts)}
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
  onBack,
  onNext,
}: {
  template: string;
  contacts: Contact[];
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

  return (
    <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <TopBack title="" onBack={onBack} />
      <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 140 }}>
        <Text style={styles.h1}>Votre message</Text>
        <Text style={styles.help}>
          Utilisez <Text style={styles.tag}>{"{prenom}"}</Text> et{" "}
          <Text style={styles.tag}>{"{nom}"}</Text> — ils seront remplacés automatiquement pour chaque contact.
        </Text>

        <View style={{ flexDirection: "row", gap: 8, marginTop: 16, marginBottom: 10 }}>
          <TouchableOpacity
            style={styles.pill}
            onPress={() => insert("{prenom}")}
            testID="insert-prenom-btn"
          >
            <Feather name="plus" size={12} color={C.primary} />
            <Text style={styles.pillText}>{"{prenom}"}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.pill}
            onPress={() => insert("{nom}")}
            testID="insert-nom-btn"
          >
            <Feather name="plus" size={12} color={C.primary} />
            <Text style={styles.pillText}>{"{nom}"}</Text>
          </TouchableOpacity>
        </View>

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
              APERÇU POUR {(first.prenom + " " + first.nom).trim().toUpperCase()} :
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
  const rapidRef = useRef({ active: false, queue: [] as number[] });

  const isAndroidNative = Platform.OS === "android" && !!NativeSms.sendSms;

  const total = state.contacts.length;
  const sent = sentSet.size;
  const remaining = total - sent;
  const pct = total > 0 ? (sent / total) * 100 : 0;

  const persist = async (set: Set<number>) => {
    await onUpdate({ sent: Array.from(set) });
  };

  const markSent = async (i: number) => {
    const next = new Set(sentSet);
    next.add(i);
    setSentSet(next);
    await persist(next);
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

  // Android native automatic send loop with delay
  const runAndroidLoop = async (queue: number[]) => {
    for (const idx of queue) {
      if (!rapidRef.current.active) break;
      const c = state.contacts[idx];
      if (!c) continue;
      const body = personalize(state.template, c);
      setCurrentIdx(idx);
      try {
        await NativeSms.sendSms!(cleanPhone(c.telephone), body);
        await markSent(idx);
      } catch (e: any) {
        setErrorCount((n) => n + 1);
        // Keep going on error, but log it
        console.warn("SMS failed for", c.telephone, e?.message || e);
      }
      // Delay between SMS
      if (rapidRef.current.active) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
    rapidRef.current.active = false;
    setRapidMode(false);
    setCurrentIdx(null);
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
              runAndroidLoop(queue);
            },
          },
        ]
      );
      return;
    }

    // Web / iOS fallback (semi-automatic)
    const confirmMsg =
      `Mode rapide : ${queue.length} SMS à envoyer.\n\n` +
      `⚠️ Cette plateforme ne permet pas l'envoi 100% automatique. ` +
      `Pour chaque SMS :\n1. Tapez sur "Envoyer" dans Messages\n2. Revenez dans Milord\n` +
      `Le SMS suivant s'ouvrira automatiquement.\n\n` +
      `➡️ Pour un envoi 100% automatique, installez l'APK Android de Milord.`;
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
    await persist(new Set());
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

        {/* Delay selector (Android native only) */}
        {isAndroidNative && remaining > 0 && !rapidMode && (
          <View style={styles.delayBox}>
            <Text style={styles.delayLabel}>Délai entre chaque SMS</Text>
            <View style={{ flexDirection: "row", gap: 8, marginTop: 8 }}>
              {[500, 1000, 1500, 3000, 5000].map((ms) => (
                <TouchableOpacity
                  key={ms}
                  style={[styles.delayChip, delayMs === ms && styles.delayChipActive]}
                  onPress={() => setDelayMs(ms)}
                  testID={`delay-${ms}-btn`}
                >
                  <Text style={[styles.delayChipText, delayMs === ms && styles.delayChipTextActive]}>
                    {(ms / 1000).toFixed(ms >= 1000 ? 0 : 1)}s
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <Text style={styles.delayHelp}>
              Recommandé : 1,5s pour éviter le blocage opérateur (anti-spam).
            </Text>
          </View>
        )}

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
                {isAndroidNative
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
                    ? `Envoi en cours : ${state.contacts[currentIdx].prenom} ${state.contacts[currentIdx].nom}${errorCount > 0 ? `  ·  ${errorCount} échec${errorCount > 1 ? "s" : ""}` : ""}`
                    : "Envoi automatique en cours…")
                : "Mode rapide actif. Envoyez le SMS dans Messages puis revenez dans Milord — le suivant s'ouvrira tout seul."}
            </Text>
          </View>
        )}

        {/* Android native info badge */}
        {isAndroidNative && !rapidMode && remaining > 0 && (
          <View style={styles.autoBadge}>
            <Feather name="zap" size={14} color={C.imessage} />
            <Text style={styles.autoBadgeText}>
              Envoi 100% automatique activé (via ta carte SIM)
            </Text>
          </View>
        )}

        {/* List */}
        <Text style={[styles.sectionLabel, { marginTop: 24 }]}>
          À ENVOYER ({remaining})
        </Text>
        {state.contacts.map((c, i) => {
          if (sentSet.has(i)) return null;
          const msg = personalize(state.template, c);
          return (
            <View key={i} style={styles.contactCard} testID={`contact-row-${i}`}>
              <Text style={styles.contactName} numberOfLines={1}>
                {c.prenom} {c.nom}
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

        {/* Sent */}
        {sent > 0 && (
          <>
            <Text style={[styles.sectionLabel, { marginTop: 24 }]}>
              ENVOYÉS ({sent})
            </Text>
            {state.contacts.map((c, i) => {
              if (!sentSet.has(i)) return null;
              return (
                <View key={i} style={[styles.contactCard, styles.contactCardSent]}>
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    <Feather name="check-circle" size={14} color={C.imessage} />
                    <Text style={[styles.contactName, { marginLeft: 8, flex: 1 }]} numberOfLines={1}>
                      {c.prenom} {c.nom}
                    </Text>
                    <TouchableOpacity
                      onPress={async () => {
                        const next = new Set(sentSet);
                        next.delete(i);
                        setSentSet(next);
                        await persist(next);
                      }}
                      testID={`unmark-btn-${i}`}
                      style={{ padding: 6 }}
                    >
                      <Feather name="rotate-ccw" size={14} color={C.muted} />
                    </TouchableOpacity>
                  </View>
                  <Text style={[styles.contactPhone, { marginTop: 2 }]}>{c.telephone}</Text>
                </View>
              );
            })}
          </>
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
