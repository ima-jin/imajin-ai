'use client';

import { useEffect, useRef, useState } from 'react';

/**
 * Response-only handoff: the parent owns the keypair and drops it on completion.
 * A native modal makes the rest of the page inert and traps keyboard focus.
 */
export default function AgentKeyHandoff({
  handle,
  did,
  ownerLabel,
  onDownload,
  onComplete,
}: Readonly<{
  handle: string;
  did: string;
  ownerLabel: string;
  onDownload: () => void;
  onComplete: () => void;
}>) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [downloaded, setDownloaded] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  return (
    <dialog
      ref={dialog}
      aria-labelledby="agent-key-handoff-title"
      aria-describedby="agent-key-handoff-warning"
      onCancel={(event) => event.preventDefault()}
      className="w-full max-w-lg max-h-[90vh] overflow-y-auto rounded-2xl border border-amber-700 bg-[#0a0a0a] p-8 text-white backdrop:bg-black/80"
    >
      <h2 id="agent-key-handoff-title" className="text-xl font-semibold mb-4">Save your agent&apos;s keys</h2>
      <p id="agent-key-handoff-warning" className="text-amber-400 mb-4">
        These are your agent&apos;s keys. Save them now — they won&apos;t be shown again.
        You must download the key file and acknowledge it before provisioning can finish.
      </p>
      <p className="text-sm text-gray-400 mb-2">Owned by {ownerLabel}</p>
      <p className="font-mono text-xs break-all mb-4">{did}</p>
      <p className="text-sm text-gray-400 mb-4">
        Save as <code>{`.agent-${handle}.json`}</code>, restrict file permissions to 0600,
        and point the bundle&apos;s keypairPath at it. The bundle contains no private key.
        If this file is lost, revoke the agent and mint a new one.
      </p>
      <button
        type="button"
        onClick={() => {
          onDownload();
          setDownloaded(true);
        }}
        className="w-full px-4 py-3 bg-amber-500 text-black font-medium rounded-lg mb-4"
      >
        Download Keypair JSON
      </button>
      <label className="flex items-start gap-2 text-sm text-gray-300 mb-4">
        <input
          type="checkbox"
          checked={acknowledged}
          disabled={!downloaded}
          onChange={(event) => setAcknowledged(event.target.checked)}
          className="mt-1"
        />
        <span>I have saved my agent&apos;s key file somewhere safe. I understand it cannot be recovered.</span>
      </label>
      <button
        type="button"
        disabled={!downloaded || !acknowledged}
        onClick={() => {
          if (downloaded && acknowledged) onComplete();
        }}
        className="w-full px-4 py-3 bg-amber-500 text-black font-medium rounded-lg disabled:opacity-40"
      >
        Finish provisioning
      </button>
    </dialog>
  );
}
