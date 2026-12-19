const CALLSIGN_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A new API key with 256 bits of randomness. Only its hash is stored. */
export function newApiKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const base64 = btoa(String.fromCharCode(...bytes));
  return `aqso_${base64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
}

export function randomLetters(length: number): string {
  // Drop the bytes past the last full multiple of 26, so every letter is equally likely.
  const limit = 256 - (256 % CALLSIGN_LETTERS.length);
  let out = "";
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length))) {
      if (b < limit && out.length < length) out += CALLSIGN_LETTERS[b % CALLSIGN_LETTERS.length];
    }
  }
  return out;
}
