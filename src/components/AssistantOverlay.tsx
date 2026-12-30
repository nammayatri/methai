import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Animated, Easing, Pressable, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { AIIgnore } from '../screen/annotations';
import { toCaptionText, typedSoFar } from '../voice/captions';
import { useAssistant } from '../screen/ScreenContextProvider';
import { background } from './style';

export interface AssistantTheme {
  /** Button fill. Two colours make a diagonal gradient. Default '#111'. */
  background?: string | [string, string];
  /** Icon colour on the button. Default '#fff'. */
  foreground?: string;
  /** Listening ring and the edge of the reply bubble. Default '#7C5CFF'. */
  accent?: string;
  /** Speech bubble. Defaults: white with near-black text. */
  bubbleBackground?: string;
  bubbleText?: string;
  fontFamily?: string;
}

export interface AssistantPosition {
  /** Screen edge the button docks to. Default 'right'. */
  side?: 'right' | 'left';
  /** Centre of the button, as a fraction of the window height. Default 0.42. */
  vertical?: number;
  /** Button height. Default 52. */
  size?: number;
}

export interface AssistantOverlayProps {
  theme?: AssistantTheme;
  position?: AssistantPosition;
  /** Idle icon. Default: a mic drawn in `theme.foreground`. */
  icon?: ReactNode;
  /** Long-press the button to type a request instead of speaking (handy on emulators). */
  typeToAsk?: boolean;
  /** Show what is being said in a bubble next to the button. Default true. */
  captions?: boolean;
  /** Typing pace of the reply in the bubble, in characters a second. Default 15. */
  captionCharsPerSecond?: number;
  /**
   * What the bubble shows while the user talks and while the request is worked on. Default: the
   * user's words. Pass short lines instead (e.g. { listening: 'Listening…', thinking: 'On it…' }) so
   * a misheard or oddly spelt transcript is never shown; leave one out to show nothing then.
   */
  heardCaptions?: { listening?: string; thinking?: string };
  /**
   * A switch under the button, while the assistant is active, between talking over it
   * ('interrupt') and taking turns ('turns'). Controlled: keep (and save) the choice in the app and
   * pass `voiceInterruptions: value === 'turns' ? 'off' : 'smart'` in the assistant config; it
   * applies at once, mid-conversation too.
   */
  interruptions?: { value: ConversationStyle; onChange: (value: ConversationStyle) => void };
  /**
   * A mute button under the main one while the assistant is active (speech-to-speech voices); the
   * main button then shows a cross, as it closes the assistant. Pass its texts; {} for English.
   */
  mute?: { mutedCaption?: string; muteLabel?: string; unmuteLabel?: string };
  /** What the bubble says for a few seconds when the session breaks off. Default: English. */
  errorCaptions?: { connectionLost?: string; other?: string };
  accessibilityLabel?: string;
}

/** 'interrupt': talking over the assistant stops it. 'turns': it always finishes, then listens. */
export type ConversationStyle = 'interrupt' | 'turns';

/**
 * The voice assistant's on-screen UI: a button docked to the screen edge (tap to start, tap while it
 * talks to skip, tap while it listens to end) and a bubble beside it with what is being said —
 * the user's words while listening, the reply typed out while it is spoken. Mount it anywhere
 * inside <ScreenContextProvider assistant={…}>; the agent never sees or presses it.
 */
export function AssistantOverlay({
  theme = {},
  position = {},
  icon,
  typeToAsk = false,
  captions = true,
  captionCharsPerSecond = 15,
  heardCaptions,
  interruptions,
  mute,
  errorCaptions,
  accessibilityLabel = 'Voice assistant',
}: AssistantOverlayProps) {
  const { state, transcript, log, toggle, submitText, available, muted, mute: muteMic, unmute, error, connectionLost } = useAssistant();
  const { height } = useWindowDimensions();
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState('');

  const size = position.size ?? 52;
  const left = position.side === 'left';
  const fg = theme.foreground ?? '#fff';
  const accent = theme.accent ?? '#7C5CFF';
  const fill = theme.background ?? '#111';
  const speaking = state === 'speaking' || state === 'greeting';
  const thinking = state === 'thinking';

  const reply = speaking ? toCaptionText([...log].reverse().find(m => m.role === 'assistant')?.text) : '';
  const shownReply = useTypewriter(reply, captionCharsPerSecond);
  const listening = state === 'listening';
  const heard = heardCaptions
    ? (listening ? heardCaptions.listening : thinking ? heardCaptions.thinking : undefined) ?? ''
    : listening || thinking
      ? transcript.trim()
      : '';
  const active = state !== 'idle' || muted;
  const failed = useBriefly(!active && error !== undefined, ERROR_SHOWN_MS);
  const errorText = connectionLost ? errorCaptions?.connectionLost ?? 'Connection lost. Tap to try again.' : errorCaptions?.other ?? 'Something went wrong. Tap to try again.';
  const caption = failed ? errorText : speaking ? shownReply : muted ? mute?.mutedCaption ?? 'Muted' : heard;

  const submit = () => {
    setTyping(false);
    setTyped('');
    submitText(typed);
  };

  // No assistant (not set up, or turned off remotely): nothing to show.
  if (!available) return null;

  return (
    <AIIgnore>
      <View
        pointerEvents="box-none"
        style={[styles.dock, left ? { left: 0, flexDirection: 'row' } : { right: 0, flexDirection: 'row-reverse' }, { top: Math.round(height * (position.vertical ?? 0.42) - size / 2) }]}
      >
        <View>
          <Pressable
            onPress={toggle}
            onLongPress={typeToAsk ? () => setTyping(t => !t) : undefined}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            accessibilityHint={!active ? 'Starts the voice assistant' : speaking ? 'Skips the rest of the answer' : 'Ends the conversation'}
            accessibilityState={{ busy: thinking }}
            hitSlop={8}
            style={({ pressed }) => [
              styles.button,
              {
                width: size + 6,
                height: size,
                ...(left
                  ? { paddingLeft: 6, borderTopRightRadius: size / 2, borderBottomRightRadius: size / 2 }
                  : { paddingRight: 6, borderTopLeftRadius: size / 2, borderBottomLeftRadius: size / 2 }),
              },
              typeof fill === 'string' ? { backgroundColor: fill } : background(`linear-gradient(135deg, ${fill[0]}, ${fill[1]})`),
              pressed && styles.pressed,
            ]}
          >
            {listening && !muted && <Pulse color={accent} size={size} />}
            {thinking ? <Dots color={fg} /> : speaking ? <View style={[styles.stop, { backgroundColor: fg }]} /> : mute && active ? <Cross color={fg} /> : icon ?? <MicGlyph color={fg} />}
          </Pressable>
          {mute && active && (
            <Pressable
              onPress={() => (muted ? unmute() : muteMic())}
              accessibilityRole="button"
              accessibilityLabel={muted ? mute.unmuteLabel ?? 'Unmute microphone' : mute.muteLabel ?? 'Mute microphone'}
              accessibilityState={{ selected: muted }}
              hitSlop={8}
              style={({ pressed }) => [
                styles.button,
                styles.mute,
                { top: size + 10, width: MUTE_SIZE, height: MUTE_SIZE, borderRadius: MUTE_SIZE / 2, backgroundColor: muted ? MUTED_COLOR : '#fff' },
                left ? { left: 6 } : { right: 6 },
                pressed && styles.pressed,
              ]}
            >
              <View style={styles.muteIcon}>
                <MicGlyph color={muted ? '#fff' : '#111'} />
                {muted && <View style={[styles.slash, { backgroundColor: '#fff', borderColor: MUTED_COLOR }]} />}
              </View>
            </Pressable>
          )}
          {interruptions && state !== 'idle' && (
            // A wide, see-through frame anchored at the button's edge, so the switch sizes to its
            // labels instead of being squeezed to the button's width.
            <View
              pointerEvents="box-none"
              style={[styles.switchFrame, { top: size + 8 + (mute ? MUTE_SIZE + 10 : 0) }, left ? { left: 4, alignItems: 'flex-start' } : { right: 4, alignItems: 'flex-end' }]}
            >
              <StyleSwitch value={interruptions.value} onChange={interruptions.onChange} accent={accent} fontFamily={theme.fontFamily} />
            </View>
          )}
        </View>
        {typing ? (
          <View style={[styles.bubble, bubbleSide(left), { backgroundColor: theme.bubbleBackground ?? '#fff' }]}>
            <TextInput
              value={typed}
              onChangeText={setTyped}
              onSubmitEditing={submit}
              placeholder="Type a request…"
              returnKeyType="send"
              autoFocus
              style={[styles.input, { color: theme.bubbleText ?? '#111', fontFamily: theme.fontFamily }]}
              accessibilityLabel="Type a request for the assistant"
            />
          </View>
        ) : (
          captions &&
          caption.length > 0 && (
            <View
              pointerEvents="none"
              accessibilityLiveRegion="polite"
              style={[
                styles.bubble,
                bubbleSide(left),
                { backgroundColor: theme.bubbleBackground ?? '#fff' },
                speaking && (left ? { borderRightWidth: 3, borderRightColor: accent } : { borderLeftWidth: 3, borderLeftColor: accent }),
              ]}
            >
              <Text numberOfLines={speaking ? 5 : 2} style={[styles.caption, { color: theme.bubbleText ?? '#111', fontFamily: theme.fontFamily }]}>
                {caption}
              </Text>
            </View>
          )
        )}
      </View>
    </AIIgnore>
  );
}

/** Interrupt ⇄ Take turns, as two segments; a tap anywhere switches. */
function StyleSwitch({
  value,
  onChange,
  accent,
  fontFamily,
}: {
  value: ConversationStyle;
  onChange: (value: ConversationStyle) => void;
  accent: string;
  fontFamily?: string;
}) {
  const interrupt = value === 'interrupt';
  return (
    <Pressable
      onPress={() => onChange(interrupt ? 'turns' : 'interrupt')}
      accessibilityRole="switch"
      accessibilityLabel="Let me interrupt the assistant"
      accessibilityState={{ checked: interrupt }}
      accessibilityHint={interrupt ? 'Switches to taking turns: it finishes before you talk' : 'Switches to interrupting: talk over it to stop it'}
      hitSlop={6}
      style={styles.switch}
    >
      {(['interrupt', 'turns'] as const).map(option => (
        <Text
          key={option}
          numberOfLines={1}
          style={[styles.switchOption, { fontFamily }, value === option ? { backgroundColor: accent, color: '#fff' } : { color: '#555' }]}
        >
          {option === 'interrupt' ? 'Interrupt' : 'Take turns'}
        </Text>
      ))}
    </Pressable>
  );
}

/** `text` revealed word by word from when it changes; '' when it is empty. */
function useTypewriter(text: string, charsPerSecond: number): string {
  const [shown, setShown] = useState('');
  useEffect(() => {
    setShown('');
    if (!text) return;
    const startedAt = Date.now();
    const timer = setInterval(() => {
      const next = typedSoFar(text, Date.now() - startedAt, charsPerSecond);
      setShown(next);
      if (next === text) clearInterval(timer);
    }, 60);
    return () => clearInterval(timer);
  }, [text, charsPerSecond]);
  return shown;
}

/** True for `ms` from when `on` becomes true. */
function useBriefly(on: boolean, ms: number): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    setOver(false);
    if (!on) return;
    const timer = setTimeout(() => setOver(true), ms);
    return () => clearTimeout(timer);
  }, [on, ms]);
  return on && !over;
}

const bubbleSide = (left: boolean) => (left ? { marginLeft: 8 } : { marginRight: 8 });

function useLoop(make: (value: Animated.Value) => Animated.CompositeAnimation): Animated.Value {
  const value = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(make(value));
    loop.start();
    return () => loop.stop();
    // Runs once per mount; `make` is a fresh closure every render.
  }, [value]);
  return value;
}

function Pulse({ color, size }: { color: string; size: number }) {
  const t = useLoop(v => Animated.timing(v, { toValue: 1, duration: 1300, easing: Easing.out(Easing.quad), useNativeDriver: true }));
  return (
    <Animated.View
      pointerEvents="none"
      style={[
        styles.ring,
        { width: size, height: size, borderRadius: size / 2, borderColor: color },
        { opacity: t.interpolate({ inputRange: [0, 1], outputRange: [0.5, 0] }), transform: [{ scale: t.interpolate({ inputRange: [0, 1], outputRange: [1, 1.7] }) }] },
      ]}
    />
  );
}

function Dots({ color }: { color: string }) {
  const t = useLoop(v => Animated.timing(v, { toValue: 1, duration: 900, easing: Easing.linear, useNativeDriver: true }));
  return (
    <View style={styles.dots}>
      {[0, 1, 2].map(i => (
        <Animated.View
          key={i}
          style={[
            styles.dot,
            { backgroundColor: color },
            // Each dot peaks a third of a cycle after the previous one.
            { opacity: t.interpolate({ inputRange: [0, 0.33, 0.66, 1], outputRange: [i === 0 ? 1 : 0.25, i === 1 ? 1 : 0.25, i === 2 ? 1 : 0.25, i === 0 ? 1 : 0.25] }) },
          ]}
        />
      ))}
    </View>
  );
}

/** A microphone made of views, so the library needs no icon or SVG dependency. */
function MicGlyph({ color }: { color: string }) {
  return (
    <View style={styles.mic}>
      <View style={[styles.micHead, { backgroundColor: color }]} />
      <View style={[styles.micCup, { borderColor: color }]} />
      <View style={[styles.micStem, { backgroundColor: color }]} />
      <View style={[styles.micBase, { backgroundColor: color }]} />
    </View>
  );
}

function Cross({ color }: { color: string }) {
  return (
    <View style={styles.cross}>
      <View style={[styles.crossBar, { backgroundColor: color, transform: [{ rotate: '45deg' }] }]} />
      <View style={[styles.crossBar, { backgroundColor: color, transform: [{ rotate: '-45deg' }] }]} />
    </View>
  );
}

const ERROR_SHOWN_MS = 8000;
const MUTE_SIZE = 44;
const MUTED_COLOR = '#D92D20';

const styles = StyleSheet.create({
  mute: { position: 'absolute' },
  muteIcon: { alignItems: 'center', justifyContent: 'center', transform: [{ scale: 0.8 }] },
  slash: { position: 'absolute', width: 32, height: 5, borderWidth: 1, borderRadius: 3, transform: [{ rotate: '45deg' }] },
  cross: { width: 20, height: 20, alignItems: 'center', justifyContent: 'center' },
  crossBar: { position: 'absolute', width: 20, height: 2.5, borderRadius: 2 },
  dock: { position: 'absolute', alignItems: 'center', zIndex: 2147483646 },
  button: {
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 6,
    shadowColor: '#000',
    shadowOpacity: 0.2,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
  },
  pressed: { opacity: 0.85 },
  ring: { position: 'absolute', borderWidth: 3 },
  dots: { flexDirection: 'row', gap: 4 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  stop: { width: 14, height: 14, borderRadius: 3 },
  mic: { width: 20, height: 26 },
  micHead: { position: 'absolute', left: 5, top: 0, width: 10, height: 15, borderRadius: 5 },
  micCup: { position: 'absolute', left: 1, top: 7, width: 18, height: 12, borderWidth: 2, borderTopWidth: 0, borderBottomLeftRadius: 9, borderBottomRightRadius: 9 },
  micStem: { position: 'absolute', left: 9, top: 19, width: 2, height: 5 },
  micBase: { position: 'absolute', left: 5, top: 24, width: 10, height: 2, borderRadius: 1 },
  bubble: {
    maxWidth: 260,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 14,
    elevation: 4,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
  },
  caption: { fontSize: 15, lineHeight: 21 },
  switchFrame: { position: 'absolute', width: 320 },
  switch: {
    flexDirection: 'row',
    padding: 2,
    borderRadius: 14,
    backgroundColor: '#fff',
    elevation: 4,
    shadowColor: '#000',
    shadowOpacity: 0.15,
    shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 },
  },
  switchOption: { fontSize: 12, fontWeight: '600', paddingHorizontal: 9, paddingVertical: 4, borderRadius: 12, overflow: 'hidden' },
  input: { minWidth: 200, paddingVertical: 4, fontSize: 15 },
});
