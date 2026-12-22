/** Keep complete UTF-8 code points while fitting a prompt budget. */
export function clipContextText(value: string, maxBytes: number, keepTail = false): string {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length <= maxBytes) return value;
  const marker = '…';
  const payload = maxBytes - new TextEncoder().encode(marker).length;
  if (payload <= 0) return '';
  const tail = keepTail ? Math.floor(payload / 3) : 0;
  let end = payload - tail;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  const decoder = new TextDecoder();
  if (!tail) return decoder.decode(bytes.subarray(0, end)) + marker;
  let start = bytes.length - tail;
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return decoder.decode(bytes.subarray(0, end)) + marker + decoder.decode(bytes.subarray(start));
}
