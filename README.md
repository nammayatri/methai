# react-native-screen-context

Turns what is **live on screen** in a React Native app into LLM context — buttons, text inputs,
switches, visible text — and lets the LLM **press, type and toggle** them through tool calls.

No per-component instrumentation needed: it walks React's fiber tree, so `Button`, `Pressable`,
`TouchableOpacity`, `TextInput`, `Switch`, `<Text onPress>` and any custom component that takes
`onPress` / `onValueChange` are picked up automatically. Optional annotations make it better.

```
Screen: Login
Visible text:
- Welcome back
- Remember me
Interactive elements (refer to them by the id in brackets):
- [input_you_example_com] text input "you@example.com" value="" keyboard=email-address
- [input_password] text input "Password" (secure, value hidden) (submittable)
- [switch_remember_me] switch "Remember me" = off
- [btn_log_in] button "Log in" — Signs in with the email and password
- [btn_search] button "search" — Opens search
- [promo_banner] button "Promo" [disabled]
- [action_refresh] action "refresh" args schema: {"type":"object"} — Reloads the account
```

**Try it on a phone:** [`apps/demo/`](apps/demo/) is an Expo app with a login form, a shop and settings
that you can drive by voice. See [apps/demo/README.md](apps/demo/README.md).

## Repository layout

```
src/              the library (react-native-screen-context); stays at the root because apps install it from git
  index.ts          the only entry point: apps import from 'react-native-screen-context', never from a folder
  screen/           reads and drives the screen: ScreenContextProvider, AIAction annotations, the fiber
                    walk (extract, fiber, measure), scrolling and pressing (scroll, actions), shared types
  agent/            the assistant: VoiceAssistant (assistant), the agent loop (agent), prompts and screen
                    tools (llm), tool middleware (tools), model wrappers, the transport contract (session)
  voice/            audio in and out: the phone's voice (deviceVoice, speech), hosted listening and speech
                    against the backend (hostedListening, hostedSpeech, streamingListening), PCM helpers,
                    captions, voiceAudio (interruptions, echo)
  providers/        one file per model provider: openai (chat), realtime (OpenAI Realtime), voiceAgent
                    (shared voice-agent runner), elevenlabs, deepgram
  config/           remote configuration: the JSON schema (config), loading it (methai), turning it into
                    an AssistantConfig (configAssistant)
  components/       UI: AssistantButton, AssistantOverlay, AgentGlow, style
__tests__/        the library's unit tests
backend/          voice assistant service in Rust (Cargo workspace, service in backend/crates/): speech to
                  text, the agent step, text to speech, rider login; see backend/README.md
apps/demo/        Expo app to try the library on a phone
apps/dashboard/   remote configuration dashboard (methai.init)
examples/         snippets the docs below link to
scripts/          one-off setup scripts
```

## Setup

```tsx
import { ScreenContextProvider } from 'react-native-screen-context';

export default function App() {
  return (
    <ScreenContextProvider>
      <NavigationContainer>{/* … */}</NavigationContainer>
    </ScreenContextProvider>
  );
}
```

The provider just needs to be mounted; it reads the whole React tree it lives in (modals too).

## Reading the screen

```ts
import { getScreenContext, useScreenContext } from 'react-native-screen-context';

const screen = useScreenContext();          // in components, or getScreenContext() anywhere else

const snapshot = await screen.capture();    // structured: { screen, elements[], texts[] }
const text = await screen.describe();       // compact text for the prompt (shown above)
const fast = screen.captureSync();          // no layout measurement
```

Each element: `id`, `kind` (`button | text_input | switch | custom_action`), `label`, `description`,
`actions`, `disabled`, `placeholder`, `value`, `secure`, `keyboardType`, `checked`, `bounds`, `testID`.

**Labels** come from, in order: `accessibilityLabel`/`aria-label` → visible text inside the control →
`title` → icon `name` → `testID` → handler name. Inputs use the a11y label, a wrapping `label` prop
(react-native-paper style), the placeholder, then the text right before the input.

**Ids** are deterministic (`testID` if set, otherwise `kind + label`), so the same UI gives the same
ids between captures. Set `testID` on important controls for ids that survive copy changes.

**Visible only.** Skipped: unfocused react-navigation screens (stacks and tabs keep them mounted),
`display: 'none'`, `accessibilityElementsHidden`, `importantForAccessibility="no-hide-descendants"`,
`aria-hidden`, hidden `<Activity>`/Suspense trees, and — with `capture()` — anything zero-sized or
outside the window.

**Secure inputs** never expose their value.

## Telling the LLM what a control does

```tsx
import { AIAction, AIScreenAction, AIIgnore } from 'react-native-screen-context';

<AIAction name="checkout" description="Places the order and charges the saved card">
  <PayButton onPress={pay} />
</AIAction>

// Actions with no visible control
<AIScreenAction
  name="filter_by_price"
  description="Filters the product list by max price"
  parameters={{ type: 'object', properties: { max: { type: 'number' } }, required: ['max'] }}
  onRun={({ max }) => setMaxPrice(max as number)}
/>

<AIIgnore><DebugMenu /></AIIgnore>   // never exposed
```

`accessibilityHint` is also used as the description, so good accessibility already helps.

## Acting on the LLM's response

```ts
await screen.execute({ type: 'press', elementId: 'btn_log_in' });
await screen.execute({ type: 'type', elementId: 'input_email', text: 'a@b.co', submit: true });
await screen.execute({ type: 'toggle', elementId: 'switch_remember_me', value: true });
await screen.execute({ type: 'run', elementId: 'action_filter_by_price', args: { max: 500 } });
```

Before each action the tree is read again, so the element is looked up on the screen as it is now
and its *current* handler runs (no stale closures). `type` calls `onChangeText`/`onChange` (and
`setNativeProps` for uncontrolled inputs); `submit` runs after the re-render, so
`onSubmitEditing` sees the new value. Disabled or missing elements give back an error that lists the
valid ids, so the model can recover.

## LLM tools

A fixed set of four tools (`press_element`, `type_text`, `toggle_switch`, `run_screen_action`). The
tools never change between turns, so prompt caching keeps working; element ids are checked when the
tool runs.

```ts
import { openAITools } from 'react-native-screen-context';

// One call: parse → execute → wait for re-render → text result that includes the new screen
const { isError, content } = await screen.executeToolCall(toolUse.name, toolUse.input);
```

For OpenAI-compatible gateways (LiteLLM, vLLM, …) there is a ready adapter:
`openAIChatModel({ endpoint, model })`. It posts chat-completions bodies to your backend route,
which adds the key and forwards them.
`fallbackModels: ['…']` lists models to try when a call is rate-limited (429), hits a server
error or the network fails; the conversation carries over and a failing model sits out
`cooldownMs` (30s), and `attemptTimeoutMs` drops a model that is too slow to answer. In a voice session one failed turn is answered with `errorReply` and the user
can say it again; a second failure in a row ends the session with the error.

`runAgent(controller, model, request)` is a provider-agnostic loop: request → tool calls →
actions → … → final answer. You plug in a model through the small `AgentModel` interface
(`start(request, screen)` / `continue(toolResults)`); `openAIChatModel` is one, and
[`examples/App.tsx`](examples/App.tsx) points it at the backend in `backend/`, which holds the API
keys and makes the LLM call. Don't ship an LLM API key in the app.

## Voice assistant

Voice-first, no chat UI: **tap → greeting is spoken → the user talks → the agent acts on the screen
→ the answer is spoken → it listens again…**. The screen is captured when the user taps, so the
first request is about what they were looking at.

- `conversation: 'continuous'` (default) keeps the same conversation going, so "and one more" or
  "yes, check out" work. It ends on a short closing phrase ("stop", "that's all", "thanks, bye";
  see `stopPhrases` and `isStopPhrase`, which ignores requests like "stop the timer"), on silence,
  or when the button is tapped. `farewell` is spoken on the way out.
- `conversation: 'single'` handles one request. It listens again only when the answer is a question.
- `endOnSilence: false` keeps a continuous conversation open through silence, until the user says a
  stop phrase or taps the button.
- `resumeWithinMs` continues the previous conversation when the assistant is reopened within that
  time, so "yes, book it" still makes sense after closing it. A conversation whose last model call
  failed or was cut off is never continued.
  Every model call gets the current screen; if the user changed it themselves since the model last
  acted, the model is told so and goes by the new screen rather than the old task.
- `greeting` can be a function of `{ screen, resumed }`: return a fixed line, or `undefined` to let
  the model open the session itself from the screen and the conversation so far
  (e.g. "Still want the auto to Cubbon Park?").
- `speakProgress: true` speaks text the model sends together with tool calls ("Sure, finding autos
  to the airport.") right away while the agent keeps working (`onProgress` on `runAgent` for your
  own loops). Off by default: only answers are spoken.
- `useAssistant().log` is the conversation so far (`{ role, text }[]`), for captions or a transcript.
- One button does it all: tap to start, tap while it talks to cut the answer short (`interrupt()`),
  tap while it listens to end.
- Speech-to-speech models get the same behaviour, plus an `end_conversation` tool they call when
  the user is done. `idleTimeoutMs` sets how long they wait in silence before ending.

```tsx
import { AssistantButton, ScreenContextProvider, useAssistant } from 'react-native-screen-context';

<ScreenContextProvider
  assistant={{
    greeting: 'How can I help?',               // default
    voice: deviceVoice(),                      // speech-to-text + text-to-speech (VoiceIO)
    model: backendModel({ endpoint: '…' }),    // LLM with tool calling (AgentModel)
  }}
>
  <App />
  <AssistantButton />                          {/* floating mic; tap again to stop */}
</ScreenContextProvider>

// …or from any button of your own
const { state, transcript, toggle } = useAssistant();   // state: idle | greeting | listening | thinking | speaking
```

### On-device voice

`deviceVoice()` is a ready VoiceIO on the phone's own engines. Pass in the speech libraries you use
(the library itself has no native dependencies):

```ts
import Voice from '@react-native-voice/voice';
import Tts from 'react-native-tts';
import { deviceVoice } from 'react-native-screen-context';

const voice = deviceVoice({
  recognizer: Voice,
  tts: Tts,
  locale: () => 'en-IN',                        // read every turn, so it can follow the app language
  requestMicPermission: askForMic,              // optional
  speakable: text => text.replace(/₹(\d+)/g, '$1 rupees'),  // optional: how replies are read aloud
  log: console.log,                             // optional: listen started / partials / why it ended
});
```

You can cut it off by voice: while it speaks it listens for "stop", "wait", "hold on", "hey"…, then
stops and listens to you (`bargeIn`, default true). Phones don't cancel their own speaker from the
mic, so the reply comes back garbled ("Nexus" → "next is called"); only a stop word that sounds
like nothing in the reply is trusted, and nothing overheard while it talks becomes a request. It picks the most natural installed voice for the language, removes its own words if the mic hears
them from the loudspeaker, keeps one-word answers that the recognizer reports as "no match", reports
mic loudness for the glow, and never hangs on an engine that dies mid-utterance. The helpers it uses
(`pickBestVoice`, `stripEcho`, `micLevelFromRms`, …) are exported for your own adapters.

Turn-taking, which is most of what makes a voice agent feel natural:

- **Pauses depend on the words.** The assistant passes `endOfTurnDelay` to `listen`: about 0.65 s
  of silence after a finished-sounding sentence, about 2.2 s after "and…", "um…" or digits being
  read out, so people aren't cut off mid-thought. Tune it with `endOfTurn: { completeMs, defaultMs,
  incompleteMs }` in the assistant config; a fixed `endOfSpeechMs` on `deviceVoice` overrides it.
- **The model knows what you heard.** When an answer is cut off (tap or stop word), the model's
  history keeps only the part that was spoken (`AgentModel.interrupted`; voices report it from
  `speak` as `{ interrupted, spokenChars }`). Realtime sessions send `conversation.item.truncate`.
- **No dead air.** With `speakProgress: true`, the model's short "Sure, adding those." is spoken
  while its actions run.

### Models that hear audio (cloud voice)

Some models take the recording itself (`input_audio` in chat completions), not a transcript: they
hear accents, names and mixed languages better than on-device recognition. Return the recording
with what was heard, and `openAIChatModel` sends the audio, with the on-device reading as a hint:

```ts
listen: async signal => ({ text: onDeviceGuess, audio: { data: base64Wav, format: 'wav' } }),
// …
model: openAIChatModel({ endpoint: `${API}/chat`, model: 'xor-latest-custom' }),
```

`text` is still shown in the UI and checked for stop phrases, and it replaces the audio when later
turns resend the history. The demo's `deviceVoice({ sendAudio: true })` (Expo) records the
utterance while the recognizer runs (`expo-speech-recognition` with `recordingOptions.persist`).

### Hosted voices (text-to-speech)

`withHostedSpeech` keeps a voice's listening and speaks the answers with a hosted text-to-speech
model through any OpenAI-compatible `/audio/speech` endpoint (OpenAI, OpenRouter, or your relay
that adds the key). Audio streams to the speaker as it arrives when `fetchImpl` can stream
(`expo/fetch` in Expo); a tap cut-off still reports how much was heard, and a failed request falls
back to the device voice.

```ts
voice: withHostedSpeech(deviceVoice(...), {
  endpoint: `${API}/speech`,           // relays to https://openrouter.ai/api/v1/audio/speech
  model: 'elevenlabs/eleven-flash-v2.5',
  voice: 'Jessica',
  audio: devicePcmAudio(),             // the same PcmAudioIO realtime voice uses
}),
```

It asks for `response_format: 'pcm'` and reads the sample rate from the response's content-type.
`language` (a value or getter, e.g. `() => appLocale`) is sent along for voices that need it: the
backend's `/speech` routes `sarvam/bulbul:v3` to Sarvam, whose Bulbul voices speak Hindi,
Kannada, Tamil, Telugu, Malayalam, Bengali, Marathi, Gujarati, Punjabi, Odia and Indian English.

**Languages with Deepgram.** `deepgramAgentModel({ language })` (a value or a getter) picks the
recognizer and voice: Flux for English; Flux multilingual for Hindi (hinted with English) and the
other Flux languages; Nova-3 for Kannada, Tamil, Telugu, Bengali, Marathi, Gujarati, Punjabi and
more. Deepgram's own voices speak English and Spanish; for other languages it uses an ElevenLabs v3
voice (`elevenLabsVoice()`), with the ElevenLabs key added by your relay.

### Same behaviour for every kind of assistant

A chat model with the device voice, OpenAI Realtime and ElevenLabs agents all run through one core.
Transports only speak their protocol (`RealtimeVoiceModel`: they report events such as
`agent-audio`, `user-text` or `interrupted`, and run tools through `session.runTool`); turn
timeouts, stop phrases, taps, captions, screen-change notes, tool rules and tracing are the core's.

```ts
<ScreenContextProvider
  assistant={{
    ...voiceOrRealtime,
    // Refused unless the user's latest reply agreed (one yes, one press), for every assistant.
    confirm: { isSensitive: (id, label) => /book ride|pay|cancel ride/i.test(label ?? '') },
    // More tool rules: composeTools-style middleware, outermost first (e.g. toolTimeout(20000)).
    toolMiddleware: [],
    // Turns, tool calls (with timings), interruptions, and why a session ended.
    onEvent: event => console.log(describeEvent(event)),
    // Speech-to-speech: 'smart' (default), 'raw' or 'off' (see below).
    voiceInterruptions: 'smart',
    noSpeechTimeoutMs: 8000, followUpTimeoutMs: 4000, idleTimeoutMs: 12000,
  }}>
```

**Interrupt or take turns: the user's choice.** `voiceInterruptions: 'off'` makes every kind of
assistant take turns: it always finishes, then listens (a tap still cuts it off). It is read live,
so it can follow a setting; `<AssistantOverlay interruptions={{ value, onChange }} />` shows an
Interrupt / Take turns switch under the button while the assistant is active:

```ts
const [style, setStyle] = useState<ConversationStyle>(saved ?? 'interrupt');
<ScreenContextProvider assistant={{ ...config, voiceInterruptions: style === 'turns' ? 'off' : 'smart' }}>
  <AssistantOverlay interruptions={{ value: style, onChange: s => (setStyle(s), save(s)) }} />
```

**Talking over the agent.** Without echo cancellation (Android's default mic, emulators, laptop
speakers) the mic hears the agent, which then keeps interrupting itself. With 'smart', the mic is
held back from the agent while it talks and checked in the app instead: words in the live captions
that the agent isn't saying (its echo comes back garbled, with numbers spelled out, and is
recognised as such), or a voice clearly louder than its echo usually is, cut it off; the user's
last 1.5 s then go to the agent, so their first words aren't lost. 'raw' sends the mic as is (for
reliable echo cancellation); 'off' leaves only the tap. On Android, open the mic with the voice
communication input preset so the platform cancels the speaker too.

### Remote configuration (methai dashboard)

What doesn't need code — which voice and models, greetings per language, timings, interruptions,
controls that need a yes, the app description, a kill switch — can live in a `MethaiConfig`, edited
and published in the dashboard (`apps/dashboard/`, see its README) and loaded at start-up:

```ts
import { methai, toAssistantConfig } from 'react-native-screen-context';

// A URL: fetched with the cached ETag; on 304 (or offline) the saved copy is used.
const config = await methai.init('https://config.example.com/apps/my-app/methai.json', {
  storage: { getItem: k => mmkv.getString(k), setItem: (k, v) => mmkv.set(k, v) },
  fallback: BUILT_IN_CONFIG, // used when there is neither a network answer nor a saved copy
});
// …or the config itself: methai.init({ version: 1, voice: {…} })

const assistant = toAssistantConfig(config, {
  deviceVoice, audio: devicePcmAudio(), language: () => appLocale, userContext,
}); // undefined when the config turns the assistant off
methai.subscribe(state => rebuild(state.config)); // methai.refresh() on foreground: 304 when unchanged
```

`methai.state` says where the config came from (`network`, `not-modified`, `cache`, `fallback`,
`inline`) and why the network copy wasn't used, if it wasn't. `validateMethaiConfig` checks one.

### Model wrappers

- `withModelTimeout(model, ms)`: a stuck backend ends in an error instead of silence.
- `withModelLogging(model, log)`: requests, screens, tool calls, results, replies and timings.
- `withConfirmationGuard(model, { isSensitive })`: the chat-model-only form of `confirm` above.

### Off-screen elements and scrolling

Elements that are mounted but scrolled out of view stay in the snapshot, marked off-screen: actions
call their handlers directly, so the agent can press them without scrolling. Long lists only render
rows near the visible area, so the built-in `scroll` tool pages any ScrollView / FlatList /
SectionList (the biggest one on screen, or the one around a given element) to reveal more.
`includeOffscreen: false` in capture options keeps only what is on screen.
The model sees at most 15 off-screen elements, skipping ones with no real label ("unlabeled
button", "Slide 2 - undefined") and repeats of an element already listed.


### Waiting for the screen

After every action the agent waits until the screen settles (no changes for a moment, no spinner)
instead of a fixed delay, and the built-in `wait_for_screen` tool lets the model wait for data that
arrives later (search results, prices). A snapshot is marked loading while a spinner shows.

### Knowing the user

Speech recognition mishears names ("to know my three office" for "Namma Yatri office"). Tell the
agent who the user is and it resolves them, the way a person would:

```tsx
<ScreenContextProvider
  assistant={{
    voice, model, app,
    // Read at the start of every session; keep it short (it goes into the system prompt).
    userContext: () => `Saved places: Home: HSR Layout; Work: Namma Yatri office, Koramangala
Recent trips: HSR Layout → Namma Yatri office (Auto); Koramangala → Airport (Cab)`,
  }}
>
```

The recognizer's other guesses go to the model with each request too (`HeardSpeech.alternatives`,
filled in by `deviceVoice`), so it can pick the reading that makes sense.

### Ready-made UI

`<AssistantOverlay />` is the whole on-screen part: a button docked to the screen edge and a bubble
beside it with what is being said — the user's words while it listens, the reply typed out while it
speaks, gone once it stops talking. Theme and place it to match your app:

```tsx
<ScreenContextProvider assistant={{ voice, model }} glow={{ colors: [brand, brand2] }}>
  <App />
  <AssistantOverlay
    theme={{ background: '#111', foreground: '#FCC32C', accent: '#FCC32C' }}   // or background: [from, to]
    position={{ side: 'right', vertical: 0.42 }}
    icon={<MyMicIcon />}            // optional; a built-in mic otherwise
    typeToAsk={__DEV__}             // long-press to type a request (emulators have no speech engines)
  />
</ScreenContextProvider>
```

`useAssistant().submitText(text)` sends a typed request from your own UI the same way.

### Describing your app (system prompt)

Tell the agent what the app is, which screens exist and how common tasks are done. It then knows
where to go before it has seen the screen (e.g. "buy apples" while you're on Login → open the Shop
tab first):

```tsx
<ScreenContextProvider
  assistant={{
    voice, model,
    app: {
      name: 'FreshCart',
      description: 'Grocery delivery in 20 minutes. Prices are in rupees.',
      screens: [
        { name: 'Shop', description: 'Products, quantities, coupon, Checkout', howToReach: 'the Shop tab' },
        { name: 'Orders', description: 'Past orders and tracking', howToReach: 'Profile → Orders' },
      ],
      flows: [{ name: 'Place an order', steps: 'Shop → add items → coupon (optional) → Checkout' }],
      instructions: 'Never cancel an order without asking.',
    },
    // systemPrompt: '…',   // replaces the built-in agent rules; `app` is still appended
  }}
>
```

`buildInstructions(app)` returns the final system prompt if you call `runAgent` yourself or want to
log it. It is the same for every request in a session, so it caches well.

When an answer ends with a question ("Should I check out?"), the assistant listens again and
continues the same conversation (`maxFollowUps`, default 3). Speech-to-speech models get a short
follow-up window after every answer.

Two ways to plug in voice:

- **Speech-to-text → LLM → text-to-speech:** `{ voice, model }`. `VoiceIO` is just
  `speak(text)` and `listen() → transcript`. [`examples/voice-adapters.ts`](examples/voice-adapters.ts)
  uses on-device engines (`@react-native-voice/voice` + `expo-speech`), with end-of-speech
  detection on silence. Cloud STT/TTS fit the same interface.
- **Speech-to-speech models** (realtime voice APIs): `{ realtime }`. A `RealtimeVoiceModel`
  owns the mic and speaker. It gets the greeting, the screen and the four tools, and calls
  `onToolCall(name, input)` for each action. `openAIRealtimeModel()` implements the OpenAI Realtime
  WebSocket protocol, which LiteLLM proxies also serve at `/v1/realtime`. It handles the greeting,
  server-side turn detection (`semantic_vad` by default, which waits longer after "umm…"; falls
  back to silence-based `server_vad`), interrupting the model mid-answer (barge-in), tool calls,
  and a short follow-up window after each answer so the user can reply to a confirmation question.
  There's a mic/speaker adapter in [`examples/pcm-audio.ts`](examples/pcm-audio.ts)
  (`react-native-audio-api`).

### Using a LiteLLM gateway voice model

```ts
import { openAIRealtimeModel } from 'react-native-screen-context';
import { devicePcmAudio } from './pcm-audio';

const realtime = openAIRealtimeModel({
  // Your relay (examples/realtime-relay.ts) keeps the gateway key on the server.
  connect: async () => ({ url: 'wss://your-backend.example.com/realtime' }),
  audio: devicePcmAudio(),
  protocol: 'ga',                      // or 'beta' for older realtime-preview style models
});

<ScreenContextProvider assistant={{ greeting: 'How can I help?', realtime }}>
```

Check what your gateway and model support first (the key is read from the environment or from
`~/.config/grid/key` and never printed):

```sh
node scripts/probe-gateway.mjs xor-latest-custom
```

It reports whether the model is listed, whether `/v1/realtime` accepts it in the GA or beta shape,
whether tool calls and audio come back, and whether `/v1/realtime/client_secrets` can mint
short-lived tokens. If it can, `connect` can fetch a token from your backend and connect to the
gateway directly with `headers: { Authorization: 'Bearer <token>' }`, with no relay in between.

The agent's own button is wrapped in `AIIgnore`, so the model never sees or presses it.

### ElevenLabs agents

`elevenLabsAgentModel` talks to an [ElevenLabs agent](https://elevenlabs.io/docs/agents-platform)
over its WebSocket: ElevenLabs does the listening, turn-taking, interruptions and voice, and its LLM
calls the screen tools, which run in the app. Each session sends the app's prompt with the live
screen, and the greeting.

```sh
node scripts/elevenlabs-agent.mjs   # creates or updates the tools and the agent; key in ~/.config/elevenlabs/key
```

```ts
const realtime = elevenLabsAgentModel({
  // Your backend: GET /v1/convai/conversation/get-signed-url?agent_id=… with the API key.
  connect: async () => ({ url: (await (await fetch(`${API}/elevenlabs/signed-url`)).json()).signed_url }),
  audio: devicePcmAudio(),
});
```

The agent needs prompt overrides allowed, its first message set to `{{greeting}}`, the screen tools
as client tools, and PCM audio (the script sets all of this up, with 24 kHz audio). Other PCM rates
are resampled.

Agents send the user's words only once their turn is over. For words on screen while they talk,
pass `liveTranscript`: the same mic audio also streams to Scribe realtime speech-to-text, whose
partial transcripts (about a second behind the voice) become the live transcript. Your backend mints
the single-use token (`POST /v1/single-use-token/realtime_scribe`).

### Deepgram voice agents

`deepgramAgentModel` talks to Deepgram's [Voice Agent API](https://developers.deepgram.com/docs/voice-agent):
the mic streams up as raw PCM and the agent's voice streams back as raw PCM while it is spoken.
Deepgram listens, takes turns and speaks; its LLM calls the screen tools as client-side functions,
which run in the app. Each session sends the app's prompt with the live screen and the greeting.

```ts
const realtime = deepgramAgentModel({
  // A relay that adds `Authorization: Token <key>` (e.g. a /deepgram/agent route on your backend).
  connect: async () => ({ url: 'wss://your-backend.example.com/deepgram/agent' }),
  audio: devicePcmAudio(),
  think: { type: 'open_ai', model: 'gpt-4o-mini' }, // default; any provider Deepgram supports
  speak: { type: 'deepgram', model: 'aura-2-thalia-en' }, // default
});
```

### Any voice-agent API: one transport, a protocol per provider

Streaming voice-agent APIs all work the same way: the mic streams up and the agent's voice streams
down over a WebSocket, the agent calls tools that run in the app, and the server reports
transcripts and turns. Only the message shapes differ, so there is one transport,
`voiceAgentModel(protocol, options)`, and each provider is a `VoiceAgentProtocol`: what to send on
connect, how mic audio goes up (binary frames or base64 in JSON), what each server message means
(agent audio, agent text, user words, user started talking, tool calls, reply done, errors), and
how to answer (tool results, typed text, context notes, what to send when the agent is cut off,
keep-alives). The engine does the rest for all of them: mic and echo-aware barge-in, playback,
dropping a cut-off reply, the tool queue, sample-rate conversion, errors and close.

Built in: `deepgramProtocol`, `elevenLabsProtocol`, `openAIRealtimeProtocol` (and the
`deepgramAgentModel`, `elevenLabsAgentModel`, `openAIRealtimeModel` shortcuts). A new provider:

```ts
const acme: VoiceAgentProtocol = {
  name: 'Acme',
  audioIn: { kind: 'json', message: pcm => ({ kind: 'mic', pcm }) },  // or { kind: 'binary' }
  open: { messages: ({ greeting, instructions, screen, tools }) => [{ kind: 'start', prompt: `${instructions}\n${screen}`, greeting,
    tools: tools.map(t => ({ name: t.name, description: t.description, parameters: t.schema })) }] },
  parse: m =>
    m.kind === 'voice' ? [{ type: 'audio', base64: m.pcm }]
    : m.kind === 'voice-end' ? [{ type: 'reply-done' }]
    : m.kind === 'heard' ? [{ type: 'user-text', text: m.text, final: true }]
    : m.kind === 'barge-in' ? [{ type: 'user-speaking' }]
    : m.kind === 'do' ? [{ type: 'tool-calls', calls: [{ id: m.id, name: m.tool, args: m.args }] }]
    : [],
  toolResult: (call, result) => [{ kind: 'done', id: call.id, output: result.content }],
  // Optional: userText, context, interrupted, afterToolResults, keepAlive, replyGapMs, endTool, inputRate/outputRate.
};
const realtime = voiceAgentModel(acme, { connect: async () => ({ url: 'wss://your-relay/acme' }), audio: devicePcmAudio() });
```

## Voice-reactive glow

While a session runs, an aura of colours flows along the bottom of the screen. It reacts to the
voice: quiet means a thin glow at the bottom edge, and as the user (or the model) gets louder it swells
and climbs up the sides. It flashes on every tap or keystroke the agent makes, and fades out when
the session ends.

- Levels come from `VoiceIO.listen(…, onLevel)` (mic loudness) and `VoiceIO.onSpeakingLevel`
  (speech being played). Realtime models feed both automatically from the audio stream. Without
  levels, the aura synthesises speech-like motion from the phase (listening, thinking, speaking).
- It is all `Animated` on the native thread. Levels update an `Animated.Value`, never React state,
  so the app doesn't re-render. Built-in gradients (`backgroundImage`) only; no native dependency.
  Requires the New Architecture (RN ≥ 0.76).
- It ignores touches, respects "reduce motion", and draws above your root view (native modals
  open in their own window, so it appears underneath them).

```tsx
<ScreenContextProvider glow={{ variant: 'aura', colors: ['#7C5CFF', '#22D3EE', '#FF5CA8'], durationMs: 7000 }}>
<ScreenContextProvider glow={{ variant: 'edge' }}>   // gradient flowing around the whole border
<ScreenContextProvider glow={false}>                 // off
controller.setActive(true); controller.reportVoice('listening', 0.6)   // drive it yourself
```

## Overhead

- **Idle: nothing.** No polling, timers or tree walks, and no re-renders. The provider's context
  values never change, so wrapping the app doesn't re-render it. The glow is unmounted when idle.
- **Reading the screen** happens only when the assistant is triggered and once after each action:
  one synchronous walk of the tree. About 9 ms for 19k components and 2k controls on a laptop
  (expect 3–5× that on a mid-range phone).
- **While running:** only the glow, the assistant button and components that call `useAssistant()`
  re-render, and only when the state changes (not per audio chunk). The glow animates on the native
  thread (`useNativeDriver`), so it doesn't cost JS frames.
- **No runtime dependencies.** Voice and audio adapters are opt-in examples.

## Caveats

- It reads React internals (`_reactInternals`, fiber fields). Everything is duck-typed and
  defensive, but check it again when you upgrade React.
- Handlers get a synthetic event (`nativeEvent`, `persist`, `preventDefault`…). Code that relies on
  real touch data or `event.target` refs may act differently.
- Gesture-handler-only controls (e.g. RNGH `GestureDetector` with no `onPress` prop), WebViews and
  native-only views can't be seen. Wrap them in `AIScreenAction`.
- Scrolled-out content inside a `ScrollView` that is still within the window bounds is still listed.
  Virtualized lists only list the rows they have rendered.
- The voice adapters in `examples/` and the glow are verified with unit tests only; try them on
  devices before shipping.
- On-screen detection is a heuristic. If you need a hard guarantee, gate dangerous actions in your
  own code (or in the system prompt) and don't rely on visibility.

## Development

```sh
npm test         # jest + react-test-renderer against the real RN component tree
npm run typecheck
npm run build    # -> lib/
```
