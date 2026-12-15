// Turns a MethaiConfig (plain JSON) into a working AssistantConfig. The app adds only what needs
// code: the audio, the phone's voice, the language, who the user is.
import type { AssistantConfig, VoiceIO } from '../agent/assistant';
import type { MethaiConfig } from './config';
import { withHostedListening } from '../voice/hostedListening';
import { withModelTimeout } from '../agent/modelWrappers';
import { openAIChatModel } from '../providers/openai';
import { openAIRealtimeModel, type PcmAudioIO } from '../providers/realtime';
import type { VoiceInterruptions } from '../voice/voiceAudio';

export interface AssistantRuntime {
  /** The phone's speech recognition and voice ('device' configs). */
  deviceVoice?: VoiceIO;
  /** Streaming mic + speaker (realtime voices, hosted listening). */
  audio?: PcmAudioIO;
  /** The conversation's language (BCP-47), read when a session starts. */
  language?: () => string | undefined;
  /** Who the user is, read when a session starts. */
  userContext?: AssistantConfig['userContext'];
  /** The user's choice between interrupting and taking turns, over the config's default. */
  voiceInterruptions?: () => VoiceInterruptions | undefined;
  /** Model-call tracing (requests, tool calls, timings). */
  log?: (message: string) => void;
  /** Anything else, over the config (event tracing, a greeting function…). */
  overrides?: Partial<AssistantConfig>;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: any;
}

const base = (code?: string) => code?.toLowerCase().split(/[-_]/)[0];

/**
 * The assistant described by `config`, or undefined when it is turned off (or has no voice). Rebuild
 * it when the config changes (methai.subscribe).
 */
export function toAssistantConfig(config: MethaiConfig, runtime: AssistantRuntime = {}): AssistantConfig | undefined {
  if (config.enabled === false || !config.voice) return undefined;
  const a = config.assistant ?? {};
  const language = () => runtime.language?.();
  const labelPatterns = (config.confirm?.labelPatterns ?? []).map(p => new RegExp(p, 'i'));
  const ids = new Set(config.confirm?.ids ?? []);
  const greetingFor = () => {
    const lang = base(language());
    return (lang && a.greetings?.[lang]) ?? (a.greeting === null ? undefined : a.greeting);
  };

  const behaviour: Omit<AssistantConfig, 'voice' | 'model' | 'realtime'> = {
    // Only when the config has one: otherwise the app's own (runtime.overrides) or the default.
    ...((a.greeting !== undefined || a.greetings) && { greeting: () => greetingFor() }),
    ...(a.farewell && { farewell: a.farewell }),
    ...(a.noInputReply && { noInputReply: a.noInputReply }),
    ...(a.errorReply && { errorReply: a.errorReply }),
    ...(a.conversation && { conversation: a.conversation }),
    ...(a.endOnSilence !== undefined && { endOnSilence: a.endOnSilence }),
    ...(a.stopPhrases && { stopPhrases: a.stopPhrases }),
    ...(a.speakProgress !== undefined && { speakProgress: a.speakProgress }),
    ...(a.resumeWithinMs !== undefined && { resumeWithinMs: a.resumeWithinMs }),
    ...(a.maxSteps !== undefined && { maxSteps: a.maxSteps }),
    ...(a.maxTurns !== undefined && { maxTurns: a.maxTurns }),
    ...(a.noSpeechTimeoutMs !== undefined && { noSpeechTimeoutMs: a.noSpeechTimeoutMs }),
    ...(a.followUpTimeoutMs !== undefined && { followUpTimeoutMs: a.followUpTimeoutMs }),
    ...(a.idleTimeoutMs !== undefined && { idleTimeoutMs: a.idleTimeoutMs }),
    ...(a.systemPrompt && { systemPrompt: a.systemPrompt }),
    ...(config.app && { app: config.app }),
    ...(runtime.userContext && { userContext: runtime.userContext }),
    ...((ids.size || labelPatterns.length) && {
      confirm: { isSensitive: (id: string, label: string | undefined) => ids.has(id) || labelPatterns.some(p => p.test(label ?? '')) },
    }),
  };

  const v = config.voice;
  const needAudio = () => {
    if (!runtime.audio) throw new Error(`methai: a '${v.type}' voice needs runtime.audio`);
    return runtime.audio;
  };
  const common = { WebSocketImpl: runtime.WebSocketImpl };
  let voicePart: Pick<AssistantConfig, never> & ({ voice: VoiceIO; model: any } | { realtime: any });
  switch (v.type) {
    case 'device': {
      if (!runtime.deviceVoice) throw new Error("methai: a 'device' voice needs runtime.deviceVoice");
      const { timeoutMs, ...modelOpts } = v.model;
      const model = openAIChatModel({ ...modelOpts, ...(runtime.log && { log: runtime.log }) });
      const voice = v.listen
        ? withHostedListening(runtime.deviceVoice, {
            endpoint: v.listen.endpoint,
            model: v.listen.model,
            ...(v.listen.language && { language: v.listen.language }),
            ...(v.listen.endSilenceMs !== undefined && { endSilenceMs: v.listen.endSilenceMs }),
            audio: needAudio(),
            ...(runtime.fetchImpl && { fetchImpl: runtime.fetchImpl }),
            ...(runtime.log && {
              log: (m: string) => runtime.log!(`[listen] ${m}`),
              onError: (e: Error) => runtime.log!(`hosted listening failed, using the phone's: ${e.message}`),
            }),
          })
        : runtime.deviceVoice;
      voicePart = { voice, model: timeoutMs ? withModelTimeout(model, timeoutMs) : model };
      break;
    }
    case 'openai-realtime':
      voicePart = {
        realtime: openAIRealtimeModel({
          ...common,
          connect: async () => ({ url: v.url }),
          audio: needAudio(),
          ...(v.voice && { voice: v.voice }),
          ...(v.turnDetection && { turnDetection: v.turnDetection }),
          ...(v.eagerness && { eagerness: v.eagerness }),
        }),
      };
      break;
  }
  const assistant = { ...behaviour, ...voicePart } as AssistantConfig;
  // Read live, so the user's switch between interrupting and taking turns applies at once.
  Object.defineProperty(assistant, 'voiceInterruptions', {
    get: () => runtime.voiceInterruptions?.() ?? a.voiceInterruptions ?? 'smart',
    enumerable: true,
    configurable: true,
  });
  return Object.assign(assistant, runtime.overrides);
}
