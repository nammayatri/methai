import { floatToPcm16Base64, pcmLevel } from "../src/voice/pcm";
import { voiceAudio, type TurnEnd, type VoiceStart } from "../src/voice/voiceAudio";
import type { PcmAudioIO } from "../src/providers/realtime";

/** 100 ms of 24 kHz audio at this pcmLevel. */
const chunk = (level: number) =>
  floatToPcm16Base64(new Float32Array(2400).fill((level / 1.6) ** 2));
const SILENT = chunk(0);

function setup(turnEnd?: TurnEnd, voiceStart?: VoiceStart, muted?: () => boolean) {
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
  const onTurnEnd = jest.fn();
  const sent: string[] = [];
  const io = voiceAudio(audio, {
    voiceInterruptions: "smart",
    onBargeIn,
    onSpeech,
    turnEnd,
    voiceStart,
    muted,
    onTurnEnd,
  });
  return {
    io,
    flush,
    onBargeIn,
    onSpeech,
    onTurnEnd,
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

describe("ending the user's turn on the phone", () => {
  test("500 ms below the stop score ends the turn, once", async () => {
    const t = setup({});
    await t.start();
    t.hear(0.5, 0.9, 5);
    t.hear(0.3, 0.39, 4);
    expect(t.onTurnEnd).not.toHaveBeenCalled();
    t.hear(0.3, 0.39);
    expect(t.onTurnEnd).toHaveBeenCalledTimes(1);
    t.hear(0.3, 0.39, 20);
    expect(t.onTurnEnd).toHaveBeenCalledTimes(1);
  });

  test("loud road noise that isn't a voice still counts as quiet", async () => {
    const t = setup({});
    await t.start();
    t.hear(0.6, 0.9, 5);
    t.hear(0.6, 0.3, 5);
    expect(t.onTurnEnd).toHaveBeenCalledTimes(1);
  });

  test("a soft word between the stop and start scores keeps the turn open", async () => {
    const t = setup({});
    await t.start();
    t.hear(0.5, 0.9, 3);
    t.hear(0.3, 0.1, 4);
    t.hear(0.3, 0.4);
    t.hear(0.3, 0.1, 4);
    expect(t.onTurnEnd).not.toHaveBeenCalled();
    t.hear(0.3, 0.1);
    expect(t.onTurnEnd).toHaveBeenCalledTimes(1);
  });

  test("noise or a cough alone never ends a turn, as none began", async () => {
    const t = setup({});
    await t.start();
    t.hear(0.9, 0.2, 20);
    t.hear(0.9, 0.9);
    t.hear(0.1, 0.1, 20);
    expect(t.onTurnEnd).not.toHaveBeenCalled();
  });

  test("cutting the agent off starts a turn, ended by the quiet after it", async () => {
    const t = setup({});
    await t.start();
    t.agentTalks(0);
    t.hear(0.6, 0.95, 2);
    expect(t.onBargeIn).toHaveBeenCalledTimes(1);
    expect(t.onTurnEnd).not.toHaveBeenCalled();
    t.hear(0.1, 0.1, 5);
    expect(t.onTurnEnd).toHaveBeenCalledTimes(1);
  });

  test("the score and the silence can be set", async () => {
    const t = setup({ stopProbability: 0.2, silenceMs: 700 });
    await t.start();
    t.hear(0.5, 0.9, 3);
    t.hear(0.3, 0.3, 10);
    expect(t.onTurnEnd).not.toHaveBeenCalled();
    t.hear(0.3, 0.1, 6);
    expect(t.onTurnEnd).not.toHaveBeenCalled();
    t.hear(0.3, 0.1);
    expect(t.onTurnEnd).toHaveBeenCalledTimes(1);
  });

  test("off unless asked for", async () => {
    const t = setup();
    await t.start();
    t.hear(0.5, 0.9, 5);
    t.hear(0.1, 0.1, 20);
    expect(t.onTurnEnd).not.toHaveBeenCalled();
  });
});

describe("what counts as the user talking can be set", () => {
  test.each<[string, VoiceStart, number, number, number]>([
    ["probability", { probability: 0.8 }, 0.5, 0.7, 0.9],
    ["level", { level: 0.4 }, 0.3, 0.9, 0.9],
  ])("%s", async (_name, voiceStart, softLevel, lowVoice, highVoice) => {
    const t = setup(undefined, voiceStart);
    await t.start();
    t.hear(softLevel, lowVoice, 5);
    expect(t.onSpeech).not.toHaveBeenCalled();
    t.hear(0.5, highVoice, 2);
    expect(t.onSpeech).toHaveBeenCalledTimes(1);
  });

  test("how long", async () => {
    const t = setup(undefined, { ms: 400 });
    await t.start();
    t.hear(0.5, 0.9, 3);
    expect(t.onSpeech).not.toHaveBeenCalled();
    t.hear(0.5, 0.9);
    expect(t.onSpeech).toHaveBeenCalledTimes(1);
  });
});

describe("other people talking nearby, with the phone finding the turns", () => {
  test("the agent hears silence until the user counts as talking, then their first word too", async () => {
    const t = setup({}, { level: 0.3 });
    await t.start();
    t.hear(0.2, 0.9, 10);
    expect(t.sent).toEqual(Array(10).fill(SILENT));
    expect(t.onSpeech).not.toHaveBeenCalled();
    t.sent.length = 0;
    t.hear(0.5, 0.9, 2);
    expect(t.onSpeech).toHaveBeenCalledTimes(1);
    expect(t.sent).toEqual([SILENT, ...Array(5).fill(chunk(0.2)), chunk(0.5), chunk(0.5)]);
  });

  test("the agent hears silence again once the turn is over", async () => {
    const t = setup({});
    await t.start();
    t.hear(0.5, 0.9, 3);
    t.hear(0.05, 0.1, 5);
    expect(t.onTurnEnd).toHaveBeenCalledTimes(1);
    t.sent.length = 0;
    t.hear(0.1, 0.9, 3);
    expect(t.sent).toEqual([SILENT, SILENT, SILENT]);
  });

  test("softer than the user, they end the turn after twice the silence", async () => {
    const t = setup({});
    await t.start();
    t.hear(0.5, 0.9, 5);
    t.hear(0.25, 0.9, 9);
    expect(t.onTurnEnd).not.toHaveBeenCalled();
    t.hear(0.25, 0.9);
    expect(t.onTurnEnd).toHaveBeenCalledTimes(1);
  });

  test("a user whose voice drops for a moment keeps the turn", async () => {
    const t = setup({});
    await t.start();
    t.hear(0.6, 0.9, 5);
    t.hear(0.25, 0.9, 8);
    t.hear(0.5, 0.9, 2);
    t.hear(0.25, 0.9, 8);
    expect(t.onTurnEnd).not.toHaveBeenCalled();
  });

  test("without the phone finding the turns, everything is sent", async () => {
    const t = setup();
    await t.start();
    t.hear(0.2, 0.9, 3);
    expect(t.sent).toEqual(Array(3).fill(chunk(0.2)));
  });
});

test("muted: the agent hears silence, and nothing said meanwhile is kept for later", async () => {
  let muted = false;
  const t = setup({}, undefined, () => muted);
  await t.start();
  t.hear(0.5, 0.9, 3);
  muted = true;
  t.sent.length = 0;
  t.hear(0.6, 0.9, 10);
  expect(t.sent).toEqual(Array(10).fill(SILENT));
  expect(t.onTurnEnd).not.toHaveBeenCalled();
  muted = false;
  t.sent.length = 0;
  t.hear(0.5, 0.9, 2);
  expect(t.sent).toEqual([SILENT, chunk(0.5), chunk(0.5)]);
});

test("muted: talking over the agent does not cut it off", async () => {
  const t = setup(undefined, undefined, () => true);
  await t.start();
  t.agentTalks(0);
  t.hear(0.9, 0.9, 5);
  expect(t.onBargeIn).not.toHaveBeenCalled();
  expect(t.io.speaking()).toBe(true);
});
