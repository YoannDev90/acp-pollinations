/**
 * Secret-detection patterns used by maskSecrets.
 *
 * Each entry provides a global RegExp and a mask function that preserves
 * non-secret context (key names, prefixes) while redacting the secret value.
 */
export interface SecretPattern {
  pattern: RegExp;
  mask: (match: [string, ...string[]], replacement: string) => string;
}

export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    // key/token/auth fields: token=abc..., "api_key": "abc...", POLLINATIONS_API_KEY=...
    pattern: /\b([A-Za-z0-9_]*(?:_authToken|auth(?:entication)?|api[_-]?key|token|secret|password|passwd|pwd))\b\s*[:=]\s*(["']?)([^\s"',;}{\]]+)/gi,
    mask: ([, key, quote], replacement) => `${key}=${quote ?? ""}${replacement}`,
  },
  {
    // OTP codes: OTP: 123456 / otp=123456
    pattern: /\bOTP\b\s*[:=]\s*([0-9]{6})/gi,
    mask: (_match, replacement) => `OTP: ${replacement}`,
  },
  {
    // OpenAI / Anthropic / Pollinations style keys: sk-..., sk-ant-..., sk_...
    pattern: /\bsk[_-][A-Za-z0-9_-]{20,}\b/g,
    mask: (_match, replacement) => replacement,
  },
  {
    // GitHub tokens
    pattern: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    mask: (_match, replacement) => replacement,
  },
  {
    // Bearer tokens
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/g,
    mask: (_match, replacement) => `Bearer ${replacement}`,
  },
];
