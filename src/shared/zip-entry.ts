import { crc32 } from "node:zlib";

type ZipEntry = {
  nodeStream(type?: "nodebuffer"): NodeJS.ReadableStream;
  // JSZip keeps the central-directory metadata on the internal data object.
  _data?: { crc32?: unknown; uncompressedSize?: unknown };
};

/**
 * Read one ZIP entry without letting a forged central directory expand
 * without bound. The declared size is only a hint; the stream is cut off at
 * the actual limits as well.
 */
export async function readZipEntry(
  entry: ZipEntry,
  fileLimit: number,
  totalLimit: number,
  fileMessage: string,
  totalMessage: string,
): Promise<Buffer> {
  const declared = entry._data?.uncompressedSize;
  if (typeof declared === "number" && declared > fileLimit)
    throw new Error(fileMessage);
  if (typeof declared === "number" && declared > totalLimit)
    throw new Error(totalMessage);
  const chunks: Buffer[] = [];
  let size = 0;
  let checksum = 0;
  const stream = entry.nodeStream("nodebuffer");
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  let settled = false;
  const fail = (error: Error) => {
    if (settled) return;
    settled = true;
    stream.pause();
    reject(error);
  };
  stream.on("data", (chunk: Buffer | Uint8Array | string) => {
    if (settled) return;
    try {
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (size + data.byteLength > fileLimit) throw new Error(fileMessage);
      size += data.byteLength;
      if (size > totalLimit) throw new Error(totalMessage);
      checksum = crc32(data, checksum);
      chunks.push(data);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(totalMessage));
    }
  });
  stream.once("end", () => {
    if (settled) return;
    settled = true;
    resolve();
  });
  stream.once("error", (error: Error) => fail(error));
  await promise;
  const expected = entry._data?.crc32;
  if (typeof expected === "number" && checksum >>> 0 !== expected >>> 0)
    throw new Error("Zip entry is corrupt.");
  return Buffer.concat(chunks, size);
}
