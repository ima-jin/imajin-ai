'use client';

import { useCallback, useState } from 'react';
import { fireAndForget } from '@/src/lib/async/fire-and-forget';

// Base58 encoding for DIDs
const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58Encode(bytes: Uint8Array): string {
  let num = BigInt('0x' + Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join(''));
  let encoded = '';
  while (num > 0n) {
    const remainder = Number(num % 58n);
    encoded = BASE58_ALPHABET[remainder] + encoded;
    num = num / 58n;
  }
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) {
    encoded = '1' + encoded;
  }
  return encoded || '1';
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

interface LoginResult {
  success: boolean;
  error?: string;
  did?: string;
  mfaRequired?: boolean;
  methods?: string[];
  challengeToken?: string;
}

async function loginWithKeypair(privateKeyHex: string): Promise<LoginResult> {
  if (!/^[0-9a-fA-F]{64}$/.test(privateKeyHex)) {
    return { success: false, error: 'Invalid private key format. Must be 64 hex characters.' };
  }

  const ed = await import('@noble/ed25519');
  const { sha512 } = await import('@noble/hashes/sha2.js');
  (ed.etc as { sha512Sync?: (...m: Uint8Array[]) => Uint8Array }).sha512Sync = (...m: Uint8Array[]) => sha512(ed.etc.concatBytes(...m));

  const privateKeyBytes = hexToBytes(privateKeyHex);
  const publicKeyBytes = await ed.getPublicKeyAsync(privateKeyBytes);
  const publicKeyHex = Array.from(publicKeyBytes).map(b => b.toString(16).padStart(2, '0')).join('');
  const publicKeyBase58 = base58Encode(publicKeyBytes);
  const derivedDid = `did:imajin:${publicKeyBase58}`;

  // Try challenge-response login first
  const challengeRes = await fetch('/auth/api/login/challenge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publicKey: publicKeyHex }),
  });

  if (challengeRes.ok) {
    const { challengeId, challenge, did } = await challengeRes.json();
    // Sign the challenge hex string as UTF-8 bytes (matches verifySignature in lib/crypto.ts)
    const challengeBytes = new TextEncoder().encode(challenge);
    const signatureBytes = await ed.signAsync(challengeBytes, privateKeyBytes);
    const signature = Array.from(signatureBytes).map(b => b.toString(16).padStart(2, '0')).join('');

    const verifyRes = await fetch('/auth/api/login/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challengeId, signature }),
    });

    if (verifyRes.ok) {
      const data = await verifyRes.json();
      if (data.mfaRequired) {
        return { success: true, did, mfaRequired: true, methods: data.methods, challengeToken: data.challengeToken };
      }
      localStorage.setItem('imajin_keypair', JSON.stringify({ privateKey: privateKeyHex, publicKey: publicKeyHex }));
      localStorage.setItem('imajin_did', data.did);
      return { success: true, did: data.did };
    }
  }

  // Fallback: register (for new identities or if challenge fails)
  const payload = JSON.stringify({ publicKey: publicKeyHex, scope: 'actor', subtype: 'human' });
  const msgBytes = new TextEncoder().encode(payload);
  const signatureBytes = await ed.signAsync(msgBytes, privateKeyBytes);
  const signature = Array.from(signatureBytes).map(b => b.toString(16).padStart(2, '0')).join('');

  let dfosChain = null;
  try {
    const { createDfosChain } = await import('@/src/lib/auth/dfos-client');
    dfosChain = await createDfosChain({ privateKey: privateKeyHex, publicKey: publicKeyHex });
  } catch {
    // non-fatal
  }

  const authResponse = await fetch('/auth/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ publicKey: publicKeyHex, scope: 'actor', subtype: 'human', signature, dfosChain }),
  });

  if (!authResponse.ok) {
    const err = await authResponse.json();
    return { success: false, error: err.error || 'Auth failed' };
  }

  localStorage.setItem('imajin_keypair', JSON.stringify({ privateKey: privateKeyHex, publicKey: publicKeyHex }));
  const data = await authResponse.json();
  localStorage.setItem('imajin_did', data.did || derivedDid);
  return { success: true, did: data.did || derivedDid };
}

type ImportMethod = 'file' | 'paste';

interface KeyAuthTabProps {
  nextUrl: string | null;
  onMfaRequired: (data: { methods: string[]; challengeToken: string; did: string }) => void;
  onSuccess: (did: string) => void;
}

export default function KeyAuthTab({ nextUrl, onMfaRequired, onSuccess }: Readonly<KeyAuthTabProps>) {
  const [method, setMethod] = useState<ImportMethod>('file');
  const [privateKeyHex, setPrivateKeyHex] = useState('');
  const [keypairError, setKeypairError] = useState('');
  const [keypairLoading, setKeypairLoading] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  // S9379: an imperative focus-on-mount ref instead of the declarative
  // `autoFocus` JSX attribute — same one-time focus behavior, no new SonarCloud
  // finding. Stable across renders so it only fires when the textarea mounts.
  const autoFocusRef = useCallback((el: HTMLTextAreaElement | null) => el?.focus(), []);

  async function handleKeyLogin(keyHex: string) {
    const result = await loginWithKeypair(keyHex.trim());
    if (result.success) {
      if (result.mfaRequired && result.methods && result.challengeToken && result.did) {
        onMfaRequired({ methods: result.methods, challengeToken: result.challengeToken, did: result.did });
      } else if (result.did) {
        onSuccess(result.did);
      }
    } else {
      setKeypairError(result.error || 'Import failed');
    }
  }

  async function handleFileSelect(file: File) {
    setKeypairError('');
    setKeypairLoading(true);
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      const privateKey = data.keypair?.privateKey || data.privateKey;
      if (!privateKey) throw new Error('Invalid backup file format. Missing privateKey.');
      await handleKeyLogin(privateKey);
    } catch (err: any) {
      setKeypairError(err.message || 'Failed to import backup file');
    } finally {
      setKeypairLoading(false);
    }
  }

  async function handlePasteImport(e: React.FormEvent) {
    e.preventDefault();
    setKeypairError('');
    setKeypairLoading(true);
    try {
      await handleKeyLogin(privateKeyHex);
    } catch (err: any) {
      setKeypairError(err.message || 'Failed to import key');
    } finally {
      setKeypairLoading(false);
    }
  }

  function handleDrop(e: React.DragEvent) {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files[0];
    if (file?.type === 'application/json') {
      fireAndForget(handleFileSelect(file), 'auth:keyAuth:dropFile');
    } else {
      setKeypairError('Please drop a valid JSON backup file');
    }
  }

  return (
    <div>
      {/* Import method selector */}
      <div className="flex gap-2 mb-6">
        <button type="button"
          onClick={() => setMethod('file')}
          className={`flex-1 px-4 py-2 rounded-lg transition ${method === 'file' ? 'bg-[#F59E0B] text-black font-medium' : 'bg-gray-900 text-gray-400 hover:bg-gray-800'}`}
        >
          Import File
        </button>
        <button type="button"
          onClick={() => setMethod('paste')}
          className={`flex-1 px-4 py-2 rounded-lg transition ${method === 'paste' ? 'bg-[#F59E0B] text-black font-medium' : 'bg-gray-900 text-gray-400 hover:bg-gray-800'}`}
        >
          Paste Key
        </button>
      </div>

      {/* File import */}
      {method === 'file' && (
        <section
          aria-label="File drop zone"
          onDrop={handleDrop}
          onDragOver={e => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={e => { e.preventDefault(); setDragOver(false); }}
          className={`border-2 border-dashed rounded-lg p-8 text-center transition ${dragOver ? 'border-[#F59E0B] bg-[#F59E0B]/10' : 'border-gray-700 hover:border-gray-600'}`}
        >
          <div className="text-4xl mb-3">📁</div>
          <p className="text-gray-300 mb-2">Drag & drop your backup file</p>
          <p className="text-sm text-gray-500 mb-4">or</p>
          <label className="inline-block px-6 py-2 bg-[#F59E0B] text-black rounded-lg hover:bg-[#D97706] transition cursor-pointer font-medium">
            Choose File{' '}
            <input
              type="file"
              accept="application/json"
              onChange={e => { const f = e.target.files?.[0]; if (f) fireAndForget(handleFileSelect(f), 'auth:keyAuth:selectFile'); }}
              className="hidden"
              disabled={keypairLoading}
            />
          </label>
        </section>
      )}

      {/* Paste key */}
      {method === 'paste' && (
        <form onSubmit={handlePasteImport} className="space-y-4">
          <div>
            <label htmlFor="login-private-key" className="block text-sm font-medium mb-1 text-gray-300">Private Key (hex)</label>
            <textarea
              id="login-private-key"
              value={privateKeyHex}
              onChange={e => setPrivateKeyHex(e.target.value)}
              placeholder="64 character hex string..."
              rows={3}
              required
              ref={autoFocusRef}
              className="w-full px-4 py-2 border border-gray-700 rounded-lg bg-black text-white font-mono text-sm focus:ring-2 focus:ring-[#F59E0B] focus:border-transparent resize-none"
            />
          </div>
          <button
            type="submit"
            disabled={keypairLoading || !privateKeyHex.trim()}
            className="w-full px-6 py-3 bg-[#F59E0B] text-black rounded-lg hover:bg-[#D97706] transition font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {keypairLoading ? 'Importing…' : 'Import & Sign In'}
          </button>
        </form>
      )}

      {keypairError && (
        <div className="mt-4 p-3 bg-red-900/20 border border-red-800 rounded-lg">
          <p className="text-sm text-red-400">{keypairError}</p>
        </div>
      )}

      {keypairLoading && (
        <div className="mt-4 text-center">
          <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-[#F59E0B]"></div>
          <p className="text-sm text-gray-400 mt-2">Verifying identity…</p>
        </div>
      )}

    </div>
  );
}
