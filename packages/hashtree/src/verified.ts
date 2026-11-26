/** Provenance registry mapping an immutable Uint8Array instance to the
 * lowercase SHA-256 hex digest it has already been verified against.
 * Prevents redundant SHA-256 hashing across TcpBlobTransport -> HashtreeSource -> HashtreeReader
 * while guaranteeing unverified or mock buffers are always verified once. */
const verifiedBlobs = new WeakMap<Uint8Array, string>();

export function markVerifiedBlob(bytes: Uint8Array, hashHex: string): Uint8Array {
  verifiedBlobs.set(bytes, hashHex);
  return bytes;
}

export function isVerifiedBlob(bytes: Uint8Array, hashHex: string): boolean {
  return verifiedBlobs.get(bytes) === hashHex;
}
