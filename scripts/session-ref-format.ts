import { constants, zstdDecompressSync } from "node:zlib";

export const MiB = 1024 * 1024, maxChunk = 16 * MiB;
// Leave room for zstd framing and incompressible input at the hard split.
export const maxFrame = maxChunk + MiB;
export const sessionJsonl = (path: string) => path.startsWith("sessions/") && path.endsWith(".jsonl");

export function decodeFrame(frame: Buffer, length: number) {
  // The filename and the frame both come from Git. Bound the decoder before allocating output.
  if (length < 1 || length > maxChunk) throw new Error("Invalid session chunk length");
  const { buffer, engine } = zstdDecompressSync(frame, {
    maxOutputLength: length, params: { [constants.ZSTD_d_windowLogMax]: 24 }, info: true,
  });
  if (engine.bytesWritten !== frame.length || buffer.length !== length) throw new Error("Invalid session chunk frame");
  return buffer;
}
