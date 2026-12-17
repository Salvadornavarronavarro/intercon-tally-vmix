export type TallyState = 'IDLE' | 'PREVIEW' | 'PROGRAM';

export interface TallyVolumeConfig {
  previewVolume: number; // 0.0 to 1.0 (subtle beep)
  programVolume: number; // 0.0 to 1.0 (non-intrusive loop)
}

const DEFAULT_VOLUMES: TallyVolumeConfig = {
  // Boosted by +1.5 dB (linear factor 10^(1.5 / 20) ≈ 1.1885): 0.45 -> ~0.5348
  previewVolume: 0.5348,
  // Calibrated for lower-pitched 310Hz triangle PROGRAM tone (clear yet non-intrusive)
  programVolume: 0.28,
};

// Acoustic frequencies & timbre constants
const PREVIEW_FREQUENCY_HZ = 960;
const PROGRAM_FREQUENCY_HZ = 310; // Noticeably lower pitch (~1.5 octaves below Preview)
const PROGRAM_INITIAL_TONE_MS = 2000; // Exact 2-second steady tone on entering PROGRAM
const PROGRAM_REMINDER_INTERVAL_MS = 7000; // Recurring 4-beep pattern every 7 seconds

/**
 * WebTallySoundService (Web Platform Implementation)
 * Uses high-performance, zero-latency Web Audio API (OscillatorNode & GainNode)
 * to synthesize distinct preview chimes and broadcast PROGRAM tally cues:
 * - PREVIEW: 3 high-pitched sine pulses (960Hz)
 * - PROGRAM entry: 2-second steady lower-pitched triangle alert tone (310Hz)
 * - PROGRAM live reminder: 4 brief lower-pitched pulses ("pi pi pi pi", 310Hz triangle) every 7 seconds
 */
export class WebTallySoundService {
  private audioCtx: AudioContext | null = null;

  // Initial 2-second PROGRAM tone references
  private programOscillator: OscillatorNode | null = null;
  private programGainNode: GainNode | null = null;
  private programInitialTimeoutId: any = null;

  // Recurring 7-second PROGRAM 4-beep reminder references
  private programReminderIntervalId: any = null;
  private programPulseOscillator: OscillatorNode | null = null;
  private programPulseGainNode: GainNode | null = null;
  private programPulseTimeoutId: any = null;
  private programGeneration = 0;
  private isProgramActive = false;

  // Dedicated preview sequence references
  private previewOscillator: OscillatorNode | null = null;
  private previewGainNode: GainNode | null = null;
  private previewTimeoutId: any = null;
  private previewGeneration = 0;

  private currentState: TallyState = 'IDLE';

  private previewVolume = DEFAULT_VOLUMES.previewVolume;
  private programVolume = DEFAULT_VOLUMES.programVolume;

  private isAudioSessionReady = false;

  private getAudioContext(): AudioContext {
    if (!this.audioCtx) {
      const AudioContextClass =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.audioCtx = new AudioContextClass();
    }
    if (this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  /**
   * Initializes / unlocks the browser Web Audio context
   */
  async initAudioSession(): Promise<boolean> {
    try {
      const ctx = this.getAudioContext();
      if (ctx.state === 'suspended') {
        await ctx.resume().catch((err) => {
          console.warn('[WebTallySoundService] Note: AudioContext resume waiting for user interaction:', err);
        });
      }
      this.isAudioSessionReady = ctx.state === 'running';
      return this.isAudioSessionReady;
    } catch (error) {
      console.warn('[WebTallySoundService] Error initializing Web Audio Context:', error);
      return false;
    }
  }

  /**
   * Unlocks Web Audio API explicitly on direct user interaction (e.g. Enter Intercom button).
   * Fully satisfies iPadOS / iOS / macOS Safari autoplay policies by playing a 1-sample silent buffer.
   */
  async unlockAudioSession(): Promise<boolean> {
    try {
      const ctx = this.getAudioContext();
      if (ctx.state === 'suspended') {
        await ctx.resume().catch((err) => {
          console.warn('[WebTallySoundService] AudioContext resume failed:', err);
        });
      }
      try {
        const buffer = ctx.createBuffer(1, 1, 22050);
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(ctx.destination);
        source.start(0);
      } catch {}
      this.isAudioSessionReady = ctx.state === 'running';
      return this.isAudioSessionReady;
    } catch (error) {
      console.warn('[WebTallySoundService] Error unlocking audio session:', error);
      return false;
    }
  }

  /**
   * Synchronously stops and disconnects any active 4-beep PROGRAM reminder burst oscillator.
   */
  private stopProgramPulseSync(): void {
    if (this.programPulseTimeoutId) {
      clearTimeout(this.programPulseTimeoutId);
      this.programPulseTimeoutId = null;
    }

    const osc = this.programPulseOscillator;
    const gain = this.programPulseGainNode;
    this.programPulseOscillator = null;
    this.programPulseGainNode = null;

    if (osc || gain) {
      try {
        const now = this.audioCtx ? this.audioCtx.currentTime : 0;
        if (gain) {
          try {
            gain.gain.cancelScheduledValues(now);
            gain.gain.setValueAtTime(0.0001, now);
          } catch {}
          try {
            gain.disconnect();
          } catch {}
        }
        if (osc) {
          try {
            osc.stop(now);
          } catch {
            try { osc.stop(); } catch {}
          }
          try {
            osc.disconnect();
          } catch {}
        }
      } catch {}
    }
  }

  /**
   * Synchronously cancels all PROGRAM timers (2-second tone timeout, 7-second interval,
   * and reminder pulse timeout) and immediately stops all active PROGRAM oscillators.
   */
  private clearProgramTimersAndAudio(): void {
    this.isProgramActive = false;
    this.programGeneration++;

    if (this.programInitialTimeoutId) {
      clearTimeout(this.programInitialTimeoutId);
      this.programInitialTimeoutId = null;
    }

    if (this.programReminderIntervalId) {
      clearInterval(this.programReminderIntervalId);
      this.programReminderIntervalId = null;
    }

    this.stopProgramPulseSync();

    const osc = this.programOscillator;
    const gain = this.programGainNode;
    this.programOscillator = null;
    this.programGainNode = null;

    if (osc || gain) {
      try {
        const now = this.audioCtx ? this.audioCtx.currentTime : 0;
        if (gain) {
          try {
            gain.gain.cancelScheduledValues(now);
            gain.gain.setValueAtTime(0.0001, now);
          } catch {}
          try {
            gain.disconnect();
          } catch {}
        }
        if (osc) {
          try {
            osc.stop(now);
          } catch {
            try { osc.stop(); } catch {}
          }
          try {
            osc.disconnect();
          } catch {}
        }
      } catch {}
    }

    if (this.currentState === 'PROGRAM') {
      this.currentState = 'IDLE';
    }
  }

  /**
   * Synchronously cancels any active PREVIEW sequence and stops its oscillator immediately.
   */
  private stopPreviewToneSync(): void {
    this.previewGeneration++;

    if (this.previewTimeoutId) {
      clearTimeout(this.previewTimeoutId);
      this.previewTimeoutId = null;
    }

    const osc = this.previewOscillator;
    const gain = this.previewGainNode;
    this.previewOscillator = null;
    this.previewGainNode = null;

    if (osc || gain) {
      try {
        const now = this.audioCtx ? this.audioCtx.currentTime : 0;
        if (gain) {
          try {
            gain.gain.cancelScheduledValues(now);
            gain.gain.setValueAtTime(0.0001, now);
          } catch {}
          try {
            gain.disconnect();
          } catch {}
        }
        if (osc) {
          try {
            osc.stop(now);
          } catch {
            try { osc.stop(); } catch {}
          }
          try {
            osc.disconnect();
          } catch {}
        }
      } catch {}
    }

    if (this.currentState === 'PREVIEW') {
      this.currentState = 'IDLE';
    }
  }

  /**
   * Plays a short 4-beep pattern ("pi pi pi pi" — 4 brief pulses) in the lower-pitched
   * PROGRAM timbre (310Hz triangle) while the camera remains live in PROGRAM.
   */
  private playProgramReminderBurst(gen: number): void {
    if (gen !== this.programGeneration || !this.isProgramActive) {
      return;
    }

    try {
      const ctx = this.getAudioContext();
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => {});
      }

      // Stop any previous burst before scheduling a new 4-pulse pattern
      this.stopProgramPulseSync();

      if (gen !== this.programGeneration || !this.isProgramActive) {
        return;
      }

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      // Noticeably lower pitch (310Hz) & warmer triangle timbre vs Preview's 960Hz sine
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(PROGRAM_FREQUENCY_HZ, ctx.currentTime);

      const t0 = ctx.currentTime + 0.005;
      const pulseDuration = 0.065; // 65ms brief pulse
      const silenceDuration = 0.085; // 85ms gap between pulses
      const cycle = pulseDuration + silenceDuration; // 150ms per pulse

      gain.gain.setValueAtTime(0.0001, t0);

      // Schedule exactly 4 brief pulses ("pi pi pi pi")
      for (let i = 0; i < 4; i++) {
        const pStart = t0 + i * cycle;
        const pAttack = pStart + 0.008; // 8ms linear attack (clickless)
        const pSustainEnd = pStart + 0.053;
        const pDecayEnd = pStart + pulseDuration; // 12ms exponential decay

        gain.gain.setValueAtTime(0.0001, pStart);
        gain.gain.linearRampToValueAtTime(this.programVolume, pAttack);
        gain.gain.setValueAtTime(this.programVolume, pSustainEnd);
        gain.gain.exponentialRampToValueAtTime(0.0001, pDecayEnd);
        gain.gain.setValueAtTime(0.0001, pDecayEnd);
      }

      osc.connect(gain);
      gain.connect(ctx.destination);

      const totalDuration = 3 * cycle + pulseDuration + 0.015; // ~530ms total
      osc.start(t0);
      osc.stop(t0 + totalDuration);

      this.programPulseOscillator = osc;
      this.programPulseGainNode = gain;

      this.programPulseTimeoutId = setTimeout(() => {
        if (this.programPulseOscillator === osc) {
          try {
            osc.disconnect();
          } catch {}
          try {
            gain.disconnect();
          } catch {}
          this.programPulseOscillator = null;
          this.programPulseGainNode = null;
        }
        this.programPulseTimeoutId = null;
      }, Math.ceil(totalDuration * 1000) + 30);
    } catch (error) {
      console.warn('[WebTallySoundService] Error playing program reminder burst:', error);
    }
  }

  /**
   * Plays the Preview Tone (PREVIEW).
   * Plays an acoustic sequence of exactly three subtle, distinct pulses ("pip - pip - pip"):
   * - 80ms tone, 120ms silence, repeated 3 times, then stops completely.
   * - 960Hz sine frequency stands out cleanly from the lower 310Hz triangle PROGRAM cues.
   * - Smooth anti-click attack/decay envelopes.
   * - Immediately cancels any active PROGRAM or previous PREVIEW sequence to prevent overlap.
   */
  async playPreviewTone(): Promise<void> {
    // Synchronously cancel any active PROGRAM timers/oscillators and previous PREVIEW tone
    this.clearProgramTimersAndAudio();
    this.stopPreviewToneSync();
    const currentGen = this.previewGeneration;

    try {
      const ctx = this.getAudioContext();
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      // Abort if another state transition occurred while resuming AudioContext
      if (currentGen !== this.previewGeneration) {
        return;
      }

      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'sine';
      osc.frequency.setValueAtTime(PREVIEW_FREQUENCY_HZ, ctx.currentTime);

      const t0 = ctx.currentTime + 0.005; // 5ms audio thread buffer
      const toneDuration = 0.080; // 80ms tone
      const silenceDuration = 0.120; // 120ms silence
      const cycle = toneDuration + silenceDuration; // 200ms per pip cycle

      // Baseline silence before sequence starts
      gain.gain.setValueAtTime(0.0001, t0);

      // Schedule exactly three "pip" pulses
      for (let i = 0; i < 3; i++) {
        const pStart = t0 + i * cycle;
        const pAttack = pStart + 0.008; // 8ms linear attack to prevent clicks
        const pSustainEnd = pStart + 0.068;
        const pDecayEnd = pStart + 0.080; // 12ms exponential decay to silence

        gain.gain.setValueAtTime(0.0001, pStart);
        gain.gain.linearRampToValueAtTime(this.previewVolume, pAttack);
        gain.gain.setValueAtTime(this.previewVolume, pSustainEnd);
        gain.gain.exponentialRampToValueAtTime(0.0001, pDecayEnd);
        gain.gain.setValueAtTime(0.0001, pDecayEnd);
      }

      osc.connect(gain);
      gain.connect(ctx.destination);

      const totalSequenceDuration = 2 * cycle + toneDuration + 0.010; // ~490ms total
      osc.start(t0);
      osc.stop(t0 + totalSequenceDuration);

      this.previewOscillator = osc;
      this.previewGainNode = gain;
      this.currentState = 'PREVIEW';

      // Automatically clean up after the 3-pulse sequence completes
      this.previewTimeoutId = setTimeout(() => {
        if (this.previewOscillator === osc) {
          try {
            osc.disconnect();
            gain.disconnect();
          } catch {}
          this.previewOscillator = null;
          this.previewGainNode = null;
        }
        if (this.currentState === 'PREVIEW') {
          this.currentState = 'IDLE';
        }
        this.previewTimeoutId = null;
      }, Math.ceil(totalSequenceDuration * 1000) + 30);
    } catch (error) {
      console.warn('[WebTallySoundService] Error playing preview tone:', error);
    }
  }

  /**
   * Starts the Live/Program Audio Feedback (PROGRAM):
   * 1. Plays a steady, lower-pitched (310Hz triangle) alert tone for exactly 2 seconds, then stops immediately.
   * 2. While the camera remains in PROGRAM, triggers a short 4-beep pattern ("pi pi pi pi") every 7 seconds.
   * Idempotent if already active in PROGRAM so staying live never retriggers the 2-second cut tone.
   */
  async startProgramTone(): Promise<void> {
    if (this.isProgramActive && this.currentState === 'PROGRAM') {
      return;
    }

    // Stop any preview sequence and clear any previous program timers/oscillators immediately
    this.stopPreviewToneSync();
    this.clearProgramTimersAndAudio();

    this.isProgramActive = true;
    this.currentState = 'PROGRAM';
    const currentGen = this.programGeneration;

    try {
      const ctx = this.getAudioContext();
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      // Abort if camera left PROGRAM while AudioContext was resuming
      if (currentGen !== this.programGeneration || !this.isProgramActive) {
        return;
      }

      // 1. Initial 2-second constant steady alert tone (310Hz triangle — noticeably lower than Preview's 960Hz sine)
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();

      osc.type = 'triangle';
      osc.frequency.setValueAtTime(PROGRAM_FREQUENCY_HZ, ctx.currentTime);

      const t0 = ctx.currentTime + 0.005;
      const durationSec = PROGRAM_INITIAL_TONE_MS / 1000; // 2.0 seconds exact
      const fadeInSec = 0.02;
      const fadeOutSec = 0.02;

      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.linearRampToValueAtTime(this.programVolume, t0 + fadeInSec);
      gain.gain.setValueAtTime(this.programVolume, t0 + durationSec - fadeOutSec);
      gain.gain.linearRampToValueAtTime(0.0001, t0 + durationSec);

      osc.connect(gain);
      gain.connect(ctx.destination);

      osc.start(t0);
      osc.stop(t0 + durationSec + 0.01);

      this.programOscillator = osc;
      this.programGainNode = gain;

      // Clean up the 2-second oscillator immediately after it finishes
      this.programInitialTimeoutId = setTimeout(() => {
        if (this.programOscillator === osc) {
          try {
            osc.disconnect();
          } catch {}
          try {
            gain.disconnect();
          } catch {}
          this.programOscillator = null;
          this.programGainNode = null;
        }
        this.programInitialTimeoutId = null;
      }, PROGRAM_INITIAL_TONE_MS + 40);

      // 2. Recurring 4-beep reminder ("pi pi pi pi") every 7 seconds while staying in PROGRAM
      this.programReminderIntervalId = setInterval(() => {
        if (currentGen !== this.programGeneration || !this.isProgramActive) {
          if (this.programReminderIntervalId) {
            clearInterval(this.programReminderIntervalId);
            this.programReminderIntervalId = null;
          }
          return;
        }
        this.playProgramReminderBurst(currentGen);
      }, PROGRAM_REMINDER_INTERVAL_MS);
    } catch (error) {
      console.warn('[WebTallySoundService] Error starting program tone:', error);
    }
  }

  /**
   * Immediately cancels all PROGRAM timers (2-second tone & 7-second reminder interval)
   * and stops all active PROGRAM oscillators.
   */
  async stopProgramTone(): Promise<void> {
    try {
      this.clearProgramTimersAndAudio();
    } catch (error) {
      console.warn('[WebTallySoundService] Error stopping program tone:', error);
    }
  }

  /**
   * Stops the Preview tone if active and cleans up scheduled audio automations.
   */
  async stopPreviewTone(): Promise<void> {
    this.stopPreviewToneSync();
  }

  /**
   * Stops all active tally tones immediately.
   */
  async stopAllTones(): Promise<void> {
    this.clearProgramTimersAndAudio();
    this.stopPreviewToneSync();
    this.currentState = 'IDLE';
  }

  /**
   * Calibrates Preview Tone volume (0.0 to 1.0).
   */
  async setPreviewVolume(volume: number): Promise<void> {
    this.previewVolume = Math.max(0.0, Math.min(1.0, volume));
  }

  /**
   * Calibrates Program Tone volume (0.0 to 1.0).
   */
  async setProgramVolume(volume: number): Promise<void> {
    this.programVolume = Math.max(0.0, Math.min(1.0, volume));
  }

  getVolumeSettings(): TallyVolumeConfig {
    return {
      previewVolume: this.previewVolume,
      programVolume: this.programVolume,
    };
  }

  getCurrentState(): TallyState {
    return this.currentState;
  }

  async dispose(): Promise<void> {
    await this.stopAllTones();
    if (this.audioCtx) {
      try {
        await this.audioCtx.close();
      } catch {}
      this.audioCtx = null;
    }
    this.isAudioSessionReady = false;
    this.currentState = 'IDLE';
  }
}

// Global service instance for Web
export const tallySoundService = new WebTallySoundService();

export const initAudioSession = (): Promise<boolean> => tallySoundService.initAudioSession();
export const unlockAudioSession = (): Promise<boolean> => tallySoundService.unlockAudioSession();
export const playPreviewTone = (): Promise<void> => tallySoundService.playPreviewTone();
export const startProgramTone = (): Promise<void> => tallySoundService.startProgramTone();
export const stopAllTones = (): Promise<void> => tallySoundService.stopAllTones();
export const stopProgramTone = (): Promise<void> => tallySoundService.stopProgramTone();
export const stopPreviewTone = (): Promise<void> => tallySoundService.stopPreviewTone();
export const setPreviewVolume = (volume: number): Promise<void> => tallySoundService.setPreviewVolume(volume);
export const setProgramVolume = (volume: number): Promise<void> => tallySoundService.setProgramVolume(volume);
export const disposeTallySounds = (): Promise<void> => tallySoundService.dispose();

export default tallySoundService;
