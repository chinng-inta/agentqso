// When each sound of a transmission starts and stops, without touching any audio API.

export type SoundMode = "cw" | "dtmf" | "pager";

export interface Tone {
  start: number;
  duration: number;
  frequencies: number[];
}

export interface Score {
  tones: Tone[];
  /** The time, in seconds, at which each character of the text is heard. */
  marks: number[];
  duration: number;
}

const MORSE: Record<string, string> = {
  "0": "-----",
  "1": ".----",
  "2": "..---",
  "3": "...--",
  "4": "....-",
  "5": ".....",
  "6": "-....",
  "7": "--...",
  "8": "---..",
  "9": "----.",
  // The radio signs with the same roles: BT separates, K hands over.
  "*": "-...-",
  "#": "-.-",
};
const CW_DOT = 0.05;
const CW_PITCH = 620;

const ROWS = [697, 770, 852, 941];
const COLUMNS = [1209, 1336, 1477];
const KEYS = "123456789*0#";

const PAGER_PITCH = 2730;

export function score(text: string, mode: SoundMode): Score {
  if (mode === "cw") return cw(text);
  if (mode === "dtmf") return dtmf(text);
  return pager(text);
}

function cw(text: string): Score {
  const tones: Tone[] = [];
  const marks: number[] = [];
  let t = 0;
  for (const char of text) {
    marks.push(t);
    for (const sign of MORSE[char] ?? "") {
      const duration = sign === "-" ? 3 * CW_DOT : CW_DOT;
      tones.push({ start: t, duration, frequencies: [CW_PITCH] });
      t += duration + CW_DOT;
    }
    t += 2 * CW_DOT; // together with the gap after the last sign: three dots between characters
  }
  return { tones, marks, duration: t };
}

function dtmf(text: string): Score {
  const tones: Tone[] = [];
  const marks: number[] = [];
  let t = 0;
  for (const char of text) {
    marks.push(t);
    const key = KEYS.indexOf(char);
    if (key >= 0) {
      tones.push({ start: t, duration: 0.11, frequencies: [ROWS[Math.floor(key / 3)]!, COLUMNS[key % 3]!] });
    }
    t += 0.18;
  }
  return { tones, marks, duration: t };
}

/** The pager rings first. Then the whole message is on the display at once. */
function pager(text: string): Score {
  const tones: Tone[] = [];
  let t = 0;
  for (let ring = 0; ring < 3; ring++) {
    for (let beep = 0; beep < 4; beep++) {
      tones.push({ start: t, duration: 0.06, frequencies: [PAGER_PITCH] });
      t += 0.11;
    }
    t += 0.28;
  }
  return { tones, marks: [...text].map(() => t), duration: t + 0.9 };
}
