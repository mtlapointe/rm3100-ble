// SLIP-style framing + CRC-16/CCITT-FALSE (Umbra MSS convention). See docs/PROTOCOL.md §2.

export const FEND = 0x7e;
export const FESC = 0x7d;
export const TFEND = 0x5e;
export const TFESC = 0x5d;
export const MAX_BODY = 128;

export function crc16(bytes, crc = 0xffff) {
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i] << 8;
    for (let b = 0; b < 8; b++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** Encode an unescaped packet (Uint8Array | number[]) into a framed Uint8Array. */
export function encode(pkt) {
  const crc = crc16(pkt);
  const out = [FEND];
  const put = (b) => {
    if (b === FEND) out.push(FESC, TFEND);
    else if (b === FESC) out.push(FESC, TFESC);
    else out.push(b);
  };
  for (const b of pkt) put(b);
  put(crc & 0xff);
  put(crc >> 8);
  out.push(FEND);
  return Uint8Array.from(out);
}

/**
 * Stream decoder. Feed arbitrary chunks with push(); returns an array of
 * CRC-valid packets (Uint8Array, CRC stripped). Bytes before the first FEND are ignored.
 */
export class Decoder {
  constructor() {
    this.buf = new Uint8Array(MAX_BODY);
    this.len = 0;
    this.esc = false;
    this.bad = false;
    this.synced = false;
    this.crcErrors = 0;
  }

  push(chunk) {
    const packets = [];
    for (let i = 0; i < chunk.length; i++) {
      let b = chunk[i];
      if (b === FEND) {
        if (this.synced && !this.bad && this.len >= 3) {
          const rx = this.buf[this.len - 2] | (this.buf[this.len - 1] << 8);
          const body = this.buf.slice(0, this.len - 2);
          if (crc16(body) === rx) packets.push(body);
          else this.crcErrors++;
        } else if (this.synced && this.bad) {
          this.crcErrors++;
        }
        this.synced = true;
        this.len = 0;
        this.esc = false;
        this.bad = false;
        continue;
      }
      if (!this.synced || this.bad) continue;
      if (b === FESC) { this.esc = true; continue; }
      if (this.esc) {
        this.esc = false;
        if (b === TFEND) b = FEND;
        else if (b === TFESC) b = FESC;
        else { this.bad = true; continue; }
      }
      if (this.len >= MAX_BODY) { this.bad = true; continue; }
      this.buf[this.len++] = b;
    }
    return packets;
  }
}
