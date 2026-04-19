#!/usr/bin/env node
// Patch expo-android-sms-sender ESM -> CJS so Expo auto-discovery doesn't crash
const fs = require("fs");
const path = require("path");

const base = path.join(__dirname, "..", "node_modules", "expo-android-sms-sender", "build");
if (!fs.existsSync(base)) {
  console.log("[patch-sms] package not found, skipping");
  process.exit(0);
}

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

fs.writeFileSync(path.join(base, "ExpoAndroidSmsSenderModule.js"), moduleJs);
fs.writeFileSync(path.join(base, "ExpoAndroidSmsSender.types.js"), typesJs);
fs.writeFileSync(path.join(base, "index.js"), indexJs);
console.log("[patch-sms] expo-android-sms-sender patched to CJS");
