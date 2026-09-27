const HEX = "0123456789abcdef";

export function bytesToHex(value: Uint8Array): string {
  let output = "";
  for (const byte of value) {
    output += HEX[byte >>> 4];
    output += HEX[byte & 0x0f];
  }
  return output;
}

export function hexToBytes(value: string): Uint8Array {
  if (value.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(value)) {
    throw new Error("Invalid hexadecimal string");
  }

  const output = new Uint8Array(value.length / 2);
  for (let index = 0; index < output.length; index += 1) {
    output[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  }
  return output;
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const length = parts.reduce((total, part) => total + part.length, 0);
  const output = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

export function uint32Le(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError("value must fit in an unsigned 32-bit integer");
  }
  const output = new Uint8Array(4);
  new DataView(output.buffer).setUint32(0, value, true);
  return output;
}

export function uint64Le(value: bigint | number): Uint8Array {
  const numeric = BigInt(value);
  if (numeric < 0n || numeric > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError("value must fit in an unsigned 64-bit integer");
  }
  const output = new Uint8Array(8);
  new DataView(output.buffer).setBigUint64(0, numeric, true);
  return output;
}

export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) {
    return false;
  }

  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left[index]! ^ right[index]!;
  }
  return difference === 0;
}
