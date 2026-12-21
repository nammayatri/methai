import { floatToPcm16Base64, pcmLevel } from "../src/voice/pcm";
import { voiceAudio } from "../src/voice/voiceAudio";
import type { PcmAudioIO } from "../src/providers/realtime";

/** 100 ms of 24 kHz audio at this pcmLevel. */
const chunk = (level: number) =>
  floatToPcm16Base64(new Float32Array(2400).fill((level / 1.6) ** 2));
const SILENT = chunk(0);

function setup() {
  let mic: ((c: string, voice?: number) => void) | undefined;
  const flush = jest.fn();
  const audio: PcmAudioIO = {
    startCapture: async (cb) => {
      mic = cb;
    },
    stopCapture: async () => {},
    play: () => {},
    flush,
    drained: async () => {},
    close: async () => {},
  };
  const onBargeIn = jest.fn();
  const onSpeech = jest.fn();
  const sent: string[] = [];
  const io = voiceAudio(audio, {
    voiceInterruptions: "smart",
    onBargeIn,
    onSpeech,
  });
  return {
    io,
    flush,
    onBargeIn,
    onSpeech,
    sent,
    start: () => io.startMic((c) => sent.push(c)),
    hear: (level: number, voice?: number, times = 1) => {
      for (let i = 0; i < times; i++) mic!(chunk(level), voice);
    },
    /** The agent talks (10 s queued); the mic learns its echo: a voice, at 0.2 against its 0.6. */
    agentTalks: (voice?: number) => {
      io.play(
        floatToPcm16Base64(new Float32Array(240000).fill((0.6 / 1.6) ** 2)),
      );
      for (let i = 0; i < 10; i++)
        mic!(chunk(0.2), voice === undefined ? undefined : 0.9);
    },
  };
}

test("the test chunks have the loudness they claim", () => {
  expect(pcmLevel(chunk(0.5))).toBeCloseTo(0.5, 2);
});

describe("with a voice detector", () => {
  test("a horn over the agent, however loud, does not cut it off", async () => {
    const t = setup();
    await t.start();
    t.agentTalks(0);
    t.hear(0.9, 0.05, 5);
    expect(t.onBargeIn).not.toHaveBeenCalled();
    expect(t.flush).not.toHaveBeenCalled();
    expect(t.io.speaking()).toBe(true);
  });

  test("the rider talking over the agent cuts it off after 200 ms and their words go on", async () => {
    const t = setup();
    await t.start();
    t.agentTalks(0);
    t.sent.length = 0;
    t.hear(0.6, 0.95);
    expect(t.onBargeIn).not.toHaveBeenCalled();
    t.hear(0.6, 0.95);
    expect(t.onBargeIn).toHaveBeenCalledTimes(1);
    expect(t.flush).toHaveBeenCalled();
    expect(t.io.speaking()).toBe(false);
    // Held back while the agent talked (as silence), then handed over: the echo and their first words.
    expect(t.sent.slice(0, 2)).toEqual([SILENT, SILENT]);
    expect(t.sent.slice(2)).toContain(chunk(0.6));
  });

  test("the agent's own echo is a voice too, but no louder than usual: no cut-off", async () => {
    const t = setup();
    await t.start();
    t.agentTalks(0);
    t.hear(0.25, 0.95, 5);
    expect(t.onBargeIn).not.toHaveBeenCalled();
  });

  test("a quiet rider counts as speech; loud noise does not", async () => {
    const t = setup();
    await t.start();
    t.hear(0.7, 0.1, 5);
    expect(t.onSpeech).not.toHaveBeenCalled();
    t.hear(0.2, 0.9, 2);
    expect(t.onSpeech).toHaveBeenCalledTimes(1);
  });

  test("a voice too quiet to be the rider (below 0.15) is ignored", async () => {
    const t = setup();
    await t.start();
    t.hear(0.1, 0.99, 5);
    expect(t.onSpeech).not.toHaveBeenCalled();
  });
});

describe("without one (no voice, or -1 when the model is missing): loudness, as before", () => {
  test.each([undefined, -1])(
    "voice %p: a loud noise over the agent cuts it off after 300 ms",
    async (voice) => {
      const t = setup();
      await t.start();
      t.agentTalks();
      t.hear(0.9, voice, 2);
      expect(t.onBargeIn).not.toHaveBeenCalled();
      t.hear(0.9, voice);
      expect(t.onBargeIn).toHaveBeenCalledTimes(1);
    },
  );

  test("a quiet rider is not heard", async () => {
    const t = setup();
    await t.start();
    t.hear(0.2, undefined, 5);
    expect(t.onSpeech).not.toHaveBeenCalled();
    t.hear(0.5, undefined, 3);
    expect(t.onSpeech).toHaveBeenCalledTimes(1);
  });
});
