"use strict";

const crypto = require("node:crypto");

const SESSION_TTL_MS = 30 * 60 * 1000;

function createPasswordHash(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

function verifyPassword(password, encodedHash) {
  try {
    const [algorithm, saltValue, hashValue] = String(encodedHash || "").split("$");
    if (algorithm !== "scrypt" || !saltValue || !hashValue) return false;
    const expected = Buffer.from(hashValue, "base64url");
    const actual = crypto.scryptSync(String(password || ""), Buffer.from(saltValue, "base64url"), expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function issueSessionToken(secret, options = {}) {
  const ttlMs = Number.isFinite(Number(options?.ttlMs)) && Number(options.ttlMs) > 0
    ? Number(options.ttlMs)
    : SESSION_TTL_MS;
  const data = {
    exp: Date.now() + ttlMs,
    nonce: crypto.randomBytes(12).toString("base64url")
  };
  if (options?.email) data.email = String(options.email).trim().toLowerCase();
  if (options?.provider) data.provider = String(options.provider);
  const payload = Buffer.from(JSON.stringify(data)).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

function readSessionToken(token, secret) {
  try {
    if (!token || !secret) return null;
    const [payload, signature] = token.split(".");
    if (!payload || !signature) return null;
    const expected = Buffer.from(sign(payload, secret));
    const actual = Buffer.from(signature);
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!Number.isFinite(session.exp) || session.exp <= Date.now()) return null;
    return session;
  } catch {
    return null;
  }
}

function verifySessionToken(token, secret) {
  return Boolean(readSessionToken(token, secret));
}

function sign(payload, secret) {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}


module.exports = {
  createPasswordHash,
  verifyPassword,
  issueSessionToken,
  readSessionToken,
  verifySessionToken,
  SESSION_TTL_MS
};
