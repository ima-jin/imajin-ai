import { db } from '@/src/db';
import { listProfileSshKeys } from '@/src/lib/profile/ssh-keys';
import { controllersOf } from './agent-controllers';

/** Personal owner, active employee, org owners/admins, and explicit runtime operators. */
export async function boxAccessKeys(ownerDid: string, agentDid: string, reader: Pick<typeof db, 'select'> = db) {
  const resolved = await controllersOf(agentDid, reader);
  if (!resolved || resolved.ownerDid !== ownerDid) return [];
  const keys = await Promise.all([...resolved.controllers.keys()].map(did => listProfileSshKeys(did, reader)));
  return [...new Set(keys.flat().map(key => key.publicKey))].sort((a, b) => a.localeCompare(b, 'en'));
}
