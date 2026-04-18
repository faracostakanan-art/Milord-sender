# Milord Sender - PRD

## Vision
Remplacer l'automatisation Raccourcis iOS de l'utilisateur par une vraie app web installable (PWA) pour envoyer des messages SMS personnalisés à une liste de contacts.

## Plateforme cible
- **PWA Expo React Native Web** (pas de compte Apple Developer requis)
- Installable sur iPhone via Safari → Partager → "Sur l'écran d'accueil"
- Fonctionne aussi sur Android et desktop

## Fonctionnalités v1 (MVP livrée)
1. **Accueil** avec branding Milord Sender (thème luxe dark/gold)
2. **Import de contacts** — coller une liste au format `prénom, nom, téléphone` (séparateurs `,` `;` `tab`)
3. **Éditeur de modèle** — message avec placeholders `{prenom}` / `{nom}` et aperçu live
4. **Envoi** — liste des contacts avec :
   - Barre de progression X/Y envoyés
   - Bouton "Envoyer" par contact → ouvre l'app Messages iOS pré-remplie via `sms:` URL scheme
   - Badge "Envoyé" + possibilité de ré-envoyer
   - Modal de prévisualisation du message personnalisé
5. **Persistance** — campagnes sauvegardées localement (AsyncStorage) + API backend pour sync future

## Stack
- Frontend : Expo SDK 54 + React Native Web, file-based routing, StyleSheet
- Backend : FastAPI + MongoDB (campaigns, templates)
- Fonts : Playfair Display (titres) + Manrope (corps)
- Couleurs : `#0A0D14` bg, `#D4AF37` gold, `#FFFFFF` texte

## Limitation iOS (par design Apple)
- L'envoi automatique en masse de SMS n'est pas possible depuis le navigateur/PWA sur iOS
- Solution : le tap "Envoyer" ouvre l'app Messages déjà pré-remplie → l'utilisateur valide d'un tap

## Enhancement business suggéré
- **Premium "Milord Club"** : templates illimités, import CSV/VCF, historique d'envoi cloud, statistiques de campagne (abonnement mensuel).

## Roadmap future
- Intégration WhatsApp (lien `wa.me`)
- Import depuis fichier CSV/VCF
- Variables additionnelles (`{ville}`, `{date}`, etc.)
- Authentification + sync multi-appareils
