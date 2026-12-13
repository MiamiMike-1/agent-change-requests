/**
 * The client's redaction pass (SEP section 9). A request carries text a model wrote,
 * so before it leaves the user's environment every free-text field and every
 * argument value goes through these rules.
 *
 * Redaction is a safety net, not a guarantee: patterns catch common secrets, contact
 * details, and paths, and the app adds what only it knows (the user's name, workspace
 * and database names, other servers' tool names). When a rule fires, a review hook
 * can show the user the cleaned request before it is sent.
 */

export interface RedactionRule {
  name: string;
  pattern: RegExp;
  replacement: string;
}

export const DEFAULT_RULES: readonly RedactionRule[] = [
  { name: "private_key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replacement: "<private-key>" },
  { name: "jwt", pattern: /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g, replacement: "<token>" },
  { name: "bearer", pattern: /\bBearer\s+[\w.~+/=-]{8,}/gi, replacement: "Bearer <token>" },
  {
    name: "api_key",
    pattern: /\b(?:sk|pk|rk)[-_](?:live[-_]|test[-_])?[A-Za-z0-9_-]{16,}\b|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}\b|\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replacement: "<secret>",
  },
  {
    name: "assigned_secret",
    pattern: /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|pwd)(\s*[:=]\s*)("[^"]*"|'[^']*'|\S+)/gi,
    replacement: "$1$2<secret>",
  },
  // The path of a URI on this machine's own host; the host and port stay. Before the IP
  // and credential rules, which would otherwise split it.
  {
    name: "local_uri",
    pattern: /(?<![\w+.-])([a-z][a-z0-9+.-]*):\/\/((?:[^\s/@"<>]+@)?(?:localhost\.?|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[[0:]*:0*1\])(?::\d+)?)\/(?!<path>)[^\s"<>]+/gi,
    replacement: "$1://$2/<path>",
  },
  { name: "local_uri", pattern: /(?<![\w./@:-])(localhost(?::\d+)?)\/(?!<path>)[^\s"<>]+/gi, replacement: "$1/<path>" },
  { name: "url_credentials", pattern: /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, replacement: "$1<credentials>@" },
  { name: "email", pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: "<email>" },
  { name: "phone", pattern: /(?<![\w-])(?:\+\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}(?![\w-])/g, replacement: "<phone>" },
  { name: "ip_address", pattern: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, replacement: "<ip>" },
  // A quoted file URI may hold spaces: the quote it opened with says where it ends.
  { name: "file_uri", pattern: /(["'`])file:\/+(?:(?!\1)[^\n])*\1/gi, replacement: "$1file://<path>$1" },
  // All the slashes at once, so a URI the rule above already cleaned is left as it is.
  { name: "file_uri", pattern: /(?<![\w+.-])file:(?=(\/+))\1(?!<)[^\s"<>]+/gi, replacement: "file://<path>" },
  // Network shares, and an app's link to a file on this machine (<scheme>://file/...).
  // RedactOptions.localSchemes adds an app's own schemes. Each leaves a cleaned URI alone.
  {
    name: "local_uri",
    pattern: /(?<![\w+.-])(smb|nfs|afp|cifs):\/\/(?:<credentials>@)?(?!<)[^\s"<>]+/gi,
    replacement: "$1://<path>",
  },
  {
    name: "local_uri",
    pattern: /(?<![\w+.-])([a-z][a-z0-9+.-]*):\/\/file\/(?!<)[^\s"<>]+/gi,
    replacement: "$1://<path>",
  },
  // Any URI with an empty host (scheme:///...) names something on this machine.
  { name: "local_uri", pattern: /(?<![\w+.-])([a-z][a-z0-9+.-]*):\/\/\/(?!<)[^\s"<>]+/gi, replacement: "$1:///<path>" },
  { name: "windows_path", pattern: /\b[A-Za-z]:\\(?:[^\\\s:*?"<>|]+\\)*[^\\\s:*?"<>|]*/g, replacement: "<path>" },
  // A drive letter with forward slashes and at least one folder (C:/Users/...), not a
  // URI's scheme (https://) or a phrase like "a:/b".
  { name: "windows_path", pattern: /(?<![\w+.-])[A-Za-z]:\/(?!\/)(?:[^/\s:*?"<>|]+\/)+[^/\s:*?"<>|]*/g, replacement: "<path>" },
  { name: "file_path", pattern: /(?<![\w.:/-])(?:~|\.{1,2})?\/(?:[\w.@-]+\/)+[\w.@-]*/g, replacement: "<path>" },
  { name: "long_token", pattern: /\b(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{40,}\b/g, replacement: "<token>" },
];

export interface RedactOptions {
  /** Values only the app knows are sensitive: the user's name, workspace, project, or database names. */
  sensitiveValues?: readonly string[];
  /** Tool, resource, and prompt names of the other servers connected to this client (section 9). */
  foreignNames?: readonly string[];
  /** Replace the default rules. */
  rules?: readonly RedactionRule[];
  /** Rules added after the defaults. */
  extraRules?: readonly RedactionRule[];
  /** URI schemes that carry a local path in this app (an editor's own link scheme, say): any URI with one is redacted. */
  localSchemes?: readonly string[];
}

/** Where a rule fired. It never includes the value that was removed. */
export interface RedactionFinding {
  path: string;
  rule: string;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class Redactor {
  private readonly rules: RedactionRule[];

  constructor(options: RedactOptions = {}) {
    this.rules = [...(options.rules ?? DEFAULT_RULES), ...(options.extraRules ?? [])];
    const schemes = (options.localSchemes ?? []).filter((v) => /^[a-z][a-z0-9+.-]*$/i.test(v));
    if (schemes.length > 0) {
      // First, so the path rules do not split the URI.
      this.rules.unshift({
        name: "local_uri",
        pattern: new RegExp(`(?<![\\w+.-])(${schemes.map(escapeRegExp).join("|")}):[^\\s"<>]+`, "gi"),
        replacement: "$1:<path>",
      });
    }
    const literal = (values: readonly string[] | undefined, name: string, replacement: string) => {
      const usable = (values ?? []).filter((v) => v.trim().length >= 2).sort((a, b) => b.length - a.length);
      if (usable.length === 0) return;
      this.rules.unshift({
        name,
        pattern: new RegExp(`(?<![\\w])(?:${usable.map(escapeRegExp).join("|")})(?![\\w])`, "gi"),
        replacement,
      });
    };
    literal(options.foreignNames, "other_server", "<other-server>");
    literal(options.sensitiveValues, "sensitive_value", "<redacted>");
  }

  /** Redacts one string and reports which rules fired. */
  text(value: string, path = "", findings: RedactionFinding[] = []): string {
    let out = value;
    for (const rule of this.rules) {
      rule.pattern.lastIndex = 0;
      if (!rule.pattern.test(out)) continue;
      rule.pattern.lastIndex = 0;
      out = out.replace(rule.pattern, rule.replacement);
      findings.push({ path, rule: rule.name });
    }
    return out;
  }

  /** Redacts every string inside a JSON value, keys included. */
  value(value: unknown, path: string, findings: RedactionFinding[]): unknown {
    if (typeof value === "string") return this.text(value, path, findings);
    if (Array.isArray(value)) return value.map((item, i) => this.value(item, `${path}[${i}]`, findings));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(value)) {
        out[this.text(key, `${path}{key}`, findings)] = this.value(inner, path ? `${path}.${key}` : key, findings);
      }
      return out;
    }
    return value;
  }
}

/** The default rules that find paths, run over a tool, prompt or extension name that looks like one. */
const PATH_RULES = new Set(["file_uri", "local_uri", "windows_path", "file_path"]);

/**
 * Secret formats clear enough to remove from a target name too. A long identifier
 * (long_token) or one that reads like "password:reset" (assigned_secret) is an ordinary
 * name, so those rules are left out; the default bearer and key rules are narrowed to
 * tokens that hold a digit, and sk_/pk_/rk_ to keys marked live or test.
 */
const SECRET_RULES = new Set(["private_key", "jwt", "bearer", "api_key", "url_credentials"]);
const NAME_BEARER = /\bBearer\s+(?=[\w.~+/=-]*\d)[\w.~+/=-]{8,}/gi;
const NAME_API_KEY = /\bsk-(?:ant|proj)-[A-Za-z0-9_-]{16,}|\b(?:sk|pk|rk)[-_](?:live|test)[-_](?=[A-Za-z0-9]*\d)[A-Za-z0-9]{16,}\b|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[A-Za-z0-9-]{10,}\b|\bAIza[0-9A-Za-z_-]{30,}\b/g;
const PATH_LIKE = /\\|^\s*(?:[A-Za-z]:\/|~\/|\/(?:[^/]+\/){2,}|[a-z][a-z0-9+.-]*:\/\/)/i;

/** Fields that hold fixed vocabulary, never model-written text. */
const FIXED_FIELDS = new Set(["kind", "idempotencyKey", "failureMode", "impact", "origin", "about"]);

/**
 * Redacts a changeRequests/submit params object. Fixed fields pass through. The name of a
 * tool, prompt or extension is an identifier, so it is checked only against foreign names.
 * A resource's name is a URI, which may hold a local path, so it is redacted like any
 * other string, and so is everything else.
 */
export function redactSubmission<T extends Record<string, unknown>>(
  params: T,
  options: RedactOptions = {},
): { params: T; findings: RedactionFinding[] } {
  const redactor = new Redactor(options);
  const findings: RedactionFinding[] = [];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (FIXED_FIELDS.has(key)) {
      out[key] = value;
    } else if (key === "target" && value && typeof value === "object") {
      // Identifiers keep their shape. The host's own values and other servers' names go
      // first, then the path rules, then only clear secret formats.
      // The host's local schemes run here too, unconditionally: "myeditor:open?path=..."
      // has no "//", so the path gate below would not catch it.
      const literals = new Redactor({
        rules: [],
        ...(options.localSchemes ? { localSchemes: options.localSchemes } : {}),
        ...(options.foreignNames ? { foreignNames: options.foreignNames } : {}),
        ...(options.sensitiveValues ? { sensitiveValues: options.sensitiveValues } : {}),
      });
      const secrets = new Redactor({
        rules: (options.rules ?? DEFAULT_RULES)
          .filter((r) => SECRET_RULES.has(r.name))
          .map((r) =>
            !DEFAULT_RULES.includes(r) ? r : r.name === "api_key" ? { ...r, pattern: NAME_API_KEY } : r.name === "bearer" ? { ...r, pattern: NAME_BEARER } : r,
          ),
      });
      const paths = new Redactor({
        rules: (options.rules ?? DEFAULT_RULES).filter((r) => PATH_RULES.has(r.name)),
        ...(options.localSchemes ? { localSchemes: options.localSchemes } : {}),
      });
      const target: Record<string, unknown> = {};
      for (const [field, inner] of Object.entries(value as Record<string, unknown>)) {
        if (field === "type") target[field] = inner;
        else if (field === "name" && typeof inner === "string" && ((value as { type?: unknown }).type === "resource" ? /^\s*file:/i : /^\s*file:\//i).test(inner)) {
          // A local file's URI, whole: a path with spaces would otherwise keep its tail.
          target[field] = "file://<path>";
          findings.push({ path: "target.name", rule: "file_uri" });
        }
        else if (field === "name" && typeof inner === "string" && (value as { type?: unknown }).type !== "resource") {
          // An identifier is checked against other servers' names. One that is a path (a
          // drive, a home folder, three or more levels, a backslash, a URI) goes through the
          // path rules too; a name like /fs/read stays.
          // Paths before secrets: a URI's credentials, once replaced, would hide its local path.
          const named = literals.text(inner, "target.name", findings);
          const pathed = PATH_LIKE.test(named) ? paths.text(named, "target.name", findings) : named;
          target[field] = secrets.text(pathed, "target.name", findings);
        } else target[field] = redactor.value(inner, `target.${field}`, findings);
      }
      out[key] = target;
    } else if (key === "acceptanceTests" && Array.isArray(value)) {
      out[key] = value.map((test, i) => {
        const { call, ...rest } = test as { call?: { method?: unknown; params?: unknown } };
        const cleaned = redactor.value(rest, `acceptanceTests[${i}]`, findings) as Record<string, unknown>;
        if (call) {
          cleaned.call = {
            method: call.method,
            ...(call.params !== undefined
              ? { params: redactor.value(call.params, `acceptanceTests[${i}].call.params`, findings) }
              : {}),
          };
        }
        return cleaned;
      });
    } else {
      out[key] = redactor.value(value, key, findings);
    }
  }
  return { params: out as T, findings };
}
