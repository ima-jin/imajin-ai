import { generateKeyPairSync } from 'node:crypto';
import { Buffer } from 'node:buffer';

export function sshField(value) {
  const bytes = Buffer.from(value);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);
  return Buffer.concat([size, bytes]);
}

function mpint(value) {
  const bytes = Buffer.from(value, 'base64url');
  return bytes[0] > 127 ? Buffer.concat([Buffer.alloc(1), bytes]) : bytes;
}

/** Generate only public fixture output; no private material serialized or snapshotted. */
export function publicSshKey(type = 'ed25519', options = {}) {
  const jwk = generateKeyPairSync(type, options).publicKey.export({ format: 'jwk' });
  let algorithm = 'ssh-ed25519';
  let fields = type === 'ed25519' ? [Buffer.from(jwk.x, 'base64url')] : [];
  if (type === 'rsa') {
    algorithm = 'ssh-rsa'; fields = [mpint(jwk.e), mpint(jwk.n)];
  } else if (type === 'ec') {
    const curve = { 'P-256': 'nistp256', 'P-384': 'nistp384', 'P-521': 'nistp521' }[jwk.crv];
    algorithm = `ecdsa-sha2-${curve}`;
    fields = [Buffer.from(curve), Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')])];
  }
  return `${algorithm} ${Buffer.concat([sshField(algorithm), ...fields.map(sshField)]).toString('base64')}`;
}
