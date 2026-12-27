/**
 * Reader for WAV (RIFF) files: linear PCM with 8, 16, 24 or 32 bits and IEEE float with 32 or 64 bits, any
 * number of channels. No DOM, no dependencies: the audio engine uses it to get the samples exactly as stored
 * (no resampling, the same result in every browser), the tests use it under Node.
 */

export class WavError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WavError';
  }
}

const FORMAT_PCM = 1;
const FORMAT_FLOAT = 3;
const FORMAT_EXTENSIBLE = 0xfffe;

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * @param {ArrayBuffer | ArrayBufferView} data the whole file
 * @returns {{ sampleRate: number, channels: number, frames: number, bitsPerSample: number,
 *             format: 'pcm' | 'float', duration: number, channelData: Float32Array[] }}
 *          samples are scaled to [-1, 1): an integer sample s of N bits becomes s / 2^(N-1)
 */
export function parseWav(data) {
  let bytes;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  else throw new WavError('parseWav needs an ArrayBuffer or a typed array');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (bytes.length < 12 || tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new WavError('not a RIFF/WAVE file');

  let fmt = null;
  let dataOffset = -1;
  let dataLength = 0;
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const id = tag(pos);
    const size = view.getUint32(pos + 4, true);
    const body = pos + 8;
    if (id === 'fmt ') {
      if (size < 16 || body + 16 > bytes.length) throw new WavError('truncated fmt chunk');
      fmt = {
        format: view.getUint16(body, true),
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        blockAlign: view.getUint16(body + 12, true),
        bits: view.getUint16(body + 14, true),
      };
      // WAVE_FORMAT_EXTENSIBLE: the real format is the first field of the sub-format GUID
      if (fmt.format === FORMAT_EXTENSIBLE && size >= 40 && body + 26 <= bytes.length) fmt.format = view.getUint16(body + 24, true);
    } else if (id === 'data') {
      dataOffset = body;
      dataLength = Math.min(size, bytes.length - body); // a stream writer may leave 0xFFFFFFFF or a short file
      break;
    }
    pos = body + size + (size & 1);
  }
  if (!fmt) throw new WavError('no fmt chunk before the data');
  if (dataOffset < 0) throw new WavError('no data chunk');
  const { format, channels, sampleRate, bits } = fmt;
  if (channels < 1 || channels > 32) throw new WavError(`unsupported channel count ${channels}`);
  if (!(sampleRate >= 1000 && sampleRate <= 768000)) throw new WavError(`unsupported sample rate ${sampleRate}`);
  const isPcm = format === FORMAT_PCM && (bits === 8 || bits === 16 || bits === 24 || bits === 32);
  const isFloat = format === FORMAT_FLOAT && (bits === 32 || bits === 64);
  if (!isPcm && !isFloat) throw new WavError(`unsupported sample format (tag ${format}, ${bits} bit)`);
  const bytesPerSample = bits / 8;
  const frameBytes = bytesPerSample * channels;
  if (fmt.blockAlign && fmt.blockAlign !== frameBytes) throw new WavError(`block align ${fmt.blockAlign} does not match ${channels} x ${bits} bit`);
  const frames = Math.floor(dataLength / frameBytes);
  const channelData = [];
  for (let c = 0; c < channels; c++) channelData.push(new Float32Array(frames));

  const start = bytes.byteOffset + dataOffset;
  if (isPcm && bits === 16 && LITTLE_ENDIAN && start % 2 === 0) {
    // the common case, without a DataView call per sample
    const pcm = new Int16Array(bytes.buffer, start, frames * channels);
    for (let c = 0; c < channels; c++) {
      const out = channelData[c];
      for (let i = 0, j = c; i < frames; i++, j += channels) out[i] = pcm[j] / 32768;
    }
  } else {
    for (let c = 0; c < channels; c++) {
      const out = channelData[c];
      let o = dataOffset + c * bytesPerSample;
      for (let i = 0; i < frames; i++, o += frameBytes) {
        let v;
        if (isFloat) v = bits === 32 ? view.getFloat32(o, true) : view.getFloat64(o, true);
        else if (bits === 16) v = view.getInt16(o, true) / 32768;
        else if (bits === 8) v = (bytes[o] - 128) / 128; // 8 bit WAV is unsigned
        else if (bits === 24) v = (((bytes[o + 2] << 24) >> 8) | (bytes[o + 1] << 8) | bytes[o]) / 8388608;
        else v = view.getInt32(o, true) / 2147483648;
        out[i] = v;
      }
    }
  }
  return {
    sampleRate,
    channels,
    frames,
    bitsPerSample: bits,
    format: isFloat ? 'float' : 'pcm',
    duration: frames / sampleRate,
    channelData,
  };
}
