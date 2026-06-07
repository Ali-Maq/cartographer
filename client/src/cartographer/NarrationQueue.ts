// FIFO narration player.
// --------------------------------------------------------------------------
// The NARRATOR client writes change_event.audioUrl (an MP3, typically a data:
// URL or an http URL). As those rows arrive we want to *play them in order*,
// one at a time, without overlapping. Browsers block autoplay until the user
// interacts, so we expose unlock() to be wired to the first click/keypress.

export class NarrationQueue {
  private queue: string[] = [];
  private seen = new Set<string>(); // dedupe by changeEventId
  private current: HTMLAudioElement | null = null;
  private playing = false;
  private unlocked = false;
  private muted = false;
  private onState?: (s: { playing: boolean; pending: number; unlocked: boolean }) => void;

  constructor(opts?: {
    onState?: (s: { playing: boolean; pending: number; unlocked: boolean }) => void;
  }) {
    this.onState = opts?.onState;
  }

  /** Call from a user gesture (click/keydown) to satisfy autoplay policy. */
  unlock() {
    if (this.unlocked) return;
    this.unlocked = true;
    // Prime the audio pipeline with a silent element so subsequent .play() works.
    try {
      const a = new Audio();
      a.muted = true;
      void a.play().catch(() => {});
    } catch {
      /* ignore */
    }
    this.emit();
    this.pump();
  }

  setMuted(muted: boolean) {
    this.muted = muted;
    if (muted && this.current) {
      this.current.pause();
      this.current = null;
      this.playing = false;
      this.emit();
      this.pump();
    } else if (!muted) {
      this.pump();
    }
  }

  /**
   * Enqueue an audio clip for a given change event. id dedupes (the same row
   * may be delivered to onInsert and onUpdate). No-ops without a url.
   */
  enqueue(id: string, audioUrl: string | null | undefined) {
    if (!audioUrl) return;
    if (this.seen.has(id)) return;
    this.seen.add(id);
    this.queue.push(audioUrl);
    this.emit();
    this.pump();
  }

  /** Mark an event id as already handled (e.g. backlog at startup) without playing. */
  prime(id: string) {
    this.seen.add(id);
  }

  private pump() {
    if (this.playing || this.muted || !this.unlocked) return;
    const url = this.queue.shift();
    if (!url) return;

    this.playing = true;
    this.emit();

    const audio = new Audio(url);
    this.current = audio;
    audio.onended = () => this.finish();
    audio.onerror = () => this.finish();
    void audio.play().catch(() => this.finish());
  }

  private finish() {
    this.current = null;
    this.playing = false;
    this.emit();
    this.pump();
  }

  private emit() {
    this.onState?.({
      playing: this.playing,
      pending: this.queue.length,
      unlocked: this.unlocked,
    });
  }

  dispose() {
    if (this.current) {
      this.current.pause();
      this.current = null;
    }
    this.queue = [];
    this.playing = false;
  }
}
