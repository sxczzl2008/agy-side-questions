const decoder = new TextDecoder();

export function parseFields(bytes) {
  const fields = new Map();
  if (!bytes?.length) return fields;

  let offset = 0;
  function readVarint() {
    let value = 0n;
    for (let shift = 0n; shift < 64n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new RangeError('Invalid protobuf varint');
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) return value;
    }
    throw new RangeError('Invalid protobuf varint');
  }

  while (offset < bytes.length) {
    const tag = readVarint();
    const number = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (!number || number > 0x1fffffff) throw new RangeError('Invalid protobuf field');
    let value;
    if (wire === 0) {
      value = readVarint();
    } else {
      const length = wire === 2 ? Number(readVarint()) : { 1: 8, 5: 4 }[wire];
      if (length === undefined || length > bytes.length - offset) {
        throw new RangeError('Invalid protobuf field length or wire type');
      }
      value = bytes.subarray(offset, offset + length);
      offset += length;
    }
    const field = { wire, value };
    if (fields.has(number)) fields.get(number).push(field);
    else fields.set(number, [field]);
  }
  return fields;
}

function fieldValue(fields, number, wire) {
  return fields.get(number)?.findLast(field => field.wire === wire)?.value;
}

export function fieldBytes(fields, number) {
  return fieldValue(fields, number, 2);
}

export function fieldString(fields, number) {
  return decoder.decode(fieldBytes(fields, number));
}

export function fieldTimestamp(fields, number) {
  const bytes = fieldBytes(fields, number);
  if (!bytes) return null;
  const timestamp = parseFields(bytes);
  const seconds = BigInt.asIntN(64, fieldValue(timestamp, 1, 0) ?? 0n);
  const nanos = fieldValue(timestamp, 2, 0) ?? 0n;
  const date = new Date(Number(seconds) * 1000 + Number(nanos / 1000000n));
  return Number.isFinite(date.valueOf()) ? date.toISOString() : null;
}
