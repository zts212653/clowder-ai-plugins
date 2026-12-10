const recordLimit = 64 * 1024 * 1024;
const blockSize = 64 * 1024;

/** Decode complete records from a byte stream, with a limit on each record's wire size. */
export async function* readNdjson(chunks, maxRecordBytes = recordLimit) {
  let blocks = [];
  let size = 0;
  let written = 0;

  function complete(fragment) {
    const length = size + fragment.length;
    if (length > maxRecordBytes) throw new Error('Native protocol record exceeds its byte limit');
    const line = (size
      ? Buffer.concat([...blocks.slice(0, -1), blocks.at(-1).subarray(0, written), fragment], length)
      : fragment
    ).toString('utf8').trim();
    blocks = [];
    size = 0;
    written = 0;
    return line;
  }

  for await (const chunk of chunks) {
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      const line = complete(bytes.subarray(start, end));
      if (line) yield JSON.parse(line);
      start = end + 1;
    }
    size += bytes.length - start;
    if (size > maxRecordBytes) throw new Error('Native protocol record exceeds its byte limit');
    while (start < bytes.length) {
      let tail = blocks.at(-1);
      if (!tail || written === tail.length) {
        tail = Buffer.allocUnsafe(Math.min(blockSize, maxRecordBytes));
        blocks.push(tail);
        written = 0;
      }
      const count = bytes.copy(tail, written, start);
      written += count;
      start += count;
    }
  }
  const line = complete(Buffer.alloc(0));
  if (line) yield JSON.parse(line);
}
