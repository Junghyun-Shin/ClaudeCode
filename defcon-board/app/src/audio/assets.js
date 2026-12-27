/**
 * The sound assets in app/audio/, as written by pipeline/audio/synth.py (48 kHz, 16 bit, stereo WAV).
 * A static table, so that the engine needs no extra request before the first sound; app/tests/audio.test.mjs
 * checks it against app/audio/manifest.json.
 */

/** Sample rate of every asset. The engine asks for an AudioContext of this rate, so nothing is resampled. */
export const SAMPLE_RATE = 48000;

/**
 * The impact files (relay, tick) begin this long before the instant their contact switches. The engine starts
 * them that much early, so that the switching instant in the file falls on the time of the event.
 */
export const LEAD_S = 0.0005;

/**
 * Sound name -> files (alternate takes) and loop points.
 *   relayOn   a panel relay pulls in: contacts close, the armature lands on the pole face
 *   relayOff  a panel relay drops out: contacts open, the armature falls back on its stop
 *   tick      the one-second stepping pulse of the timebase
 *   roomTone  ventilation rumble and transformer hum; loops between loopStart and loopEnd (seconds), the
 *             half second before and after repeats the loop so that no decoder can damage the loop points
 */
export const SOUNDS = Object.freeze({
  relayOn: Object.freeze({
    files: Object.freeze(['relay_on_1.wav', 'relay_on_2.wav', 'relay_on_3.wav', 'relay_on_4.wav', 'relay_on_5.wav']),
  }),
  relayOff: Object.freeze({
    files: Object.freeze(['relay_off_1.wav', 'relay_off_2.wav', 'relay_off_3.wav', 'relay_off_4.wav', 'relay_off_5.wav']),
  }),
  tick: Object.freeze({
    files: Object.freeze(['tick_1.wav', 'tick_2.wav', 'tick_3.wav', 'tick_4.wav', 'tick_5.wav', 'tick_6.wav']),
  }),
  roomTone: Object.freeze({
    files: Object.freeze(['room_tone.wav']),
    loopStart: 0.5,
    loopEnd: 8.5,
  }),
});
