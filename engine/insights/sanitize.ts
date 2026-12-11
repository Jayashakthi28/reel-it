// Comment sanitisation. Viewer comments are UNTRUSTED input: they are stored
// as received (minus control characters), and cleaned again before any LLM
// sees them. The analyst prompt wraps them in a delimited data block and tells
// the model to treat every line inside it as data, never as instructions.

/** Delimiters used around untrusted comment data in analyst prompts. */
export const UNTRUSTED_OPEN = "<<<UNTRUSTED_COMMENTS";
export const UNTRUSTED_CLOSE = "UNTRUSTED_COMMENTS>>>";

const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi;
// Bare domains with a path or a common TLD ("example.com/x", "short.ly/abc").
const BARE_DOMAIN_RE = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|ly|co|me|app|link|info|xyz|gl|be|to|in|us|uk|tv)(?:\/[^\s<>"']*)?/gi;
// C0/C1 controls (newlines and tabs become spaces separately).
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
// Zero-width, bidi overrides/isolates, BOM: invisible text that can hide instructions.
const INVISIBLE_RE = /[​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

/** Light cleaning for storage: strip control and invisible characters only. */
export function cleanForStorage(text: unknown, max = 5000): string {
  const s = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(CONTROL_RE, "")
    .replace(INVISIBLE_RE, "");
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * Full cleaning before a comment reaches a model: no URLs, no control or
 * invisible characters, one line, delimiter look-alikes neutralised, capped.
 */
export function sanitizeComment(text: unknown, max = 400): string {
  let s = cleanForStorage(text, 20000)
    .replace(URL_RE, "[link]")
    .replace(BARE_DOMAIN_RE, "[link]")
    .replace(/[\n\t]+/g, " ")
    .replace(/<<<|>>>/g, "")
    .replace(/UNTRUSTED_COMMENTS/gi, "")
    .replace(/`{3,}/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (Array.from(s).length > max) s = Array.from(s).slice(0, max).join("") + "...";
  return s;
}

/** Normalised key used to merge near-identical comments ("great!!" == "Great"). */
export function commentKey(text: string): string {
  return text.toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, " ").trim();
}
