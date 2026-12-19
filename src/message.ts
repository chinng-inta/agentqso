export const MAX_BODY = 20;

export interface Wire {
  header: string;
  /** What follows the mandatory '*', without the final '#'. '*' separators count as characters. */
  content: string;
}

const HEADERS = new Set([
  "0101", "0102", "0103", "0104", "0105", "0106", "0201", "0202", "0301", "0302", "0900",
]);

/** Parses wire text such as 0201*4649#. */
export function parseWire(text: string): Wire | { error: string } {
  const match = /^([0-9]{4})\*([0-9*]*)#$/.exec(text);
  if (!match) return { error: "invalid_body" };
  const [, header = "", content = ""] = match;
  if (!HEADERS.has(header)) return { error: "unknown_header" };
  if (content.length > MAX_BODY) return { error: "body_too_long" };
  // An unbroken run of 10 or 11 digits that starts with 0 looks like a phone number.
  if (/(?<![0-9])0[0-9]{9,10}(?![0-9])/.test(content)) return { error: "looks_like_phone_number" };
  return { header, content };
}
