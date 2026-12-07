export const MAX_FRAME_BYTES = 4096;

export function parseHex(input: string): Uint8Array {
  const groups = input.trim().split(/[\s,;:_-]+/);
  const bytes: number[] = [];
  for (const group of groups) {
    const digits = group.replace(/^0x/i, '');
    if (!/^(?:[\da-f]{2})+$/i.test(digits)) {
      throw new Error('HEX data must contain complete byte pairs, for example: 01 0A FF.');
    }
    for (let index = 0; index < digits.length; index += 2) {
      bytes.push(Number.parseInt(digits.slice(index, index + 2), 16));
    }
  }
  return Uint8Array.from(bytes);
}

export function alignFields(fields: string[], labels: string[], values: number[]) {
  const sample = new Map(labels.map((label, index) => [label, values[index]]));
  const known = new Set(fields);
  const added = [...sample.keys()].filter((label) => !known.has(label));
  const ordered = added.length ? [...fields, ...added] : fields;
  return { fields: ordered, values: ordered.map((label) => sample.get(label) ?? NaN) };
}

export class SerialFramer {
  private pending: number[] = [];
  private truncated = false;

  get fragment(): readonly number[] {
    return this.pending;
  }

  push(bytes: Uint8Array, emit: (bytes: number[], complete: boolean) => void) {
    for (const byte of bytes) {
      if (byte === 10 || byte === 13) {
        this.pending.push(byte);
        emit(this.take(), !this.truncated);
        this.truncated = false;
      } else {
        if (this.pending.length === MAX_FRAME_BYTES) {
          emit(this.take(), false);
          this.truncated = true;
        }
        this.pending.push(byte);
      }
    }
  }

  take() {
    const bytes = this.pending;
    this.pending = [];
    return bytes;
  }

  clear() {
    this.truncated = this.truncated || this.pending.length > 0;
    return this.take();
  }
}
