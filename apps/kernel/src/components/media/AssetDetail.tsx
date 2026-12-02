"use client";

import { useMemo, useState } from "react";
import type { Asset } from "@/src/db/schemas/media";
import { FairEditor } from "@imajin/fair/react";
import { isFairManifestV11 } from "@imajin/fair";
import type { FairManifest, FairManifestV11 } from "@imajin/fair";
import { FairManifestEditor } from "./FairManifestEditor";
import { fireAndForget } from "@/src/lib/async/fire-and-forget";

const PROFILE_URL = process.env.NEXT_PUBLIC_SERVICE_PREFIX
  ? `${process.env.NEXT_PUBLIC_SERVICE_PREFIX}profile.${process.env.NEXT_PUBLIC_DOMAIN || 'imajin.ai'}`
  : 'https://profile.imajin.ai';

async function resolveProfile(did: string): Promise<{ name: string; avatar?: string }> {
  const res = await fetch(`${PROFILE_URL}/api/profile/${encodeURIComponent(did)}`, { credentials: 'include' });
  if (!res.ok) throw new Error('Profile not found');
  const data = await res.json();
  return { name: data.handle || data.name || did.slice(0, 16), avatar: data.avatar };
}
import { formatSize } from "./AssetCard";
import { AssetFilename } from "./AssetFilename";
import { FileEditor, isTextAsset } from "./FileEditor";
import { ArticleMetadata } from "./ArticleMetadata";

interface Folder {
  id: string;
  name: string;
  icon: string | null;
}

function FairEditModal({
  manifest,
  onSave,
  onCancel,
}: Readonly<{
  manifest: FairManifest;
  onSave: (m: FairManifest) => void | Promise<void>;
  onCancel: () => void;
}>) {
  const [draft, setDraft] = useState<FairManifest>(manifest);
  const [saving, setSaving] = useState(false);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop is a real button (not a div+role) and a sibling of the dialog box below,
          so the dialog box never needs to stop click/keydown propagation. */}
      <button
        type="button"
        className="absolute inset-0 bg-black/60 cursor-default"
        onClick={onCancel}
        onKeyDown={(e) => { if (e.key === 'Escape') onCancel(); }}
        aria-label="Close fair manifest editor"
      />
      <div
        className="relative bg-[#2a2a2a] border border-white/10 rounded-xl shadow-2xl p-4 w-[520px] max-h-[85vh] overflow-y-auto"
        aria-label="Edit .fair manifest"
      >
        <div className="flex items-center justify-between mb-3">
          <p className="text-sm font-medium text-gray-200">Edit .fair Manifest</p>
          <button type="button"
            onClick={onCancel}
            className="text-gray-400 hover:text-white transition-colors"
          >
            ✕
          </button>
        </div>
        {isFairManifestV11(draft) ? (
          <FairManifestEditor
            manifest={draft}
            mimeType={(draft as FairManifestV11).type}
            onChange={(m) => setDraft(m)}
            onSave={() => { setSaving(true); fireAndForget(Promise.resolve(onSave(draft)), 'media:AssetDetail:fairSave'); setSaving(false); onCancel(); }}
            readOnly={false}
          />
        ) : (
          <FairEditor
            resolveProfile={resolveProfile}
            manifest={draft}
            readOnly={false}
            onChange={setDraft}
            sections={["attribution", "access", "transfer"]}
          />
        )}
        {!isFairManifestV11(draft) && (
          <div className="flex justify-end gap-2 mt-3">
            <button type="button"
              onClick={onCancel}
              className="px-3 py-1.5 text-sm text-gray-400 hover:text-white rounded-md transition-colors"
            >
              Cancel
            </button>
            <button type="button"
              disabled={saving}
              onClick={async () => {
                setSaving(true);
                await onSave(draft);
                setSaving(false);
                onCancel();
              }}
              className="px-4 py-1.5 text-sm bg-orange-500 text-white rounded-md hover:bg-orange-600 transition-colors disabled:opacity-50"
            >
              {saving ? 'Saving…' : 'Save'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

interface AssetDetailProps {
  asset: Asset;
  folders: Folder[];
  currentDid?: string;
  onClose: () => void;
  onDeleted: () => void;
  onMoved: () => void;
  /** Fired after a successful rename so the caller can refresh its list. */
  onRenamed?: () => void;
  /** Fired after a successful article-metadata save so the caller can refresh its list. */
  onMetadataUpdated?: () => void;
}

function formatDate(d: Date | string | null): string {
  if (!d) return "Unknown";
  return new Date(d).toLocaleDateString("en-US", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export function AssetDetail({ asset, folders, currentDid, onClose, onDeleted, onMoved, onRenamed, onMetadataUpdated }: Readonly<AssetDetailProps>) {
  const isOwner = !!currentDid && currentDid === asset.ownerDid;
  const showFileEditor = isTextAsset(asset);
  const [editingFair, setEditingFair] = useState(false);
  const [contentRevision, setContentRevision] = useState(0);
  const [fairManifest, setFairManifest] = useState<FairManifest | null>(() => {
    const m = asset.fairManifest;
    if (m && typeof m === "object" && Object.keys(m as object).length > 0) {
      return m as FairManifest;
    }
    return null;
  });
  const [movingTo, setMovingTo] = useState(false);
  const [shareLabel, setShareLabel] = useState("Copy URL");
  const [savedFilename, setSavedFilename] = useState(asset.filename);
  const [transcribing, setTranscribing] = useState(false);
  const [transcript, setTranscript] = useState<Record<string, unknown> | null>(
    () => (asset.metadata as Record<string, unknown> | null)?.transcript as Record<string, unknown> | null ?? null
  );
  const [upgradingFair, setUpgradingFair] = useState(false);
  const [upgradeError, setUpgradeError] = useState<string | null>(null);

  // The viewer swaps assets in place (no remount), so re-seed the locally
  // tracked filename whenever the asset behind us changes.
  const [seenAssetId, setSeenAssetId] = useState(asset.id);
  if (seenAssetId !== asset.id) {
    setSeenAssetId(asset.id);
    setSavedFilename(asset.filename);
  }

  const isImage = asset.mimeType.startsWith("image/");
  const isAudio = asset.mimeType.startsWith("audio/");
  const isVideo = asset.mimeType.startsWith("video/");

  const assetUrl = `/media/api/assets/${asset.id}`;

  // Real captions track sourced from the actual transcript (via `handleTranscribe`),
  // never fabricated dialogue. Before transcription (or if it hasn't produced
  // text) the cue honestly says so instead of pretending captions exist.
  const captionsTrackUrl = useMemo(() => {
    const text = typeof transcript?.text === "string" ? transcript.text.trim() : "";
    const cueText = text.length > 0 ? text : "No captions available.";
    const vtt = `WEBVTT\n\n00:00:00.000 --> 23:59:59.000\n${cueText}\n`;
    return `data:text/vtt;charset=utf-8,${encodeURIComponent(vtt)}`;
  }, [transcript]);

  const handleDelete = async () => {
    if (!confirm(`Delete "${savedFilename}"? This cannot be undone.`)) return;
    await fetch(`/media/api/assets/${asset.id}`, {
      method: "DELETE",
      credentials: "include",
    });
    onDeleted();
  };

  const handleShare = () => {
    const url = `${globalThis.location.origin}/media/api/assets/${asset.id}`;
    navigator.clipboard.writeText(url).catch(() => {});
    setShareLabel("Copied!");
    setTimeout(() => setShareLabel("Copy URL"), 2000);
  };

  const handleRenamed = (filename: string) => {
    setSavedFilename(filename);
    onRenamed?.();
  };

  const handleTranscribe = async () => {
    setTranscribing(true);
    try {
      const res = await fetch(`/media/api/assets/${asset.id}/transcribe`, {
        credentials: "include",
      });
      if (res.ok) {
        const data = await res.json();
        setTranscript(data.transcript);
      }
    } finally {
      setTranscribing(false);
    }
  };

  const handleDownloadTranscript = () => {
    if (!transcript?.text) return;
    const baseName = savedFilename.replace(/\.[^.]+$/, "");
    const blob = new Blob([transcript.text as string], { type: "text/plain" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${baseName}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleSaveFair = async (manifest: FairManifest) => {
    setFairManifest(manifest);
    // Save to backend — PUT /api/assets/{id}/fair (extension endpoint)
    await fetch(`/media/api/assets/${asset.id}/fair`, {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(manifest),
    }).catch(() => {});
  };

  const handleUpgradeFair = async () => {
    if (!confirm(
      "Upgrade this asset's `.fair` manifest? Existing values preserved; new primitives added with defaults including AI training opt-out."
    )) {
      return;
    }
    setUpgradingFair(true);
    setUpgradeError(null);
    try {
      const res = await fetch(`/media/api/assets/${asset.id}/upgrade-fair`, {
        method: "POST",
        credentials: "include",
      });
      const data = await res.json();
      if (!res.ok) {
        setUpgradeError(data.error || "Upgrade failed");
        return;
      }
      if (data.manifest) {
        setFairManifest(data.manifest as FairManifest);
      }
    } catch {
      setUpgradeError("Network error");
    } finally {
      setUpgradingFair(false);
    }
  };

  const handleMove = async (folderId: string) => {
    await fetch(`/media/api/assets/${asset.id}/folders`, {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ folderIds: [folderId] }),
    });
    setMovingTo(false);
    onMoved();
  };

  const currentFolder = folders.find((f) => f.id === asset.folderId);
  const metadata = asset.metadata as Record<string, unknown> | null;
  const exif = metadata?.exif as Record<string, unknown> | undefined;

  // Determine manifest version and signing state.
  // The owner can always edit their own manifest (server re-signs on save with
  // the node key). Non-owners get a read-only view whenever the manifest is
  // signed — they have nothing to gain from local edits.
  const isV1_1 = fairManifest ? isFairManifestV11(fairManifest) : false;
  const isSigned = !!fairManifest && 'signature' in fairManifest && !!fairManifest.signature;
  const readOnlyEditor = isSigned && !isOwner;

  return (
    <div className="flex flex-1 overflow-hidden">
      {/* Preview panel */}
      <div className="flex-1 flex flex-col overflow-hidden border-r border-gray-800 min-w-0">
        {/* Header */}
        <div className="flex items-center gap-2 px-4 py-3 border-b border-gray-800 bg-[#1a1a1a] shrink-0">
          <button type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-white transition-colors text-sm shrink-0"
          >
            ← Back
          </button>
          <span className="text-gray-700">/</span>
          <AssetFilename
            assetId={asset.id}
            filename={savedFilename}
            isOwner={isOwner}
            immutable={asset.immutable ?? false}
            onRenamed={handleRenamed}
          />
        </div>

        {/* Preview */}
        <div className={`flex-1 min-h-0 overflow-auto ${showFileEditor ? "flex" : "flex items-center justify-center bg-[#111]"}`}>
          {isImage && (
             
            <img
              src={assetUrl}
              alt={savedFilename}
              className="max-w-full max-h-full object-contain"
            />
          )}
          {isAudio && (
            <div className="text-center space-y-4 p-8 w-full max-w-sm">
              <span className="text-8xl block">🎵</span>
              <p className="text-gray-300 text-sm truncate">{savedFilename}</p>
              { }
              <audio controls className="w-full" style={{ colorScheme: "dark" }}>
                <source src={assetUrl} type={asset.mimeType} />
                <track kind="captions" srcLang="en" label="Transcript" src={captionsTrackUrl} default />
              </audio>
            </div>
          )}
          {isVideo && (
             
            <video
              controls
              className="max-w-full max-h-full"
              style={{ colorScheme: "dark" }}
            >
              <source src={assetUrl} type={asset.mimeType} />
              <track kind="captions" srcLang="en" label="Transcript" src={captionsTrackUrl} default />
            </video>
          )}
          {!isImage && !isAudio && !isVideo && showFileEditor && (
            <FileEditor key={`${asset.id}:${contentRevision}`} asset={asset} isOwner={isOwner} />
          )}
          {!isImage && !isAudio && !isVideo && !showFileEditor && (
            <div className="text-center space-y-4">
              <span className="text-8xl block">📄</span>
              <p className="text-gray-300 text-sm">{savedFilename}</p>
              <a
                href={`${assetUrl}?download=true`}
                className="inline-block px-4 py-2 bg-orange-500 hover:bg-orange-600 text-white text-sm rounded-lg transition-colors"
              >
                Download
              </a>
            </div>
          )}
        </div>

        {/* File info + actions */}
        <div className="px-4 py-3 border-t border-gray-800 bg-[#1a1a1a] shrink-0">
          <div className="flex flex-wrap items-center gap-3 text-xs text-gray-400 mb-3">
            <span>{formatSize(asset.size)}</span>
            <span className="text-gray-700">·</span>
            <span>{asset.mimeType}</span>
            <span className="text-gray-700">·</span>
            <span>{formatDate(asset.createdAt)}</span>
            {/* Version count — rename is version-preserving (#1543), so this
                must not move when the filename changes. */}
            <span className="text-gray-700">·</span>
            <span title="Content versions — unaffected by renaming">v{asset.versionCount ?? 1}</span>
            {asset.immutable && (
              <>
                <span className="text-gray-700">·</span>
                <span className="text-gray-500">🔒 Immutable</span>
              </>
            )}
            {currentFolder && (
              <>
                <span className="text-gray-700">·</span>
                <span>
                  {currentFolder.icon} {currentFolder.name}
                </span>
              </>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            {movingTo ? (
              <>
                {folders.map((f) => (
                  <button type="button"
                    key={f.id}
                    onClick={() => handleMove(f.id)}
                    className="text-xs px-2 py-1 bg-[#252525] border border-gray-700 rounded hover:border-orange-500 hover:text-orange-400 transition-colors text-gray-300"
                  >
                    {f.icon} {f.name}
                  </button>
                ))}
                <button type="button"
                  onClick={() => setMovingTo(false)}
                  className="text-xs px-2 py-1 text-gray-500 hover:text-gray-300"
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button type="button"
                  onClick={handleDelete}
                  className="px-3 py-1.5 text-xs bg-red-500/10 border border-red-500/30 text-red-400 rounded-lg hover:bg-red-500/20 transition-colors"
                >
                  Delete
                </button>
                <button type="button"
                  onClick={() => setMovingTo(true)}
                  className="px-3 py-1.5 text-xs bg-[#252525] border border-gray-700 text-gray-300 rounded-lg hover:border-gray-500 transition-colors"
                >
                  Move to…
                </button>
                <button type="button"
                  onClick={handleShare}
                  className="px-3 py-1.5 text-xs bg-[#252525] border border-gray-700 text-gray-300 rounded-lg hover:border-gray-500 transition-colors"
                >
                  {shareLabel}
                </button>
                {(isAudio || isVideo) && (
                  <button type="button"
                    onClick={handleTranscribe}
                    disabled={transcribing}
                    className="px-3 py-1.5 text-xs bg-[#252525] border border-gray-700 text-gray-300 rounded-lg hover:border-gray-500 transition-colors disabled:opacity-50"
                  >
                    {(() => { if (transcribing) { return "Transcribing…"; } if (transcript) { return "Re-transcribe"; } return "Transcribe"; })()}
                  </button>
                )}
              </>
            )}
          </div>

          {transcript && (
            <div className="mt-3 p-3 bg-[#252525] rounded-xl space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-xs text-gray-500 uppercase tracking-widest">Transcript</p>
                <button type="button"
                  onClick={handleDownloadTranscript}
                  className="text-xs text-orange-400 hover:text-orange-300 transition-colors"
                >
                  Download .txt
                </button>
              </div>
              <div className="flex gap-4 text-xs text-gray-400">
                {!!transcript.language && (
                  <span>Language: {String(transcript.language).toUpperCase()}</span>
                )}
                {transcript.durationSeconds != null && (
                  <span>{Math.round(transcript.durationSeconds as number)}s</span>
                )}
              </div>
              <p className="text-sm text-gray-200 whitespace-pre-wrap leading-relaxed">
                {transcript.text as string}
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Metadata sidebar */}
      <div className="w-80 shrink-0 overflow-y-auto bg-[#1a1a1a] border-l border-gray-800 p-4 space-y-4">
        {/* Classification */}
        {asset.classification && (
          <div className="bg-[#252525] rounded-xl p-3">
            <p className="text-xs text-gray-500 uppercase tracking-widest mb-2">Classification</p>
            <div className="flex items-center gap-2 mb-2">
              <span className="text-sm text-gray-200 capitalize">{asset.classification}</span>
              {asset.classificationConfidence != null && (
                <span className="text-xs text-orange-400 font-mono">
                  {asset.classificationConfidence}%
                </span>
              )}
            </div>
            {asset.classificationConfidence != null && (
              <div className="h-1 bg-gray-700 rounded-full overflow-hidden">
                <div
                  className="h-full bg-orange-500 rounded-full transition-all"
                  style={{ width: `${asset.classificationConfidence}%` }}
                />
              </div>
            )}
          </div>
        )}

        {/* EXIF data */}
        {exif && Object.keys(exif).length > 0 && (
          <div className="bg-[#252525] rounded-xl p-3">
            <p className="text-xs text-gray-500 uppercase tracking-widest mb-2">EXIF</p>
            <div className="space-y-1.5">
              {Object.entries(exif)
                .slice(0, 10)
                .map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-2 text-xs">
                    <span className="text-gray-500 capitalize shrink-0">
                      {k.replace(/([A-Z])/g, " $1").trim()}
                    </span>
                    <span className="text-gray-300 truncate text-right">{String(v)}</span>
                  </div>
                ))}
            </div>
          </div>
        )}

        {/* Article metadata (#1445) — the badge only renders itself when
            metadata.article is present, so this is a no-op for non-articles. */}
        <ArticleMetadata asset={asset} isOwner={isOwner} onSaved={() => onMetadataUpdated?.()} />

        {/* .fair manifest */}
        <div>
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2">
              <p className="text-xs text-gray-500 uppercase tracking-widest">.fair</p>
              {fairManifest && !isV1_1 && (
                <span className="text-[10px] px-1.5 py-0.5 bg-yellow-900/30 border border-yellow-700/50 rounded-full text-yellow-400">
                  v1.0 legacy
                </span>
              )}
            </div>
            {fairManifest && isOwner && (
              <button type="button"
                onClick={() => setEditingFair(true)}
                className="text-xs text-orange-400 hover:text-orange-300 transition-colors"
              >
                Edit ✏️
              </button>
            )}
          </div>

          {(() => {
            if (!fairManifest) return (
              <div className="bg-[#252525] rounded-xl p-3 text-xs text-gray-500 italic">
                No .fair manifest.
              </div>
            );
            if (isV1_1) return (
              <FairManifestEditor
                assetId={isOwner ? asset.id : undefined}
                onRecipientsChanged={() => { setContentRevision(revision => revision + 1); onMetadataUpdated?.(); }}
                manifest={fairManifest as FairManifestV11}
                mimeType={asset.mimeType}
                onChange={(m) => setFairManifest(m)}
                onSave={() => handleSaveFair(fairManifest)}
                readOnly={readOnlyEditor}
                currentUserDid={currentDid}
              />
            );
            return (
              <FairEditor
                resolveProfile={resolveProfile}
                manifest={fairManifest}
                readOnly={true}
                sections={["attribution", "access", "transfer"]}
              />
            );
          })()}

          {/* v1.0 → v1.1 upgrade button */}
          {fairManifest && !isV1_1 && isOwner && (
            <div className="mt-2 space-y-2">
              <button type="button"
                onClick={handleUpgradeFair}
                disabled={upgradingFair}
                className="w-full py-1.5 text-xs bg-orange-500/10 border border-orange-500/30 text-orange-400 rounded-lg hover:bg-orange-500/20 transition-colors disabled:opacity-50"
              >
                {upgradingFair ? "Upgrading…" : "Upgrade to v1.1"}
              </button>
              {upgradeError && (
                <p className="text-xs text-red-400">{upgradeError}</p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* .fair edit modal (for v1.0 or when opening full editor) */}
      {editingFair && fairManifest && !isV1_1 && (
        <FairEditModal
          manifest={fairManifest}
          onSave={handleSaveFair}
          onCancel={() => setEditingFair(false)}
        />
      )}
    </div>
  );
}
