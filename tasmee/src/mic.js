/**
 * The microphone as the model wants it: 16 kHz mono floats, with the browser's voice
 * processing off. The model was trained on unprocessed recitation, and noise suppression and
 * automatic gain distort the low-energy tails of consonants.
 *
 *     const mic = await openMicrophone((samples) => checker.feed(samples));
 *     ...
 *     mic.close();
 *
 * Call it from a click or a key press: a browser lets a page start audio only then.
 */
import { Resampler } from "./resample.js";

export const RATE = 16000;

/**
 * Opens the microphone and calls onSamples with each Float32Array of 16 kHz audio (about
 * 50 ms at a time). Rejects when there is no microphone or the user refuses it.
 * options.deviceId picks one; options.worklet is where mic-worklet.js is served, when a
 * bundler has moved it.
 */
export async function openMicrophone(onSamples, options = {}) {
  if (!globalThis.navigator?.mediaDevices?.getUserMedia) throw new Error("no microphone here (a page needs https or localhost)");
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
      ...(options.deviceId ? { deviceId: { exact: options.deviceId } } : {}),
    },
  });
  const Context = globalThis.AudioContext ?? globalThis.webkitAudioContext;
  let context = null, source = null;
  try {
    // At the model's rate when the browser will resample for us; some refuse a context at
    // one rate fed by a device at another, and then we resample ourselves.
    try {
      context = new Context({ sampleRate: RATE, latencyHint: "interactive" });
      source = context.createMediaStreamSource(stream);
    } catch {
      await context?.close().catch(() => {});
      context = new Context({ latencyHint: "interactive" });
      source = context.createMediaStreamSource(stream);
    }
    await context.audioWorklet.addModule(options.worklet ?? new URL("./mic-worklet.js", import.meta.url));
    const node = new AudioWorkletNode(context, "tasmee-mic", {
      numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit", channelInterpretation: "speakers",
    });
    const resampler = context.sampleRate === RATE ? null : new Resampler(context.sampleRate, RATE);
    let open = true;
    node.port.onmessage = ({ data }) => {
      if (!open) return;
      const samples = resampler ? resampler.process(data) : data;
      if (samples.length) onSamples(samples);
    };
    source.connect(node);
    if (context.state === "suspended") await context.resume();
    return {
      /** The device's own rate; what onSamples gets is always 16 kHz. */
      deviceRate: context.sampleRate,
      close() {
        if (!open) return;
        open = false;
        node.port.onmessage = null;
        source.disconnect();
        for (const track of stream.getTracks()) track.stop();
        context.close().catch(() => {});
      },
    };
  } catch (e) {
    for (const track of stream.getTracks()) track.stop();
    await context?.close().catch(() => {});
    throw e;
  }
}
