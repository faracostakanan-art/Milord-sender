import React, { useEffect, useMemo, useState } from "react";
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
  Image,
  Modal,
  ActivityIndicator,
} from "react-native";
import { StatusBar } from "expo-status-bar";
import { Feather } from "@expo/vector-icons";
import AsyncStorage from "@react-native-async-storage/async-storage";

// ---------- Colors ----------
const C = {
  bg: "#0A0D14",
  surface: "#141824",
  surfaceElev: "#1B2030",
  gold: "#D4AF37",
  goldDim: "rgba(212,175,55,0.2)",
  goldSoft: "rgba(212,175,55,0.1)",
  text: "#FFFFFF",
  muted: "#94A3B8",
  border: "rgba(255,255,255,0.08)",
  success: "#4CAF50",
  error: "#EF4444",
};

const FONT_HEAD = Platform.select({ web: "'Playfair Display', serif", default: "serif" });
const FONT_BODY = Platform.select({ web: "'Manrope', sans-serif", default: "System" });

const BACKEND_URL = process.env.EXPO_PUBLIC_BACKEND_URL || "";
const API = `${BACKEND_URL}/api`;

// ---------- Types ----------
type Contact = { prenom: string; nom: string; telephone: string };
type Campaign = {
  id: string;
  name: string;
  template: string;
  contacts: Contact[];
  sent_indices: number[];
  created_at: string;
};

// ---------- Helpers ----------
const STORAGE_KEY = "milord.campaigns.v1";

function parseContacts(raw: string): Contact[] {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const out: Contact[] = [];
  for (const line of lines) {
    // split on comma, semicolon, tab
    const parts = line.split(/[,;\t]/).map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) continue;
    // detect which part is phone (digits, +, spaces)
    const phoneIdx = parts.findIndex((p) => /^[+\d][\d\s().-]{5,}$/.test(p));
    let prenom = "", nom = "", telephone = "";
    if (phoneIdx >= 0) {
      telephone = parts[phoneIdx].replace(/\s+/g, "");
      const others = parts.filter((_, i) => i !== phoneIdx);
      prenom = others[0] || "";
      nom = others[1] || "";
    } else {
      // no phone detected; assume last is phone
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

function buildSmsUrl(phone: string, body: string): string {
  const encoded = encodeURIComponent(body);
  // iOS uses '&body=' instead of '?body='
  const sep = Platform.OS === "ios" ? "&" : "?";
  return `sms:${phone}${sep}body=${encoded}`;
}

async function loadCampaigns(): Promise<Campaign[]> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    return JSON.parse(raw) as Campaign[];
  } catch {
    return [];
  }
}

async function saveCampaigns(list: Campaign[]) {
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(list));
}

// ---------- Screen Types ----------
type Screen =
  | { name: "home" }
  | { name: "import"; draft?: Partial<Campaign> }
  | { name: "template"; draft: Partial<Campaign> }
  | { name: "send"; campaignId: string };

// ---------- Main App ----------
export default function App() {
  const [screen, setScreen] = useState<Screen>({ name: "home" });
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    loadCampaigns().then((c) => {
      setCampaigns(c);
      setLoaded(true);
    });
  }, []);

  const persist = async (list: Campaign[]) => {
    setCampaigns(list);
    await saveCampaigns(list);
  };

  const upsertCampaign = async (c: Campaign) => {
    const idx = campaigns.findIndex((x) => x.id === c.id);
    const next = idx >= 0 ? campaigns.map((x) => (x.id === c.id ? c : x)) : [c, ...campaigns];
    await persist(next);
  };

  const deleteCampaign = async (id: string) => {
    await persist(campaigns.filter((c) => c.id !== id));
  };

  if (!loaded) {
    return (
      <View style={[styles.center, { backgroundColor: C.bg, flex: 1 }]}>
        <ActivityIndicator color={C.gold} />
      </View>
    );
  }

  return (
    <SafeAreaView style={styles.safe} testID="milord-root">
      <StatusBar style="light" />
      <View style={styles.appWrap}>
        <View style={styles.mobileFrame}>
          {screen.name === "home" && (
            <HomeScreen
              campaigns={campaigns}
              onNew={() => setScreen({ name: "import", draft: {} })}
              onOpen={(id) => setScreen({ name: "send", campaignId: id })}
              onDelete={deleteCampaign}
            />
          )}
          {screen.name === "import" && (
            <ImportScreen
              draft={screen.draft || {}}
              onBack={() => setScreen({ name: "home" })}
              onNext={(draft) => setScreen({ name: "template", draft })}
            />
          )}
          {screen.name === "template" && (
            <TemplateScreen
              draft={screen.draft}
              onBack={() => setScreen({ name: "import", draft: screen.draft })}
              onSave={async (c) => {
                await upsertCampaign(c);
                setScreen({ name: "send", campaignId: c.id });
              }}
            />
          )}
          {screen.name === "send" && (
            <SendScreen
              campaign={campaigns.find((c) => c.id === screen.campaignId)!}
              onBack={() => setScreen({ name: "home" })}
              onUpdate={upsertCampaign}
            />
          )}
        </View>
      </View>
    </SafeAreaView>
  );
}

// ---------- HOME ----------
function HomeScreen({
  campaigns,
  onNew,
  onOpen,
  onDelete,
}: {
  campaigns: Campaign[];
  onNew: () => void;
  onOpen: (id: string) => void;
  onDelete: (id: string) => void;
}) {
  return (
    <View style={{ flex: 1 }} testID="home-screen">
      <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 40 }}>
        {/* Header */}
        <View style={{ alignItems: "center", marginTop: 8, marginBottom: 28 }}>
          <View style={styles.sealCircle}>
            <Feather name="mail" size={28} color={C.gold} />
          </View>
          <Text style={styles.brand}>Milord Sender</Text>
          <Text style={styles.brandSub}>
            Messages personnalisés, envoyés avec élégance
          </Text>
        </View>

        {/* Primary CTA */}
        <TouchableOpacity
          style={styles.btnPrimary}
          onPress={onNew}
          testID="new-campaign-btn"
          activeOpacity={0.85}
        >
          <Feather name="plus" size={20} color={C.bg} />
          <Text style={styles.btnPrimaryText}>Nouvelle campagne</Text>
        </TouchableOpacity>

        {/* Campaigns list */}
        <View style={{ marginTop: 32 }}>
          <View style={styles.sectionRow}>
            <Text style={styles.sectionTitle}>Mes campagnes</Text>
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{campaigns.length}</Text>
            </View>
          </View>

          {campaigns.length === 0 ? (
            <View style={[styles.card, { alignItems: "center", paddingVertical: 32 }]}>
              <Feather name="inbox" size={28} color={C.muted} />
              <Text style={[styles.muted, { marginTop: 10, textAlign: "center" }]}>
                Aucune campagne. Créez-en une pour commencer.
              </Text>
            </View>
          ) : (
            campaigns.map((c) => {
              const total = c.contacts.length;
              const sent = c.sent_indices.length;
              const pct = total > 0 ? Math.round((sent / total) * 100) : 0;
              return (
                <TouchableOpacity
                  key={c.id}
                  style={[styles.card, { marginBottom: 12 }]}
                  onPress={() => onOpen(c.id)}
                  testID={`campaign-item-${c.id}`}
                  activeOpacity={0.85}
                >
                  <View style={{ flexDirection: "row", alignItems: "center" }}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.cardTitle} numberOfLines={1}>
                        {c.name || "Campagne sans nom"}
                      </Text>
                      <Text style={[styles.muted, { marginTop: 4 }]}>
                        {sent} / {total} envoyés · {pct}%
                      </Text>
                      <View style={styles.progressTrack}>
                        <View style={[styles.progressFill, { width: `${pct}%` }]} />
                      </View>
                    </View>
                    <TouchableOpacity
                      onPress={() => {
                        if (Platform.OS === "web") {
                          if (window.confirm("Supprimer cette campagne ?")) onDelete(c.id);
                        } else {
                          Alert.alert("Supprimer", "Supprimer cette campagne ?", [
                            { text: "Annuler", style: "cancel" },
                            { text: "Supprimer", style: "destructive", onPress: () => onDelete(c.id) },
                          ]);
                        }
                      }}
                      style={styles.iconBtn}
                      testID={`delete-campaign-${c.id}`}
                    >
                      <Feather name="trash-2" size={18} color={C.muted} />
                    </TouchableOpacity>
                  </View>
                </TouchableOpacity>
              );
            })
          )}
        </View>

        {/* Tip */}
        <View style={[styles.tipCard]}>
          <Feather name="info" size={16} color={C.gold} />
          <Text style={styles.tipText}>
            Astuce : sur iPhone, ajoutez Milord à l&apos;écran d&apos;accueil via Safari → Partager → &quot;Sur l&apos;écran d&apos;accueil&quot;.
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

// ---------- IMPORT ----------
function ImportScreen({
  draft,
  onBack,
  onNext,
}: {
  draft: Partial<Campaign>;
  onBack: () => void;
  onNext: (d: Partial<Campaign>) => void;
}) {
  const [name, setName] = useState(draft.name || "");
  const [raw, setRaw] = useState(
    draft.contacts && draft.contacts.length
      ? draft.contacts.map((c) => `${c.prenom},${c.nom},${c.telephone}`).join("\n")
      : ""
  );
  const contacts = useMemo(() => parseContacts(raw), [raw]);

  const canContinue = name.trim().length > 0 && contacts.length > 0;

  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <Header title="Importer des contacts" onBack={onBack} />
      <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 120 }}>
        <Text style={styles.label}>Nom de la campagne</Text>
        <TextInput
          value={name}
          onChangeText={setName}
          placeholder="Ex. Vœux 2026"
          placeholderTextColor={C.muted}
          style={styles.input}
          testID="campaign-name-input"
        />

        <Text style={[styles.label, { marginTop: 20 }]}>Contacts</Text>
        <Text style={styles.help}>
          Un contact par ligne. Format : <Text style={styles.code}>prénom, nom, téléphone</Text>
        </Text>
        <TextInput
          value={raw}
          onChangeText={setRaw}
          placeholder={"Jean, Dupont, +33612345678\nMarie, Martin, 0698765432"}
          placeholderTextColor={C.muted}
          multiline
          textAlignVertical="top"
          style={[styles.input, { minHeight: 180, paddingTop: 14 }]}
          testID="contacts-raw-input"
        />

        {contacts.length > 0 && (
          <View style={[styles.card, { marginTop: 16 }]}>
            <Text style={styles.cardTitle}>Aperçu · {contacts.length} contact(s)</Text>
            {contacts.slice(0, 4).map((c, i) => (
              <View key={i} style={styles.previewRow}>
                <Feather name="user" size={14} color={C.gold} />
                <Text style={styles.previewText} numberOfLines={1}>
                  {c.prenom} {c.nom} · {c.telephone}
                </Text>
              </View>
            ))}
            {contacts.length > 4 && (
              <Text style={[styles.muted, { marginTop: 6 }]}>
                +{contacts.length - 4} autres…
              </Text>
            )}
          </View>
        )}
      </ScrollView>

      <BottomBar>
        <TouchableOpacity
          style={[styles.btnPrimary, !canContinue && { opacity: 0.4 }]}
          disabled={!canContinue}
          onPress={() => onNext({ ...draft, name: name.trim(), contacts })}
          testID="continue-to-template-btn"
        >
          <Text style={styles.btnPrimaryText}>Continuer</Text>
          <Feather name="arrow-right" size={20} color={C.bg} />
        </TouchableOpacity>
      </BottomBar>
    </KeyboardAvoidingView>
  );
}

// ---------- TEMPLATE ----------
function TemplateScreen({
  draft,
  onBack,
  onSave,
}: {
  draft: Partial<Campaign>;
  onBack: () => void;
  onSave: (c: Campaign) => Promise<void>;
}) {
  const [tpl, setTpl] = useState(draft.template || "Bonjour {prenom} {nom}, ");
  const inputRef = React.useRef<TextInput>(null);
  const [selection, setSelection] = useState<{ start: number; end: number }>({ start: tpl.length, end: tpl.length });

  const insert = (token: string) => {
    const start = selection.start ?? tpl.length;
    const end = selection.end ?? tpl.length;
    const next = tpl.slice(0, start) + token + tpl.slice(end);
    setTpl(next);
    const pos = start + token.length;
    setTimeout(() => {
      setSelection({ start: pos, end: pos });
      inputRef.current?.focus();
    }, 20);
  };

  const firstContact = draft.contacts && draft.contacts[0];
  const preview = firstContact ? personalize(tpl, firstContact) : tpl;

  const canSave = tpl.trim().length > 0;

  const handleSave = async () => {
    const id = draft.id || `c_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const campaign: Campaign = {
      id,
      name: draft.name || "Campagne",
      template: tpl,
      contacts: draft.contacts || [],
      sent_indices: draft.sent_indices || [],
      created_at: draft.created_at || new Date().toISOString(),
    };
    await onSave(campaign);
  };

  return (
    <KeyboardAvoidingView
      style={{ flex: 1 }}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <Header title="Message" onBack={onBack} />
      <ScrollView contentContainerStyle={{ padding: 24, paddingBottom: 140 }}>
        <Text style={styles.label}>Modèle de message</Text>
        <Text style={styles.help}>
          Utilisez <Text style={styles.code}>{"{prenom}"}</Text> et{" "}
          <Text style={styles.code}>{"{nom}"}</Text> pour personnaliser.
        </Text>

        <View style={{ flexDirection: "row", gap: 8, marginVertical: 12 }}>
          <TouchableOpacity
            style={styles.pill}
            onPress={() => insert("{prenom}")}
            testID="insert-prenom-btn"
          >
            <Text style={styles.pillText}>{"+ {prenom}"}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.pill}
            onPress={() => insert("{nom}")}
            testID="insert-nom-btn"
          >
            <Text style={styles.pillText}>{"+ {nom}"}</Text>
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
          placeholderTextColor={C.muted}
          style={[styles.input, { minHeight: 160, paddingTop: 14 }]}
          testID="template-input"
        />

        <View style={[styles.card, { marginTop: 20 }]}>
          <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 8 }}>
            <Feather name="eye" size={14} color={C.gold} />
            <Text style={[styles.cardTitle, { marginLeft: 8, marginBottom: 0 }]}>
              Aperçu
            </Text>
          </View>
          {firstContact ? (
            <Text style={styles.previewMsg} testID="template-preview">
              {preview}
            </Text>
          ) : (
            <Text style={styles.muted}>Aucun contact pour l&apos;aperçu.</Text>
          )}
        </View>
      </ScrollView>

      <BottomBar>
        <TouchableOpacity
          style={[styles.btnPrimary, !canSave && { opacity: 0.4 }]}
          disabled={!canSave}
          onPress={handleSave}
          testID="save-campaign-btn"
        >
          <Feather name="check" size={20} color={C.bg} />
          <Text style={styles.btnPrimaryText}>Créer la campagne</Text>
        </TouchableOpacity>
      </BottomBar>
    </KeyboardAvoidingView>
  );
}

// ---------- SEND ----------
function SendScreen({
  campaign,
  onBack,
  onUpdate,
}: {
  campaign: Campaign;
  onBack: () => void;
  onUpdate: (c: Campaign) => Promise<void>;
}) {
  const [sentSet, setSentSet] = useState<Set<number>>(
    new Set(campaign.sent_indices || [])
  );
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);

  const total = campaign.contacts.length;
  const sent = sentSet.size;
  const pct = total > 0 ? Math.round((sent / total) * 100) : 0;

  const markSent = async (i: number) => {
    const next = new Set(sentSet);
    next.add(i);
    setSentSet(next);
    await onUpdate({ ...campaign, sent_indices: Array.from(next) });
  };

  const unmark = async (i: number) => {
    const next = new Set(sentSet);
    next.delete(i);
    setSentSet(next);
    await onUpdate({ ...campaign, sent_indices: Array.from(next) });
  };

  const resetAll = async () => {
    setSentSet(new Set());
    await onUpdate({ ...campaign, sent_indices: [] });
  };

  const openSms = async (c: Contact, i: number) => {
    const body = personalize(campaign.template, c);
    const url = buildSmsUrl(c.telephone, body);
    try {
      // On web, Linking.openURL may not be supported for sms: — fall back to window.location
      if (Platform.OS === "web") {
        window.location.href = url;
      } else {
        await Linking.openURL(url);
      }
      // Optimistically mark as sent after opening Messages
      markSent(i);
    } catch (e) {
      Alert.alert("Erreur", "Impossible d'ouvrir l'app Messages.");
    }
  };

  return (
    <View style={{ flex: 1 }}>
      <Header title={campaign.name} onBack={onBack} />

      {/* Sticky progress */}
      <View style={styles.progressBar}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 8 }}>
          <Text style={styles.progressText}>
            {sent} / {total} envoyés
          </Text>
          <Text style={[styles.progressText, { color: C.gold }]}>{pct}%</Text>
        </View>
        <View style={styles.progressTrack}>
          <View style={[styles.progressFill, { width: `${pct}%` }]} />
        </View>
        {sent > 0 && (
          <TouchableOpacity
            onPress={() => {
              if (Platform.OS === "web") {
                if (window.confirm("Réinitialiser la progression ?")) resetAll();
              } else {
                Alert.alert("Réinitialiser", "Réinitialiser la progression ?", [
                  { text: "Annuler", style: "cancel" },
                  { text: "Réinitialiser", onPress: resetAll },
                ]);
              }
            }}
            style={{ alignSelf: "flex-end", marginTop: 8 }}
            testID="reset-progress-btn"
          >
            <Text style={styles.linkText}>Réinitialiser</Text>
          </TouchableOpacity>
        )}
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
        {campaign.contacts.map((c, i) => {
          const isSent = sentSet.has(i);
          return (
            <View
              key={i}
              style={[
                styles.contactRow,
                isSent && { borderColor: "rgba(76,175,80,0.3)", backgroundColor: "rgba(76,175,80,0.05)" },
              ]}
              testID={`contact-row-${i}`}
            >
              <TouchableOpacity
                style={{ flex: 1 }}
                onPress={() => setPreviewIdx(i)}
                testID={`preview-contact-${i}`}
              >
                <View style={{ flexDirection: "row", alignItems: "center" }}>
                  <Text style={styles.contactName} numberOfLines={1}>
                    {c.prenom} {c.nom}
                  </Text>
                  {isSent && (
                    <View style={styles.sentBadge}>
                      <Feather name="check" size={11} color={C.success} />
                      <Text style={styles.sentBadgeText}>Envoyé</Text>
                    </View>
                  )}
                </View>
                <Text style={styles.contactPhone}>{c.telephone}</Text>
              </TouchableOpacity>

              {isSent ? (
                <TouchableOpacity
                  onPress={() => unmark(i)}
                  style={styles.btnGhost}
                  testID={`unmark-btn-${i}`}
                >
                  <Feather name="rotate-ccw" size={16} color={C.muted} />
                </TouchableOpacity>
              ) : (
                <TouchableOpacity
                  onPress={() => openSms(c, i)}
                  style={styles.btnSend}
                  testID={`send-btn-${i}`}
                >
                  <Feather name="send" size={16} color={C.bg} />
                  <Text style={styles.btnSendText}>Envoyer</Text>
                </TouchableOpacity>
              )}
            </View>
          );
        })}
      </ScrollView>

      {/* Preview modal */}
      <Modal
        visible={previewIdx !== null}
        transparent
        animationType="fade"
        onRequestClose={() => setPreviewIdx(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            {previewIdx !== null && campaign.contacts[previewIdx] && (
              <>
                <Text style={styles.modalTitle}>
                  À {campaign.contacts[previewIdx].prenom} {campaign.contacts[previewIdx].nom}
                </Text>
                <Text style={styles.modalPhone}>{campaign.contacts[previewIdx].telephone}</Text>
                <View style={styles.bubble}>
                  <Text style={styles.bubbleText}>
                    {personalize(campaign.template, campaign.contacts[previewIdx])}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", gap: 10, marginTop: 16 }}>
                  <TouchableOpacity
                    style={[styles.btnSecondary, { flex: 1 }]}
                    onPress={() => setPreviewIdx(null)}
                    testID="preview-close-btn"
                  >
                    <Text style={styles.btnSecondaryText}>Fermer</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.btnPrimary, { flex: 1 }]}
                    onPress={() => {
                      const i = previewIdx;
                      setPreviewIdx(null);
                      openSms(campaign.contacts[i!], i!);
                    }}
                    testID="preview-send-btn"
                  >
                    <Feather name="send" size={16} color={C.bg} />
                    <Text style={styles.btnPrimaryText}>Envoyer</Text>
                  </TouchableOpacity>
                </View>
              </>
            )}
          </View>
        </View>
      </Modal>
    </View>
  );
}

// ---------- Reusable ----------
function Header({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <View style={styles.header}>
      <TouchableOpacity onPress={onBack} style={styles.iconBtn} testID="back-btn">
        <Feather name="chevron-left" size={24} color={C.text} />
      </TouchableOpacity>
      <Text style={styles.headerTitle} numberOfLines={1}>
        {title}
      </Text>
      <View style={{ width: 40 }} />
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
  mobileFrame: {
    flex: 1,
    width: "100%",
    maxWidth: 480,
    backgroundColor: C.bg,
  },
  center: { alignItems: "center", justifyContent: "center" },

  // brand
  sealCircle: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: C.goldSoft,
    borderWidth: 1,
    borderColor: C.goldDim,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 14,
  },
  brand: {
    fontFamily: FONT_HEAD,
    fontSize: 34,
    fontWeight: "700",
    color: C.text,
    letterSpacing: 0.3,
  },
  brandSub: {
    fontFamily: FONT_BODY,
    fontSize: 13,
    color: C.muted,
    marginTop: 6,
    textAlign: "center",
  },

  // sections
  sectionRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    marginBottom: 14,
  },
  sectionTitle: {
    fontFamily: FONT_HEAD,
    fontSize: 20,
    fontWeight: "700",
    color: C.text,
  },
  badge: {
    backgroundColor: C.goldSoft,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  badgeText: {
    color: C.gold,
    fontSize: 11,
    fontWeight: "700",
    fontFamily: FONT_BODY,
    letterSpacing: 0.5,
  },

  // cards
  card: {
    backgroundColor: C.surface,
    borderColor: C.goldDim,
    borderWidth: 1,
    borderRadius: 18,
    padding: 18,
  },
  cardTitle: {
    fontFamily: FONT_BODY,
    fontSize: 16,
    fontWeight: "600",
    color: C.text,
    marginBottom: 4,
  },

  // text
  muted: { color: C.muted, fontSize: 13, fontFamily: FONT_BODY },
  label: {
    color: C.text,
    fontSize: 14,
    fontWeight: "600",
    fontFamily: FONT_BODY,
    marginBottom: 6,
    letterSpacing: 0.3,
  },
  help: { color: C.muted, fontSize: 12, fontFamily: FONT_BODY, marginBottom: 10 },
  code: {
    color: C.gold,
    fontFamily: Platform.select({ web: "monospace", default: "Courier" }),
  },

  // input
  input: {
    backgroundColor: C.bg,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.1)",
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 14,
    color: C.text,
    fontSize: 16,
    fontFamily: FONT_BODY,
    minHeight: 48,
  },

  // buttons
  btnPrimary: {
    backgroundColor: C.gold,
    borderRadius: 14,
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingHorizontal: 18,
  },
  btnPrimaryText: {
    color: C.bg,
    fontWeight: "700",
    fontSize: 16,
    fontFamily: FONT_BODY,
    letterSpacing: 0.3,
  },
  btnSecondary: {
    backgroundColor: "transparent",
    borderColor: C.gold,
    borderWidth: 1,
    borderRadius: 14,
    minHeight: 52,
    alignItems: "center",
    justifyContent: "center",
  },
  btnSecondaryText: {
    color: C.gold,
    fontWeight: "700",
    fontSize: 15,
    fontFamily: FONT_BODY,
  },
  btnGhost: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: C.surface,
    alignItems: "center",
    justifyContent: "center",
  },
  btnSend: {
    backgroundColor: C.gold,
    borderRadius: 12,
    paddingHorizontal: 14,
    height: 44,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  btnSendText: {
    color: C.bg,
    fontWeight: "700",
    fontSize: 14,
    fontFamily: FONT_BODY,
  },
  iconBtn: {
    width: 40,
    height: 40,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
  },

  // pills
  pill: {
    backgroundColor: C.goldSoft,
    borderColor: C.goldDim,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 9,
  },
  pillText: {
    color: C.gold,
    fontWeight: "700",
    fontSize: 13,
    fontFamily: FONT_BODY,
  },

  // header
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 8,
    borderBottomWidth: 1,
    borderBottomColor: C.border,
  },
  headerTitle: {
    flex: 1,
    textAlign: "center",
    fontFamily: FONT_HEAD,
    fontWeight: "700",
    fontSize: 18,
    color: C.text,
  },

  // bottom bar
  bottomBar: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    padding: 16,
    paddingBottom: Platform.OS === "ios" ? 28 : 16,
    backgroundColor: "rgba(10,13,20,0.95)",
    borderTopWidth: 1,
    borderTopColor: C.border,
    alignItems: "center",
  },

  // progress
  progressBar: {
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: C.border,
    backgroundColor: C.surface,
  },
  progressText: {
    color: C.text,
    fontSize: 13,
    fontWeight: "600",
    fontFamily: FONT_BODY,
  },
  progressTrack: {
    height: 8,
    backgroundColor: "rgba(255,255,255,0.08)",
    borderRadius: 999,
    overflow: "hidden",
    marginTop: 8,
  },
  progressFill: {
    height: "100%",
    backgroundColor: C.gold,
    borderRadius: 999,
  },
  linkText: {
    color: C.muted,
    fontSize: 12,
    textDecorationLine: "underline",
    fontFamily: FONT_BODY,
  },

  // contact row
  contactRow: {
    flexDirection: "row",
    alignItems: "center",
    padding: 14,
    backgroundColor: C.surface,
    borderWidth: 1,
    borderColor: C.border,
    borderRadius: 14,
    marginBottom: 10,
    gap: 10,
  },
  contactName: {
    color: C.text,
    fontSize: 15,
    fontWeight: "600",
    fontFamily: FONT_BODY,
    flexShrink: 1,
  },
  contactPhone: {
    color: C.muted,
    fontSize: 13,
    fontFamily: FONT_BODY,
    marginTop: 2,
  },
  sentBadge: {
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: "rgba(76,175,80,0.15)",
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
    marginLeft: 8,
    gap: 4,
  },
  sentBadgeText: {
    color: C.success,
    fontSize: 10,
    fontWeight: "700",
    fontFamily: FONT_BODY,
    letterSpacing: 0.5,
  },

  // preview
  previewRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginTop: 6,
  },
  previewText: {
    color: C.muted,
    fontSize: 13,
    fontFamily: FONT_BODY,
    flex: 1,
  },
  previewMsg: {
    color: C.text,
    fontSize: 15,
    fontFamily: FONT_BODY,
    lineHeight: 22,
  },

  // tip
  tipCard: {
    marginTop: 28,
    flexDirection: "row",
    gap: 10,
    backgroundColor: C.goldSoft,
    borderColor: C.goldDim,
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
  },
  tipText: {
    flex: 1,
    color: C.text,
    fontSize: 12,
    fontFamily: FONT_BODY,
    lineHeight: 18,
  },

  // modal
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.7)",
    alignItems: "center",
    justifyContent: "center",
    padding: 20,
  },
  modalCard: {
    width: "100%",
    maxWidth: 420,
    backgroundColor: C.surface,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: C.goldDim,
    padding: 22,
  },
  modalTitle: {
    fontFamily: FONT_HEAD,
    fontSize: 20,
    fontWeight: "700",
    color: C.text,
  },
  modalPhone: {
    color: C.muted,
    marginTop: 2,
    fontSize: 13,
    fontFamily: FONT_BODY,
  },
  bubble: {
    marginTop: 14,
    backgroundColor: C.bg,
    borderRadius: 16,
    padding: 14,
    borderLeftWidth: 3,
    borderLeftColor: C.gold,
  },
  bubbleText: {
    color: C.text,
    fontSize: 15,
    fontFamily: FONT_BODY,
    lineHeight: 22,
  },
});
