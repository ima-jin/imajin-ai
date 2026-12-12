/* eslint-disable no-console */
'use client';

import { useState, useEffect, Suspense } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import * as ed from '@noble/ed25519';
import { buildPublicUrl, profilePath } from '@imajin/config';
import { useIdentity } from '../context/IdentityContext';
import { ImageUpload } from '../components/ImageUpload';
import { SshPublicKeys } from '../components/SshPublicKeys';
import type { FeatureToggles } from '@/src/db/schemas/profile';
import { mergeFeatureToggles } from '@/src/lib/profile/feature-toggles-merge';
import { isAppEnabled } from '@/src/lib/profile/feature-toggles-compat';
import { fireAndForget } from '@/src/lib/async/fire-and-forget';
import { loadRegistryAppOptions } from '@/src/lib/profile/app-options';
import type { LauncherEntry } from '@/src/lib/kernel/launcher';
import { usePublicFormToken } from '@/src/hooks/use-public-form-token';
import { getActingAsHeaders } from '@imajin/ui/server';

interface Profile {
  did: string;
  handle?: string;
  displayName: string;
  bio?: string;
  avatar?: string;
  contactEmail?: string;
  email?: string;
  phone?: string;
  visibility?: string;
  feature_toggles?: FeatureToggles;
  featureToggles?: FeatureToggles;
}

type AvatarMode = 'emoji' | 'image';


/** Map feature_toggles to a keyed boolean record for the service toggle UI. */
function buildServiceToggles(ft: FeatureToggles, apps: readonly LauncherEntry[]): Record<string, boolean> {
  const toggles: Record<string, boolean> = { inference: !!ft.inference_enabled };
  for (const svc of apps) {
    // App slugs resolve through both the legacy fields and `enabledApps` (#2425), so a
    // profile that only uses `enabledApps` doesn't render OFF and get switched off on save.
    toggles[svc.name] = isAppEnabled(ft, svc.name);
  }
  return toggles;
}

/** Determine avatar display mode from the avatar value. */
function detectAvatarMode(avatar?: string): AvatarMode {
  if (avatar && (avatar.startsWith('http') || avatar.startsWith('/'))) return 'image';
  return 'emoji';
}

function EditProfileContent() {
  const subscriptionToken = usePublicFormToken('subscribe');
  const router = useRouter();
  const searchParams = useSearchParams();
  const { did: sessionDid, isLoggedIn, isLoading: identityLoading, refreshProfile } = useIdentity();
  // Allow ?did= param to edit a different identity (e.g. acting-as)
  const did = searchParams.get('did') || getActingAsHeaders()['X-Acting-As'] || sessionDid;
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  // Form state
  const [displayName, setDisplayName] = useState('');
  const [bio, setBio] = useState('');
  const [avatar, setAvatar] = useState('');
  const [handle, setHandle] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [visibility, setVisibility] = useState<'public' | 'incognito'>('public');
  const [avatarMode, setAvatarMode] = useState<AvatarMode>('emoji');
  const [serviceToggles, setServiceToggles] = useState<Record<string, boolean>>({});
  const [appOptions, setAppOptions] = useState<LauncherEntry[]>([]);
  const [showMarketItems, setShowMarketItems] = useState(false);
  const [showEvents, setShowEvents] = useState(false);
  // The toggles the profile was loaded with — the base the save MERGES into (#2434),
  // so keys this form doesn't edit (e.g. `enabledApps`) survive a save.
  const [loadedToggles, setLoadedToggles] = useState<FeatureToggles>({});
  const [tier, setTier] = useState<string>('soft');
  const [emailUpdates, setEmailUpdates] = useState(false);
  const [emailUpdatesLoading, setEmailUpdatesLoading] = useState(false);
  const [emailVerified, setEmailVerified] = useState(false);
  const [verifyingSent, setVerifyingSent] = useState(false);
  const [verifyingLoading, setVerifyingLoading] = useState(false);

  const isSoftTier = tier === 'soft';

  useEffect(() => {
    // Don't redirect until the session check has completed
    if (identityLoading) return;

    if (!isLoggedIn || !sessionDid) {
      globalThis.location.href = `${buildPublicUrl('auth')}/login?next=${encodeURIComponent(globalThis.location.href)}`;
      return;
    }

    fireAndForget(loadProfile(), 'profile:edit:loadProfile');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [identityLoading, isLoggedIn, did]);

  async function loadProfile() {
    if (!did) return;

    // Fetch tier from session
    try {
      const sessionRes = await fetch('/auth/api/session', { credentials: 'include' });
      if (sessionRes.ok) {
        const session = await sessionRes.json();
        if (session?.tier) setTier(session.tier);
      }
    } catch { /* non-fatal */ }

    try {
      // Registry unavailability must not prevent editing the profile or clear
      // existing app selections on save. Absent options are left untouched.
      const apps = await loadRegistryAppOptions(did).catch(() => []);
      setAppOptions(apps);
      const response = await fetch(`/profile/api/profile/${did}`);
      if (response.status === 404) {
        // No profile yet — start with empty form for new identity setup
        setDisplayName('');
        setBio('');
        setAvatar('');
        setHandle('');
        setEmail('');
        setPhone('');
        setServiceToggles(buildServiceToggles({}, apps));
        setLoading(false);
        return;
      }
      if (!response.ok) {
        throw new Error('Failed to load profile');
      }

      const profile: Profile = await response.json();
      setDisplayName(profile.displayName || '');
      setBio(profile.bio || '');
      setAvatar(profile.avatar || '');
      setHandle(profile.handle || '');
      setEmail(profile.contactEmail || '');
      setPhone(profile.phone || '');

      // Check email_verified attestation
      if (profile.did) {
        fetch(`/auth/api/attestations?subject_did=${encodeURIComponent(profile.did)}&type=email_verified&limit=1`)
          .then(r => r.ok ? r.json() : [])
          .then((atts: unknown[]) => setEmailVerified(atts.length > 0))
          .catch(() => {});
      }

      // Show toast if redirected back from email confirmation link
      const verifiedParam = new URLSearchParams(globalThis.location?.search ?? '').get('verified');
      if (verifiedParam === 'email') {
        setEmailVerified(true);
        setSuccess(true);
      }

      // Load email subscription status
      if (profile.contactEmail) {
        fetch(`/api/subscribe/status?email=${encodeURIComponent(profile.contactEmail)}`)
          .then(r => r.json())
          .then(d => setEmailUpdates(!!d.subscribed))
          .catch(() => {});
      }
      setVisibility((profile.visibility as 'public' | 'incognito') || 'public');

      // Set service toggles from feature_toggles
      const ft = profile.featureToggles ?? profile.feature_toggles ?? {};
      setLoadedToggles(ft);
      setServiceToggles(buildServiceToggles(ft, apps));
      setShowMarketItems(!!ft.show_market_items);
      setShowEvents(!!ft.show_events);
      setAvatarMode(detectAvatarMode(profile.avatar));
    } catch (err: any) {
      console.error('Failed to load profile:', err);
      setError('Failed to load profile');
    } finally {
      setLoading(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError('');
    setSuccess(false);
    setSaving(true);

    try {
      const featureToggles = mergeFeatureToggles(loadedToggles, {
        serviceToggles,
        showMarketItems,
        showEvents,
        handle: handle || undefined,
      });

      const payload = JSON.stringify({
        displayName,
        bio: bio || null,
        avatar: avatar || null,
        email: email || null,
        phone: phone || null,
        visibility,
        feature_toggles: featureToggles,
      });

      // Sign the request body with the user's Ed25519 private key
      // Only sign when editing own profile — act-as profiles use session auth
      const signedHeaders: Record<string, string> = {};
      const isOwnProfile = did === sessionDid;
      const keypairJson = localStorage.getItem('imajin_keypair');
      if (keypairJson && isOwnProfile) {
        const keypair = JSON.parse(keypairJson);
        const timestamp = Date.now().toString();
        const signable = `${timestamp}:${payload}`;
        const msgBytes = new TextEncoder().encode(signable);
        const privBytes = new Uint8Array(keypair.privateKey.match(/.{2}/g)!.map((b: string) => Number.parseInt(b, 16)));
        const signatureBytes = await ed.signAsync(msgBytes, privBytes);
        const signature = Array.from(signatureBytes).map(b => b.toString(16).padStart(2, '0')).join('');
        signedHeaders['X-Signature'] = signature;
        signedHeaders['X-Timestamp'] = timestamp;
        signedHeaders['X-DID'] = sessionDid!;
      }

      const response = await fetch(`/profile/api/profile/${did}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          ...signedHeaders,
        },
        body: payload,
      });

      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.error || 'Update failed');
      }

      // Toggle inference via dedicated endpoint (handles .imajin folder seeding)
      await fetch('/profile/api/profile/inference', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...signedHeaders },
        body: JSON.stringify({ enabled: !!serviceToggles['inference'] }),
      }).catch(() => {}); // non-fatal

      setSuccess(true);
      await refreshProfile();

      // Redirect to profile after 1 second
      setTimeout(() => {
        router.push(profilePath(handle || did || ''));
      }, 1000);
    } catch (err: any) {
      console.error('Update failed:', err);
      setError(err.message || 'Failed to update profile');
    } finally {
      setSaving(false);
    }
  }

  const emailToggleColorClass = emailUpdates ? 'bg-[#F59E0B]' : 'bg-gray-700';
  const emailToggleCursorClass = (!email || emailUpdatesLoading) ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer';
  let verifyLabel: string;
  if (verifyingLoading) {
    verifyLabel = 'Sending…';
  } else if (verifyingSent) {
    verifyLabel = '📧 Sent!';
  } else {
    verifyLabel = 'Verify →';
  }

  if (loading) {
    return (
      <div className="max-w-md mx-auto text-center">
        <div className="bg-[#0a0a0a] border border-gray-800 rounded-2xl p-8">
          <div className="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-[#F59E0B] mb-4"></div>
          <p className="text-gray-400">Loading profile...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-md mx-auto">
      <div className="bg-[#0a0a0a] border border-gray-800 rounded-2xl p-8">
        <h1 className="text-2xl font-bold mb-2 text-center text-white">Edit Profile</h1>
        <p className="text-gray-400 text-center mb-6">
          Update your public profile information
        </p>

        <form onSubmit={handleSubmit} className="space-y-4">
          {/* Handle (read-only) */}
          {handle && (
            <div>
              <span className="block text-sm font-medium mb-1 text-gray-300">Handle</span>
              <div className="flex items-center px-4 py-2 border border-gray-700 rounded-lg bg-gray-900/50 text-gray-500">
                <span className="mr-1">@</span>
                <span>{handle}</span>
              </div>
              <p className="text-xs text-gray-500 mt-1">Handle cannot be changed after registration</p>
            </div>
          )}

          {/* Display Name */}
          <div>
            <label htmlFor="profile-edit-display-name" className="block text-sm font-medium mb-1 text-gray-300">Display Name *</label>
            <input
              id="profile-edit-display-name"
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder="Your name"
              required
              className="w-full px-4 py-2 border border-gray-700 rounded-lg bg-black text-white focus:ring-2 focus:ring-[#F59E0B] focus:border-transparent"
            />
          </div>

          {/* Bio */}
          <div>
            <label htmlFor="profile-edit-bio" className="block text-sm font-medium mb-1 text-gray-300">Bio</label>
            <textarea
              id="profile-edit-bio"
              value={bio}
              onChange={(e) => setBio(e.target.value)}
              placeholder="Tell us about yourself..."
              rows={3}
              maxLength={500}
              className="w-full px-4 py-2 border border-gray-700 rounded-lg bg-black text-white focus:ring-2 focus:ring-[#F59E0B] focus:border-transparent resize-none"
            />
            <p className="text-xs text-gray-500 mt-1">{bio.length}/500 characters</p>
          </div>

          {/* Contact Info */}
          <div className="pt-2 border-t border-gray-800">
            <p className="text-xs text-gray-500 mb-3">🔒 Contact info is stored encrypted. Your connections can see it based on your disclosure settings.</p>
            <div className="space-y-4">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label htmlFor="profile-edit-email" className="block text-sm font-medium text-gray-300">
                    Email
                    {emailVerified && (
                      <span className="ml-2 inline-flex items-center gap-1 text-xs text-green-400 font-normal">
                        ✅ Verified
                      </span>
                    )}
                  </label>
                  {email && !emailVerified && (
                    <button
                      type="button"
                      disabled={verifyingLoading || verifyingSent}
                      onClick={async () => {
                        setVerifyingLoading(true);
                        try {
                          const res = await fetch('/profile/api/contact/verify-email', {
                            method: 'POST',
                            credentials: 'include',
                          });
                          if (res.ok) {
                            setVerifyingSent(true);
                          } else {
                            const data = await res.json().catch(() => ({}));
                            setError((data as { error?: string }).error || 'Failed to send verification email');
                          }
                        } catch { setError('Failed to send verification email'); }
                        setVerifyingLoading(false);
                      }}
                      className="text-xs text-[#F59E0B] hover:underline disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      {verifyLabel}
                    </button>
                  )}
                </div>
                <input
                  id="profile-edit-email"
                  type="email"
                  value={email}
                  onChange={(e) => { setEmail(e.target.value); setEmailVerified(false); setVerifyingSent(false); }}
                  placeholder="you@example.com"
                  className="w-full px-4 py-2 border border-gray-700 rounded-lg bg-black text-white focus:ring-2 focus:ring-[#F59E0B] focus:border-transparent"
                />
              </div>
              <div>
                <label htmlFor="profile-edit-phone" className="block text-sm font-medium mb-1 text-gray-300">Phone</label>
                <input
                  id="profile-edit-phone"
                  type="tel"
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+1 (555) 123-4567"
                  className="w-full px-4 py-2 border border-gray-700 rounded-lg bg-black text-white focus:ring-2 focus:ring-[#F59E0B] focus:border-transparent"
                />
              </div>
            </div>
            <div className="pt-4 space-y-3 border-t border-gray-800">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-gray-300">Email Updates</p>
                  <p className="text-xs text-gray-500">Receive progress updates from Imajin</p>
                </div>
                <button
                  type="button"
                  disabled={emailUpdatesLoading || !email || !subscriptionToken}
                  onClick={async () => {
                    if (!email) return;
                    setEmailUpdatesLoading(true);
                    try {
                      const res = await fetch('/api/subscribe/status', {
                        method: 'PATCH',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ email, subscribed: !emailUpdates, formToken: subscriptionToken, website: '' }),
                      });
                      if (res.ok) {
                        const data = await res.json();
                        setEmailUpdates(data.subscribed);
                      }
                    } catch { /* non-fatal */ }
                    setEmailUpdatesLoading(false);
                  }}
                  className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${emailToggleColorClass} ${emailToggleCursorClass}`}
                >
                  <span className={`inline-block h-4 w-4 rounded-full bg-white transition-transform ${
                    emailUpdates ? 'translate-x-6' : 'translate-x-1'
                  }`} />
                </button>
              </div>
              {!email && (
                <p className="text-xs text-gray-600">Add an email address above to enable updates</p>
              )}
              <a
                href="/notify/settings"
                className="block text-sm text-[#F59E0B] hover:text-[#FBBF24] transition-colors"
              >
                Notification preferences →
              </a>
            </div>
          </div>

          {/* Visibility — preliminary+ only */}
          {!isSoftTier && <div className="bg-gray-900 rounded-xl p-6 border border-gray-800">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="font-medium text-white flex items-center gap-2">
                  👻 Incognito Mode
                </h3>
                <p className="text-sm text-gray-400 mt-1">
                  Only visible to your direct connections. Further down the trust tree, 
                  you appear as an anonymous ghost — or just a number.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setVisibility(visibility === 'public' ? 'incognito' : 'public')}
                className={`relative inline-flex h-7 w-12 items-center rounded-full transition-colors ${
                  visibility === 'incognito' ? 'bg-orange-500' : 'bg-gray-600'
                }`}
              >
                <span
                  className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                    visibility === 'incognito' ? 'translate-x-6' : 'translate-x-1'
                  }`}
                />
              </button>
            </div>
            {visibility === 'incognito' && (
              <div className="mt-3 p-3 bg-orange-500/10 border border-orange-500/20 rounded-lg">
                <p className="text-xs text-orange-300">
                  🔒 Your profile is hidden from public listings and search. 
                  People who aren&apos;t directly connected to you will see &quot;👻 1 ghost&quot; instead of your name.
                </p>
              </div>
            )}
          </div>}

          {/* Avatar */}
          <div>
            {avatarMode === 'image' ? (
              <ImageUpload
                did={did}
                currentAvatar={avatar}
                onUploadComplete={(url) => setAvatar(url)}
                onToggleToEmoji={() => {
                  setAvatarMode('emoji');
                  setAvatar('👤');
                }}
                showEmojiToggle={true}
              />
            ) : (
              <div>
                <label htmlFor="profile-edit-avatar-emoji" className="block text-sm font-medium mb-1 text-gray-300">Avatar (emoji)</label>
                <input
                  id="profile-edit-avatar-emoji"
                  type="text"
                  value={avatar}
                  onChange={(e) => setAvatar(e.target.value)}
                  placeholder="👤"
                  className="w-full px-4 py-2 border border-gray-700 rounded-lg bg-black text-white focus:ring-2 focus:ring-[#F59E0B] focus:border-transparent"
                />
                <button
                  type="button"
                  onClick={() => setAvatarMode('image')}
                  className="mt-2 text-sm text-[#F59E0B] hover:underline"
                >
                  Or upload an image instead →
                </button>
              </div>
            )}
          </div>

          {/* Apps / Service toggles — preliminary+ only */}
          {!isSoftTier && <div className="bg-gray-900 rounded-xl p-6 border border-gray-800">
            <h3 className="font-medium text-white mb-1">Apps</h3>
            <p className="text-sm text-gray-400 mb-4">Choose which Imajin apps appear on your profile.</p>
            <div className="space-y-3">
              {[...appOptions.map((app) => ({ key: app.name, label: app.label, description: app.description })),
                { key: 'inference', label: 'Ask Me', description: 'Let people query your presence' }].map((svc) => (
                <div key={svc.key} className="flex items-center justify-between">
                  <div>
                    <p className="text-sm text-white font-medium">{svc.label}</p>
                    <p className="text-xs text-gray-500">{svc.description}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setServiceToggles((prev) => ({ ...prev, [svc.key]: !prev[svc.key] }))}
                    className={`relative inline-flex h-7 w-12 items-center rounded-full transition-colors ${
                      serviceToggles[svc.key] ? 'bg-orange-500' : 'bg-gray-600'
                    }`}
                  >
                    <span
                      className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                        serviceToggles[svc.key] ? 'translate-x-6' : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>
              ))}
              {/* Market toggle */}
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm text-white font-medium">Market</p>
                  <p className="text-xs text-gray-500">Show your active listings on your profile</p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowMarketItems((prev) => !prev)}
                  className={`relative inline-flex h-7 w-12 items-center rounded-full transition-colors ${
                    showMarketItems ? 'bg-orange-500' : 'bg-gray-600'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                      showMarketItems ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
              {/* Events toggle */}
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm text-white font-medium">Events</p>
                  <p className="text-xs text-gray-500">Show upcoming events on your profile</p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowEvents((prev) => !prev)}
                  className={`relative inline-flex h-7 w-12 items-center rounded-full transition-colors ${
                    showEvents ? 'bg-orange-500' : 'bg-gray-600'
                  }`}
                >
                  <span
                    className={`inline-block h-5 w-5 transform rounded-full bg-white transition-transform ${
                      showEvents ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </div>
          </div>}

          {/* Error/Success messages */}
          {error && (
            <div className="p-3 bg-red-900/20 border border-red-800 rounded-lg">
              <p className="text-sm text-red-400">{error}</p>
            </div>
          )}

          {success && (
            <div className="p-3 bg-green-900/20 border border-green-800 rounded-lg">
              <p className="text-sm text-green-400">Profile updated successfully! Redirecting...</p>
            </div>
          )}

          {/* Buttons */}
          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => router.push(profilePath(handle || did || ''))}
              className="flex-1 px-6 py-3 bg-gray-900 text-white rounded-lg hover:bg-gray-800 transition font-semibold"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || !displayName.trim()}
              className="flex-1 px-6 py-3 bg-[#F59E0B] text-black rounded-lg hover:bg-[#D97706] transition font-semibold disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {saving ? 'Saving...' : 'Save Changes'}
            </button>
          </div>
        </form>

        {did && <SshPublicKeys key={did} did={did} personalDid={sessionDid} />}

        {/* Keys & Security — only show for own profile */}
        {did === sessionDid && (
          <div className="mt-6 pt-4 border-t border-gray-800">
            <Link
              href="/profile/keys"
              className="block text-center px-4 py-2 bg-gray-900 border border-gray-800 rounded-lg text-sm text-gray-300 hover:text-white hover:border-gray-700 transition"
            >
              🔑 Manage Keys &amp; Security
            </Link>
          </div>
        )}

        {/* Key Backup — only show for own profile */}
        {did === sessionDid && <div className="mt-6 pt-4 border-t border-gray-800">
          <div className="bg-[#F59E0B]/10 border border-[#F59E0B]/30 rounded-lg p-4">
            <p className="text-sm font-semibold text-[#F59E0B] mb-2">
              🔐 Identity Backup
            </p>
            <p className="text-xs text-gray-300 mb-3">
              Your private key is only stored in this browser. Download a backup to log in from other devices or recover your account.
            </p>
            <button
              type="button"
              onClick={() => {
                const keypair = localStorage.getItem('imajin_keypair');
                const storedDid = localStorage.getItem('imajin_did');
                if (!keypair || !storedDid) {
                  setError('No keys found in this browser. You may have logged in via key import — your backup file IS your key.');
                  return;
                }
                const backup = {
                  did: storedDid,
                  keypair: JSON.parse(keypair),
                  exportedAt: new Date().toISOString(),
                  warning: 'Keep this file safe. Anyone with access can control your identity.',
                };
                const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `imajin-keys-${storedDid.slice(-8)}.json`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              className="w-full px-4 py-2 bg-[#F59E0B] text-black rounded-lg hover:bg-[#D97706] transition text-sm font-medium"
            >
              ⬇️ Download Backup Keys
            </button>
          </div>
        </div>}

        {/* DID display */}
        <div className="mt-4 pt-4 border-t border-gray-800">
          <p className="text-xs text-gray-500 text-center font-mono break-all">
            {did}
          </p>
        </div>
      </div>
    </div>
  );
}

export default function EditProfilePage() {
  return (
    <Suspense fallback={<div className="text-gray-500 text-sm py-8">Loading…</div>}>
      <EditProfileContent />
    </Suspense>
  );
}
