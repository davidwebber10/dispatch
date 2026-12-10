// The microphone of a pipeline voice session (src/components/voice/pipeline.ts). It gives the page the
// samples in blocks of 1024 (about 21 ms at 48 kHz); the page resamples them to 24 kHz PCM16.
// A file of the app's own origin, not a Blob URL: the app's Content-Security-Policy (script-src 'self')
// also applies to worklets.
class DispatchVoiceMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(1024);
    this.fill = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      let i = 0;
      while (i < ch.length) {
        const n = Math.min(ch.length - i, this.buf.length - this.fill);
        this.buf.set(ch.subarray(i, i + n), this.fill);
        this.fill += n;
        i += n;
        if (this.fill === this.buf.length) {
          this.port.postMessage(this.buf);
          this.buf = new Float32Array(1024);
          this.fill = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('dispatch-voice-mic', DispatchVoiceMic);
