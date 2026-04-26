#!/usr/bin/env node
// Patch expo-android-sms-sender:
//  1. ESM -> CJS so Expo auto-discovery doesn't crash
//  2. Kotlin native module: insert sent SMS into the system Messages database
//     so each SMS appears in the user's stock Messages app after sending.
const fs = require("fs");
const path = require("path");

const base = path.join(__dirname, "..", "node_modules", "expo-android-sms-sender");
const buildDir = path.join(base, "build");
const kotlinFile = path.join(
  base,
  "android",
  "src",
  "main",
  "java",
  "expo",
  "modules",
  "androidsmssender",
  "ExpoAndroidSmsSenderModule.kt"
);

if (!fs.existsSync(base)) {
  console.log("[patch-sms] package not found, skipping");
  process.exit(0);
}

// ----- 1) JS build → CJS -----
if (fs.existsSync(buildDir)) {
  const moduleJs = `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const { requireNativeModule } = require("expo");
exports.default = requireNativeModule("ExpoAndroidSmsSender");
`;

  const typesJs = `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
`;

  const indexJs = `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const ExpoAndroidSmsSenderModule = require("./ExpoAndroidSmsSenderModule").default;
async function getSimCards() {
  const serialized = await ExpoAndroidSmsSenderModule.getSimCards();
  return JSON.parse(serialized);
}
async function sendSms(phoneNumber, text, simCardId) {
  await ExpoAndroidSmsSenderModule.sendSms(phoneNumber, text, simCardId);
}
exports.getSimCards = getSimCards;
exports.sendSms = sendSms;
exports.default = { getSimCards, sendSms };
module.exports = Object.assign(exports.default, exports);
`;

  fs.writeFileSync(path.join(buildDir, "ExpoAndroidSmsSenderModule.js"), moduleJs);
  fs.writeFileSync(path.join(buildDir, "ExpoAndroidSmsSender.types.js"), typesJs);
  fs.writeFileSync(path.join(buildDir, "index.js"), indexJs);
  console.log("[patch-sms] CJS build files patched");
}

// ----- 2) Native Kotlin → save SMS to system Messages DB -----
if (fs.existsSync(kotlinFile)) {
  const patchedKt = fs.readFileSync(
    path.join(__dirname, "patched-sms-module.kt"),
    "utf8"
  );
  fs.writeFileSync(kotlinFile, patchedKt);
  console.log("[patch-sms] Kotlin module patched (SMS will appear in Messages app)");
} else {
  console.log("[patch-sms] Kotlin file not found, skipping native patch");
}
