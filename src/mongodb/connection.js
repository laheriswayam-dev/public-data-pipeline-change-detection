const path = require('node:path');
const dotenv = require('dotenv');
const mongoose = require('mongoose');

// Load local .env safely if present (never logs secrets or fails when absent)
dotenv.config({ path: path.resolve(__dirname, '..', '..', '.env'), quiet: true });

const DEFAULT_LOCAL_URI = 'mongodb://127.0.0.1:27017/dataguard_raw';
const DEFAULT_CONNECT_TIMEOUT_MS = 6000;

const READY_STATE_LABELS = {
  0: 'disconnected',
  1: 'connected',
  2: 'connecting',
  3: 'disconnecting'
};

let inFlightConnectPromise = null;
let lastErrorMessage = null;
let lastCheckedAt = null;
let activeUriSource = null;

function sanitizeErrorMessage(err) {
  const raw = err && err.message ? String(err.message) : String(err || 'Unknown MongoDB connection error');
  return raw
    .replace(/mongodb(?:\+srv)?:\/\/[^\s'"]+/gi, '[REDACTED_MONGODB_URI]')
    .replace(/([?&](?:password|pwd|authSource)=)[^&\s]+/gi, '$1[REDACTED]');
}

function safeEncodeCredentialPart(part) {
  let decoded = part;
  try {
    decoded = decodeURIComponent(part);
  } catch {
    decoded = part;
  }
  return encodeURIComponent(decoded);
}

function normalizeMongoUriCredentials(rawUri) {
  const uri = String(rawUri || '').trim();
  const schemeMatch = uri.match(/^(mongodb(?:\+srv)?:\/\/)(.+)$/i);
  if (!schemeMatch) return uri;

  const scheme = schemeMatch[1];
  const rest = schemeMatch[2];
  // Match userinfo up to the @ immediately preceding host (handles @, /, ?, #, : inside passwords)
  const parts = rest.match(/^(.+)@([^/?#]+)([/?#].*)?$/);
  if (!parts) return uri;

  const userInfo = parts[1];
  const hostPart = parts[2];
  const pathAndQuery = parts[3] || '';
  const colonIdx = userInfo.indexOf(':');

  if (colonIdx === -1) {
    return `${scheme}${safeEncodeCredentialPart(userInfo)}@${hostPart}${pathAndQuery}`;
  }

  const rawUser = userInfo.slice(0, colonIdx);
  const rawPass = userInfo.slice(colonIdx + 1);
  const encUser = safeEncodeCredentialPart(rawUser);
  const encPass = safeEncodeCredentialPart(rawPass);

  return `${scheme}${encUser}:${encPass}@${hostPart}${pathAndQuery}`;
}

function hasUnfilledPasswordPlaceholder(rawUri) {
  return /<PASSWORD>|<USERNAME>|<CLUSTER_HOST>/i.test(String(rawUri || ''));
}

function parseSafeTargetInfo(uri) {
  try {
    const normalized = normalizeMongoUriCredentials(uri);
    const u = new URL(normalized);
    const dbName = (u.pathname || '/dataguard_raw').replace(/^\//, '') || 'dataguard_raw';
    const isLocal = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    const targetLabel = isLocal
      ? `${u.hostname}:${u.port || '27017'}`
      : u.hostname;
    return { databaseName: dbName, targetLabel, isLocal };
  } catch {
    return { databaseName: 'dataguard_raw', targetLabel: 'Configured MongoDB Target', isLocal: false };
  }
}

function getConfiguredUri(overrideUri) {
  if (overrideUri) return { uri: overrideUri, source: 'override' };
  if (process.env.MONGODB_URI && process.env.MONGODB_URI.trim()) {
    return { uri: process.env.MONGODB_URI.trim(), source: 'env' };
  }
  return { uri: DEFAULT_LOCAL_URI, source: 'default_local' };
}

function isMongoConnected() {
  return mongoose.connection.readyState === 1;
}

function getMongoStatus() {
  const { uri, source } = getConfiguredUri();
  const safe = parseSafeTargetInfo(uri);
  const readyState = mongoose.connection.readyState;
  const connected = readyState === 1;
  const placeholderUnfilled = hasUnfilledPasswordPlaceholder(uri);

  return {
    connected,
    ready_state: readyState,
    state: READY_STATE_LABELS[readyState] || 'disconnected',
    database_name: connected && mongoose.connection.name ? mongoose.connection.name : safe.databaseName,
    target: safe.targetLabel,
    uri_source: activeUriSource || source,
    env_configured: Boolean(process.env.MONGODB_URI && process.env.MONGODB_URI.trim()),
    last_error: connected ? null : (placeholderUnfilled ? 'Replace <PASSWORD> placeholder in local .env with your MongoDB Atlas password.' : lastErrorMessage),
    checked_at: lastCheckedAt,
    setup_hint: connected
      ? null
      : (placeholderUnfilled
          ? 'Open the local .env file and replace <PASSWORD> with your MongoDB Atlas database user password, then restart DataGuard. SQLite continues running normally.'
          : 'Verify MongoDB Atlas credentials and Network Access IP allowlist (or local MongoDB on 127.0.0.1:27017). SQLite continues running normally.')
  };
}

async function connectMongo(options = {}) {
  const { uri: overrideUri = null, timeoutMs = DEFAULT_CONNECT_TIMEOUT_MS } = options;

  // Reuse active connection unless explicitly switching to an isolated override URI
  if (!overrideUri && mongoose.connection.readyState === 1) {
    lastCheckedAt = new Date().toISOString();
    return { connected: true, status: getMongoStatus() };
  }

  // Prevent duplicate concurrent connect calls
  if (!overrideUri && inFlightConnectPromise) {
    return inFlightConnectPromise;
  }

  const { uri: rawUri, source } = getConfiguredUri(overrideUri);
  activeUriSource = source;

  if (hasUnfilledPasswordPlaceholder(rawUri)) {
    lastErrorMessage = 'Replace <PASSWORD> placeholder in local .env with your MongoDB Atlas password.';
    lastCheckedAt = new Date().toISOString();
    return { connected: false, error: lastErrorMessage, status: getMongoStatus() };
  }

  const normalizedUri = normalizeMongoUriCredentials(rawUri);

  const attempt = (async () => {
    lastCheckedAt = new Date().toISOString();
    try {
      if (overrideUri && mongoose.connection.readyState !== 0) {
        await mongoose.disconnect();
      }
      await mongoose.connect(normalizedUri, {
        serverSelectionTimeoutMS: timeoutMs,
        connectTimeoutMS: timeoutMs,
        socketTimeoutMS: 15000,
        maxPoolSize: 10,
        autoIndex: true
      });
      lastErrorMessage = null;
      lastCheckedAt = new Date().toISOString();
      return { connected: true, status: getMongoStatus() };
    } catch (err) {
      lastErrorMessage = sanitizeErrorMessage(err);
      lastCheckedAt = new Date().toISOString();
      return { connected: false, error: lastErrorMessage, status: getMongoStatus() };
    } finally {
      inFlightConnectPromise = null;
    }
  })();

  if (!overrideUri) {
    inFlightConnectPromise = attempt;
  }
  return attempt;
}

async function disconnectMongo() {
  inFlightConnectPromise = null;
  if (mongoose.connection.readyState !== 0) {
    try {
      await mongoose.disconnect();
    } catch {
      // Ignore disconnect errors on shutdown
    }
  }
  lastCheckedAt = new Date().toISOString();
}

module.exports = {
  DEFAULT_LOCAL_URI,
  connectMongo,
  disconnectMongo,
  getMongoStatus,
  isMongoConnected,
  sanitizeErrorMessage,
  normalizeMongoUriCredentials,
  hasUnfilledPasswordPlaceholder
};
