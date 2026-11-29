/**
 * Recursively mask known secret patterns in a value.
 * Strings are masked in-place; objects/arrays are traversed.
 * Returns a new value to avoid mutation surprises.
 */
import { SECRET_PATTERNS } from "../config/secretPatterns.js";

export interface MaskOptions {
  /** Replacement text inserted for masked secrets. */
  replacement?: string;
}

const DEFAULT_REPLACEMENT = "<[redacted_secret]>";

/**
 * Recursively mask every known secret pattern in `value`.
 *
 * - Strings: replaced using all patterns from `SECRET_PATTERNS`.
 * - Objects/Arrays: traversed recursively, each leaf processed.
 * - Other types: returned unchanged.
 */
export function maskSecrets<T>(value: T, opts?: MaskOptions): T {
  const replacement = opts?.replacement ?? DEFAULT_REPLACEMENT;

  const maskString = (str: string): string => {
    let result = str;
    for (const { pattern, mask } of SECRET_PATTERNS) {
      pattern.lastIndex = 0;
      result = result.replace(pattern, (...args: unknown[]) =>
        mask(args as [string, ...string[]], replacement),
      );
    }
    return result;
  };

  const walk = (obj: unknown): unknown => {
    if (typeof obj === "string") return maskString(obj);
    if (obj === null || typeof obj !== "object") return obj;
    if (Array.isArray(obj)) return obj.map((item) => walk(item));

    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(obj as Record<string, unknown>)) {
      result[key] = walk(val);
    }
    return result;
  };

  return walk(value) as T;
}
