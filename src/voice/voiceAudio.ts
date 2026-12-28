// Mic and speaker plumbing shared by the voice transports: the echo-aware barge-in, the playback
// clock and speech detection (from a voice detector when the platform has one, else loudness).
import { floatToPcm16Base64, pcm16Base64ToFloat, pcmLevel } from './pcm';
import type { PcmAudioIO } from '../providers/realtime';

const RATE = 24000; // PcmAudioIO's rate
/** Mic loudness (pcmLevel) that counts as the user talking, for this many 100 ms chunks in a row. */
const SPEECH_LEVEL = 0.3;
const SPEECH_CHUNKS = 3;
/** Echo in the room outlasts the audio by a moment. */
const ECHO_TAIL_MS = 300;
/** Mic audio kept while the agent talks, handed over when the user cuts in (their first words). */
const HELD_MS = 1500;
/** The user's voice must be this much louder than the agent's echo usually is. */
const BARGE_IN_LOUDNESS = 2.5;

const VOICE_PROBABILITY = 0.5;
const VOICE_CHUNKS = 2;
const VOICE_LEVEL = 0.15;
/**
 * Ending the user's turn here (`turnEnd`): once they talk, a chunk less likely than this to be a voice is
 * quiet. Below VOICE_PROBABILITY, so a softly spoken word doesn't end the turn.
 */
const STOP_PROBABILITY = 0.4;
const TURN_SILENCE_MS = 500;
/**
 * A voice softer than this part of the user's loudest chunk this turn (pcmLevel) is probably someone else
 * nearby, who would otherwise keep the turn open for good. It may also be the user trailing off, so it
 * takes this many times the silence to end the turn.
 */
const TURN_LOUDNESS = 0.55;
const SOFT_VOICE_WAIT = 2;
/** Quiet for this many 100 ms chunks is a pause; the gaps between words are shorter. */
const PAUSE_CHUNKS = 2;
/** What the agent hears from before the user counted as talking, so their first word isn't cut. */
const LEAD_IN_MS = 500;

/** What counts as the user starting to talk, with a voice detector. */
export interface VoiceStart {
  /** At least this likely to be a voice. Default 0.5. */
  probability?: number;
  /** At least this loud (pcmLevel). Default 0.15. */
  level?: number;
  /** For this long. Default 200 ms. */
  ms?: number;
}

/** When the user's turn is over, decided on the phone by the voice detector. */
export interface TurnEnd {
  /** Below this voice probability the user is quiet. Default 0.4. */
  stopProbability?: number;
  /** Quiet for this long ends the turn. Default 500 ms. */
  silenceMs?: number;
}

/**
 * How the user can cut the agent off by talking:
 * - 'smart' (default): the mic is held back from the agent while it talks, so it never hears its
 *   own voice, and checked here: a voice clearly louder than its echo cuts it off and passes the
 *   user's words on.
 * - 'raw': the mic always goes to the agent (only where echo cancellation is reliable).
 * - 'off': only a tap cuts it off.
 */
export type VoiceInterruptions = 'smart' | 'raw' | 'off';

export interface VoiceAudioOptions {
  /** A getter is read on every mic chunk, so the user's choice applies at once. */
  voiceInterruptions: VoiceInterruptions | (() => VoiceInterruptions);
  onMicLevel?: (level: number) => void;
  /** The user is talking (a sustained voice, or loudness without a detector), before any transcript exists. */
  onSpeech?: () => void;
  /** The user talked over the agent ('smart'): its voice has been stopped. */
  onBargeIn?: () => void;
  /** When the user counts as talking, with a voice detector. */
  voiceStart?: VoiceStart;
  /** Find the end of the user's turn here, for `onTurnEnd`. */
  turnEnd?: TurnEnd;
  /** The user talked, then went quiet (their last audio has been sent). */
  onTurnEnd?: () => void;
  /** The user muted themselves, read on every mic chunk: the agent hears silence. */
  muted?: () => boolean;
}

export interface VoiceAudio {
  /** Opens the mic (once). `send` gets 24 kHz PCM16 base64 chunks for the agent. */
  startMic(send: (chunk: string) => void): Promise<void>;
  /** Queues the agent's audio (24 kHz PCM16 base64); returns its loudness. */
  play(chunk: string): number;
  /** Stops the agent's voice now. */
  flush(): void;
  /** The agent's voice is playing (or just stopped, while the room still echoes it). */
  speaking(): boolean;
  /** The user is in the middle of a turn (`turnEnd` only). */
  inTurn(): boolean;
  /** …and talking right now, not in a pause (`turnEnd` only). */
  talking(): boolean;
  drained(): Promise<void>;
  /** Stops the mic; lets queued audio finish unless `abrupt`. */
  close(abrupt: boolean): Promise<void>;
}

const silenceLike = (chunk: string) => floatToPcm16Base64(new Float32Array(pcm16Base64ToFloat(chunk).length));

export function voiceAudio(audio: PcmAudioIO, opts: VoiceAudioOptions): VoiceAudio {
  let playingUntil = 0;
  let capturing = false;
  let closed = false;
  let loudChunks = 0;
  let send: ((chunk: string) => void) | null = null;
  // While the agent talks: the loudness of its voice, and how loud its echo is at the mic relative
  // to that (learned while the user is quiet).
  let agentLevel = 0;
  let echoRatio = 0;
  let echoSamples = 0;
  let held: string[] = [];
  // The user's turn, for `turnEnd`: they started talking, and how long they've been quiet since.
  let inTurn = false;
  let quietChunks = 0;
  const quietNeeded = Math.max(1, Math.ceil((opts.turnEnd?.silenceMs ?? TURN_SILENCE_MS) / 100));
  const stopProbability = opts.turnEnd?.stopProbability ?? STOP_PROBABILITY;
  const startProbability = opts.voiceStart?.probability ?? VOICE_PROBABILITY;
  const startLevel = opts.voiceStart?.level ?? VOICE_LEVEL;
  const startChunks = opts.voiceStart?.ms === undefined ? VOICE_CHUNKS : Math.max(1, Math.ceil(opts.voiceStart.ms / 100));
  let softChunks = 0; // quiet, or a voice much softer than theirs
  let turnLevel = 0; // their loudest chunk
  let leadIn: string[] = [];
  const startTurn = () => {
    inTurn = true;
    quietChunks = 0;
    softChunks = 0;
  };
  /** One sent chunk of an open turn. */
  const followTurn = (quiet: boolean, soft = quiet) => {
    if (!opts.turnEnd || !inTurn) return;
    quietChunks = quiet ? quietChunks + 1 : 0;
    softChunks = soft ? softChunks + 1 : 0;
    if (quietChunks < quietNeeded && softChunks < quietNeeded * SOFT_VOICE_WAIT) return;
    inTurn = false;
    turnLevel = 0;
    opts.onTurnEnd?.();
  };
  const speaking = () => Date.now() < playingUntil + ECHO_TAIL_MS;
  const mode = () => (typeof opts.voiceInterruptions === 'function' ? opts.voiceInterruptions() : opts.voiceInterruptions);
  const smart = () => mode() === 'smart';

  const stopAgent = () => {
    audio.flush();
    playingUntil = 0;
    loudChunks = 0;
  };

  /** The user cut in: stop the agent and pass on what they said while it was talking. */
  const bargeIn = () => {
    if (!speaking()) return;
    stopAgent();
    opts.onBargeIn?.();
    const said = held;
    held = [];
    for (const chunk of said) send?.(chunk);
    startTurn();
  };

  return {
    speaking,
    inTurn: () => !!opts.turnEnd && inTurn,
    talking: () => !!opts.turnEnd && inTurn && quietChunks < PAUSE_CHUNKS,

    async startMic(sendChunk) {
      if (capturing) return;
      capturing = true;
      send = sendChunk;
      await audio.startCapture((chunk, voice) => {
        if (closed) return;
        if (opts.muted?.()) {
          // Nothing said now is kept for later either; silence keeps the connection open.
          held = [];
          leadIn = [];
          loudChunks = 0;
          turnLevel = 0;
          inTurn = false;
          sendChunk(silenceLike(chunk));
          return;
        }
        const level = pcmLevel(chunk);
        const detected = voice !== undefined && voice >= 0;
        const talking = detected ? voice >= startProbability && level >= startLevel : level >= SPEECH_LEVEL;
        const needed = detected ? startChunks : SPEECH_CHUNKS;
        if (speaking() && mode() !== 'raw') {
          leadIn = [];
          // Held back so the agent never hears itself; silence keeps its stream in time.
          sendChunk(silenceLike(chunk));
          followTurn(true); // a reply began mid-turn: the agent hears silence from here
          if (!smart()) return;
          held.push(chunk);
          if (held.length > HELD_MS / 100) held.shift();
          // Louder than its echo could be, for a moment: the user is talking over it.
          const expected = echoRatio * agentLevel;
          if (echoSamples >= 10 && talking && level > expected * BARGE_IN_LOUDNESS) loudChunks++;
          else {
            loudChunks = 0;
            if (agentLevel > 0.05) {
              echoRatio = (echoRatio * echoSamples + level / agentLevel) / (echoSamples + 1);
              echoSamples = Math.min(echoSamples + 1, 50);
            }
          }
          if (loudChunks >= needed) bargeIn();
          return;
        }
        held = [];
        opts.onMicLevel?.(level);
        loudChunks = talking ? loudChunks + 1 : 0;
        const started = loudChunks === needed;
        // The phone finds the user's turns: outside one the agent hears silence, or it would answer
        // whoever else is talking in the room.
        if (detected && opts.turnEnd && !inTurn && !started) {
          leadIn.push(chunk);
          if (leadIn.length > LEAD_IN_MS / 100 + needed - 1) leadIn.shift();
          sendChunk(silenceLike(chunk));
          return;
        }
        for (const earlier of leadIn) sendChunk(earlier);
        leadIn = [];
        sendChunk(chunk);
        if (started) {
          startTurn();
          opts.onSpeech?.();
        }
        if (talking) turnLevel = Math.max(turnLevel, level);
        const quiet = detected ? voice < stopProbability : level < SPEECH_LEVEL;
        followTurn(quiet, quiet || level < turnLevel * TURN_LOUDNESS);
      });
      // Closed while the mic was still opening (a permission prompt, a quick tap): don't leave it on.
      if (closed) await audio.stopCapture();
    },

    play(chunk) {
      audio.play(chunk);
      // PCM16 mono 24 kHz: 48 bytes per ms, 4 base64 characters per 3 bytes.
      playingUntil = Math.max(playingUntil, Date.now()) + (chunk.length * 3) / 4 / 48;
      const level = pcmLevel(chunk);
      agentLevel = agentLevel ? agentLevel * 0.8 + level * 0.2 : level;
      return level;
    },

    flush: stopAgent,

    drained: () => audio.drained(),

    async close(abrupt) {
      if (closed) return;
      closed = true;
      try {
        if (abrupt) audio.flush();
        if (capturing) await audio.stopCapture();
        if (!abrupt) await audio.drained();
      } catch {}
    },
  };
}
