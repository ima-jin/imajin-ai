import { sign } from '@/src/lib/auth/browser-keys';

/** Use the current login key locally. No private material is sent to the kernel. */
export async function signBrokerIntent(
  input: { actorDid: string; message: string },
  expected: { brokerDid: string; didA: string; didB: string; action: string },
) {
  const intent = JSON.parse(input.message);
  const pair = [expected.didA, expected.didB].sort((a, b) => a.localeCompare(b));
  const fields = {
    purpose: 'agent.connection.broker:v1', brokerDid: expected.brokerDid,
    actorDid: input.actorDid, didA: pair[0], didB: pair[1], action: expected.action,
  };
  if (Object.entries(fields).some(([key, value]) => intent[key] !== value)) {
    throw new Error('Broker intent does not match the confirmed agents and owner.');
  }
  if (localStorage.getItem('imajin_did') !== input.actorDid) {
    throw new Error('Sign in with your identity key to connect or disconnect agents.');
  }
  let key: { privateKey?: unknown } | null;
  try {
    key = JSON.parse(localStorage.getItem('imajin_keypair') ?? 'null');
  } catch {
    throw new Error('Your signing key is unavailable. Sign in with your identity key and try again.');
  }
  if (typeof key?.privateKey !== 'string' || !/^[a-f0-9]{64}$/i.test(key.privateKey)) {
    throw new Error('Your signing key is unavailable. Sign in with your identity key and try again.');
  }
  return sign(input.message, key.privateKey);
}
