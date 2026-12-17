// Generated from packages/agent-core/redact.mjs in Trunks820/grow. Run npm run sync.
/**
 * Redaction engine for grow-loop.
 * Enforces Zero-Secret-Echo red line across events.jsonl, result.json,
 * lessons.md, and generated evidence packs.
 */

// Names whose value is a secret, written as key: value or key=value.
const SECRET_KEYS = 'api[_-]?key|app[_-]?secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key|token|secret|password|passwd|cookie|authorization';
// For committed text: any name with one of these words in it, such as AWS_SECRET_ACCESS_KEY or db_password.
// For committed text: any name with one of these words in it, such as AWS_SECRET_ACCESS_KEY, db_password or 数据库密码配置.
const SECRET_LINE = /[\p{L}\p{N}_.-]*(?:key|token|secret|passw(?:or)?d|pwd|credential|cookie|authorization|密码|口令|密钥|令牌)[\p{L}\p{N}_.-]*["']?\s*[:=：]/iu;

// Where a quoted value starting at `from` closes: a backslash escapes the next character, and '' stays
// inside a '-quoted value. -1 when it does not close in this text.
function closingQuote(text, from, quote) {
  for (let index = from; index < text.length; index++) {
    if (text[index] === '\\') index++;
    else if (text[index] === quote && quote === "'" && text[index + 1] === "'") index++;
    else if (text[index] === quote) return index;
  }
  return -1;
}

// The quote of a value that this text opens after a : or = and leaves open, checking every assignment on it.
function openQuote(text) {
  const start = /[:=：]\s*(["'])/g;
  let match;
  while ((match = start.exec(text))) {
    const end = closingQuote(text, match.index + match[0].length, match[1]);
    if (end === -1) return match[1];
    start.lastIndex = end + 1;
  }
  return null;
}

/**
 * Text that is committed to Git (lesson cards) is masked by line on top of the patterns: after a
 * secret-like name and its : or =, the rest of the line goes, and so do the following lines of a quoted
 * value that the line leaves open. The value's own format does not matter.
 */
export function maskSecretLines(text) {
  if (typeof text !== 'string' || !text) return text;
  const out = [];
  let open = null;
  for (const line of text.split('\n')) {
    if (open) {
      out.push('[REDACTED:SECRET]');
      const end = closingQuote(line, 0, open);
      if (end !== -1) open = openQuote(line.slice(end + 1));
      continue;
    }
    const match = line.match(SECRET_LINE);
    if (!match) {
      out.push(line);
      continue;
    }
    const head = line.slice(0, match.index + match[0].length);
    open = openQuote(line.slice(match.index));
    out.push(`${head} [REDACTED:SECRET]`);
  }
  return out.join('\n');
}

const BUILTIN_PATTERNS = [
  // PEM private key blocks, also when their line breaks are written as \n
  { name: 'private_key_block', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replace: '[REDACTED:PRIVATE_KEY]' },
  // JWT tokens
  { name: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replace: '[REDACTED:JWT]' },
  // Bearer tokens (skip already-redacted placeholders)
  { name: 'bearer', regex: /\b(Bearer\s+)(?!\[REDACTED:[A-Z0-9_]+\])[A-Za-z0-9._~+/=-]{12,}/gi, replace: '$1[REDACTED:TOKEN]' },
  // Common provider API key prefixes
  { name: 'provider_key', regex: /\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/g, replace: '[REDACTED:API_KEY]' },
  // Quoted key-value secrets: the whole quoted value, with spaces, the other quote and escaped quotes
  {
    name: 'kv_secret_double_quoted',
    regex: new RegExp(`(["']?(?:${SECRET_KEYS})["']?\\s*[:=]\\s*")(?!\\[REDACTED:[A-Z0-9_]+\\]")((?:\\\\.|[^"\\\\\\r\\n])+)"`, 'gi'),
    replace: '$1[REDACTED:SECRET]"'
  },
  {
    name: 'kv_secret_single_quoted',
    regex: new RegExp(`(["']?(?:${SECRET_KEYS})["']?\\s*[:=]\\s*')(?!\\[REDACTED:[A-Z0-9_]+\\]')((?:\\\\.|[^'\\\\\\r\\n])+)'`, 'gi'),
    replace: "$1[REDACTED:SECRET]'"
  },
  // Key-value secrets in logs/URLs/headers (skip already-redacted placeholders)
  {
    name: 'kv_secret',
    regex: new RegExp(`(["']?(?:${SECRET_KEYS})["']?\\s*[:=]\\s*["']?)(?!\\[REDACTED:[A-Z0-9_]+\\])([^\\s"',;}{]{4,})(["']?)`, 'gi'),
    replace: '$1[REDACTED:SECRET]$3'
  },
  // Private / intranet IPv4 addresses (RFC1918)
  {
    name: 'intranet_ip',
    regex: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})\b/g,
    replace: '[REDACTED:INTRANET_IP]'
  },
  // Credentials embedded in URLs (http/https/postgres/mysql/redis/mongodb/etc.)
  {
    name: 'url_creds',
    regex: /\b([a-z][a-z0-9+.-]*:\/\/)(?!\[REDACTED:[A-Z0-9_]+\])([^:\s/@]+):(?!\[REDACTED:[A-Z0-9_]+\])([^@\s/]+)@/gi,
    replace: '$1[REDACTED:USER]:[REDACTED:PASS]@'
  }
];

const redactorCache = new Map();

function createRedactor(extraPatterns = []) {
  const compiled = [...BUILTIN_PATTERNS];
  for (const raw of extraPatterns || []) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    try {
      compiled.push({
        name: 'custom',
        regex: new RegExp(raw, 'gi'),
        replace: '[REDACTED:INTERNAL]'
      });
    } catch {
      // Ignore malformed user regex rather than crashing the state machine
    }
  }

  function redactString(input) {
    if (typeof input !== 'string' || !input) return input;
    let out = input;
    for (let i = 0; i < compiled.length; i++) {
      const rule = compiled[i];
      out = out.replace(rule.regex, rule.replace);
    }
    return out;
  }

  function redactValue(value) {
    if (typeof value === 'string') return redactString(value);
    if (Array.isArray(value)) return value.map(redactValue);
    if (value && typeof value === 'object') {
      const copy = {};
      for (const [k, v] of Object.entries(value)) {
        if (/^(?:api[_-]?key|app[_-]?secret|password|passwd|token|cookie|authorization|secret)$/i.test(k)) {
          copy[k] = '[REDACTED:SECRET]';
        } else {
          copy[k] = redactValue(v);
        }
      }
      return copy;
    }
    return value;
  }

  function scanString(input) {
    if (typeof input !== 'string' || !input) return [];
    const hits = [];
    for (let i = 0; i < compiled.length; i++) {
      const rule = compiled[i];
      rule.regex.lastIndex = 0;
      const matches = input.match(rule.regex);
      if (matches && matches.length > 0) {
        hits.push({ rule: rule.name, count: matches.length });
      }
    }
    return hits;
  }

  return { redactString, redactValue, scanString };
}

export const defaultRedactor = createRedactor();

/**
 * Compile optional user-provided extra redaction regex patterns from config.
 * Cached by pattern list to avoid recompiling identical regex sets across events.
 * @param {string[]} extraPatterns
 */
export function buildRedactor(extraPatterns = []) {
  if (!extraPatterns || !extraPatterns.length) return defaultRedactor;
  const key = JSON.stringify(extraPatterns);
  let cached = redactorCache.get(key);
  if (cached) return cached;
  cached = createRedactor(extraPatterns);
  if (redactorCache.size >= 64) redactorCache.delete(redactorCache.keys().next().value);
  redactorCache.set(key, cached);
  return cached;
}
