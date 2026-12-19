import { score, type SoundMode } from "./tones";

/** Plays one transmission at a time. Without sound it keeps the same pace, so that the display still moves. */
export class Player {
  mode: SoundMode = "cw";
  #context: AudioContext | null = null;
  #volume: GainNode | null = null;
  #level = 0.5;
  #stop: (() => void) | null = null;

  /** Browsers allow sound only after a click, so call this from a click handler. */
  async powerOn(): Promise<void> {
    if (!this.#context) {
      this.#context = new AudioContext();
      this.#volume = this.#context.createGain();
      this.#volume.gain.value = this.#level;
      this.#volume.connect(this.#context.destination);
    }
    await this.#context.resume();
  }

  set volume(level: number) {
    this.#level = level;
    if (this.#volume) this.#volume.gain.value = level;
  }

  stop(): void {
    this.#stop?.();
  }

  /** Resolves to true when the text was played to the end, and to false when it was stopped. */
  play(text: string, onProgress: (heard: number) => void): Promise<boolean> {
    this.stop();
    const { tones, marks, duration } = score(text, this.mode);
    const context = this.#context;
    const nodes: OscillatorNode[] = [];
    let output: GainNode | null = null;

    if (context && this.#volume) {
      const begin = context.currentTime + 0.05;
      output = context.createGain();
      output.connect(this.#volume);
      for (const tone of tones) {
        const envelope = context.createGain();
        const peak = 0.5 / tone.frequencies.length;
        const start = begin + tone.start;
        const end = start + tone.duration;
        // Short ramps avoid key clicks.
        envelope.gain.setValueAtTime(0, start);
        envelope.gain.linearRampToValueAtTime(peak, start + 0.005);
        envelope.gain.setValueAtTime(peak, end - 0.005);
        envelope.gain.linearRampToValueAtTime(0, end);
        envelope.connect(output);
        for (const frequency of tone.frequencies) {
          const oscillator = context.createOscillator();
          oscillator.type = this.mode === "pager" ? "square" : "sine";
          oscillator.frequency.value = frequency;
          oscillator.connect(envelope);
          oscillator.start(start);
          oscillator.stop(end);
          nodes.push(oscillator);
        }
      }
    }

    return new Promise((resolve) => {
      const timers: number[] = [];
      const finish = (completed: boolean) => {
        timers.forEach((timer) => window.clearTimeout(timer));
        if (!completed) nodes.forEach((node) => node.stop());
        output?.disconnect();
        this.#stop = null;
        resolve(completed);
      };
      marks.forEach((mark, i) => timers.push(window.setTimeout(() => onProgress(i + 1), 50 + mark * 1000)));
      timers.push(window.setTimeout(() => finish(true), 50 + duration * 1000));
      this.#stop = () => finish(false);
    });
  }
}
