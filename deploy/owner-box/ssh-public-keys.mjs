import { createHash, createPublicKey, ECDH } from 'node:crypto';
import { Buffer } from 'node:buffer';

const invalid = () => new Error('Use one OpenSSH public key: ed25519, ecdsa, or RSA of at least 3072 bits; never a private key');

function reader(wire) {
  let offset = 0;
  return {
    take() {
      if (offset + 4 > wire.length) throw invalid();
      const size = wire.readUInt32BE(offset);
      offset += 4;
      if (size > wire.length - offset) throw invalid();
      const value = wire.subarray(offset, offset + size);
      offset += size;
      return value;
    },
    done: () => offset === wire.length,
  };
}

function positiveInteger(bytes) {
  if (!bytes.length || bytes[0] > 127 || (bytes[0] === 0 && (bytes.length === 1 || bytes[1] < 128))) throw invalid();
  return bytes[0] === 0 ? bytes.subarray(1) : bytes;
}

function rsaKey(read) {
  const exponent = positiveInteger(read.take());
  const modulus = positiveInteger(read.take());
  const bits = (modulus.length - 1) * 8 + (32 - Math.clz32(modulus[0]));
  if (bits < 3072 || bits > 16384 || exponent.length > 8
    || !(exponent.at(-1) & 1) || !(modulus.at(-1) & 1)
    || (exponent.length === 1 && exponent[0] < 3)) throw invalid();
  createPublicKey({ format: 'jwk', key: { kty: 'RSA', e: exponent.toString('base64url'), n: modulus.toString('base64url') } });
}

function ecKey(algorithm, read) {
  const curves = {
    nistp256: ['prime256v1', 'P-256', 32],
    nistp384: ['secp384r1', 'P-384', 48],
    nistp521: ['secp521r1', 'P-521', 66],
  };
  const curve = read.take().toString();
  const details = curves[curve];
  if (!details || algorithm !== `ecdsa-sha2-${curve}`) throw invalid();
  const [openssl, crv, size] = details;
  const point = read.take();
  if (point.length !== 1 + size * 2 || point[0] !== 4) throw invalid();
  ECDH.convertKey(point, openssl, undefined, undefined, 'uncompressed');
  createPublicKey({ format: 'jwk', key: { kty: 'EC', crv,
    x: point.subarray(1, size + 1).toString('base64url'), y: point.subarray(size + 1).toString('base64url') } });
}

/** Canonical key material only: comments/options never become an access directive or stored data. */
export function parseProfileSshKey(value) {
  if (typeof value !== 'string' || value.length > 8192 || /private[\s_-]*key/i.test(value)
    || /[\r\n\0]/.test(value)) throw invalid();
  const parts = value.trim().split(/[ \t]+/);
  const [algorithm, encoded] = parts;
  if (!['ssh-ed25519', 'ssh-rsa', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521'].includes(algorithm)
    || !encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw invalid();
  const wire = Buffer.from(encoded, 'base64');
  if (wire.toString('base64') !== encoded) throw invalid();
  const read = reader(wire);
  if (read.take().toString() !== algorithm) throw invalid();
  try {
    if (algorithm === 'ssh-rsa') rsaKey(read);
    else if (algorithm.startsWith('ecdsa-')) ecKey(algorithm, read);
    else {
      const key = read.take();
      if (key.length !== 32) throw invalid();
      createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: key.toString('base64url') } });
    }
    if (!read.done()) throw invalid();
  } catch { throw invalid(); }
  return { publicKey: `${algorithm} ${encoded}`, algorithm,
    fingerprint: `SHA256:${createHash('sha256').update(wire).digest('base64').replaceAll('=', '')}` };
}
