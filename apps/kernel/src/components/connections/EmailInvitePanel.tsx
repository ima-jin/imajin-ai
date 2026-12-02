'use client';

export type EmailInviteResult =
  | { type: 'success' }
  | { type: 'email-failed'; url: string; code: string | null }
  | { type: 'link'; url: string; code: string | null }
  | { type: 'error'; message: string };

interface EmailInvitePanelProps {
  delivery?: 'email' | 'link';
  onDeliveryChange?: (delivery: 'email' | 'link') => void;
  limitReached: boolean;
  emailResult: EmailInviteResult | null;
  inviteEmail: string;
  setInviteEmail: (value: string) => void;
  emailNote: string;
  setEmailNote: (value: string) => void;
  sendingEmail: boolean;
  copiedCode: string | null;
  onSend: () => void;
  onCancel: () => void;
  onReset: () => void;
  onCopy: (url: string, code: string) => void;
}

/**
 * The "Email Invite" create panel, split out from {@link InvitationsTab}
 * (#1860) so the three-way success / email-failed / form branching that
 * distinguishing `emailSent` (#1849) requires doesn't push the parent
 * component's cognitive complexity past the repo's lint threshold.
 */
export function EmailInvitePanel({
  delivery = 'email',
  onDeliveryChange,
  limitReached,
  emailResult,
  inviteEmail,
  setInviteEmail,
  emailNote,
  setEmailNote,
  sendingEmail,
  copiedCode,
  onSend,
  onCancel,
  onReset,
  onCopy,
}: Readonly<EmailInvitePanelProps>) {
  if (emailResult?.type === 'success') {
    return (
      <div>
        <p className="text-sm text-green-400 mb-3">✓ Invite sent successfully!</p>
        <button type="button" onClick={onReset} className="text-xs text-gray-500 hover:text-gray-300 transition">
          Send another
        </button>
      </div>
    );
  }

  if (emailResult?.type === 'email-failed' || emailResult?.type === 'link') {
    const linkCode = emailResult.code ?? emailResult.url;
    return (
      <div>
        <p className="text-sm text-yellow-400 mb-3">
          {emailResult.type === 'email-failed'
            ? '⚠️ Invite created, but the email could not be delivered. Share the link below instead.'
            : 'Invite created. Share this link with the recipient:'}
        </p>
        <div className="flex items-center gap-2 bg-black/30 border border-white/10 rounded-lg px-3 py-2 mb-3">
          <code className="text-xs text-amber-300 flex-1 truncate">{emailResult.url}</code>
          <button type="button"
            onClick={() => onCopy(emailResult.url, linkCode)}
            className="px-2.5 py-1 text-xs bg-amber-500 hover:bg-amber-600 text-black font-medium rounded transition shrink-0"
          >
            {copiedCode === linkCode ? '✓ Copied' : 'Copy link'}
          </button>
        </div>
        <button type="button" onClick={onReset} className="text-xs text-gray-500 hover:text-gray-300 transition">
          Send another
        </button>
      </div>
    );
  }

  const sendLabel = delivery === 'link' ? 'Create link' : 'Send Invite';
  return (
    <div>
      {onDeliveryChange && (
        <label className="block text-sm text-gray-300 mb-3">
          <span>Delivery</span>
          <select aria-label="Invite delivery" value={delivery}
            onChange={event => onDeliveryChange(event.target.value as 'email' | 'link')}
            className="ml-2 bg-black border border-white/20 rounded p-1">
            <option value="email">Email</option>
            <option value="link">Copy link</option>
          </select>
        </label>
      )}
      {limitReached && (
        <div className="mb-3 p-3 bg-yellow-500/10 border border-yellow-500/20 rounded-lg text-xs text-yellow-300">
          ⚠️ Invite limit reached. Pending email invites must be accepted, expired, or revoked before you can send more.
        </div>
      )}
      <input
        type="email"
        value={inviteEmail}
        onChange={(e) => setInviteEmail(e.target.value)}
        placeholder="Email address"
        className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-white placeholder-gray-500 text-sm mb-3"
        onKeyDown={(e) => e.key === 'Enter' && onSend()}
      />
      <textarea
        value={emailNote}
        onChange={(e) => setEmailNote(e.target.value)}
        placeholder="Add a personal message (optional)"
        className="w-full bg-white/5 border border-white/10 rounded-lg p-3 text-white placeholder-gray-500 text-sm resize-none mb-3"
        rows={2}
      />
      {emailResult?.type === 'error' && (
        <p className="text-xs text-red-400 mb-3">{emailResult.message}</p>
      )}
      <div className="flex gap-2">
        <button type="button"
          onClick={onSend}
          disabled={sendingEmail || !inviteEmail.trim()}
          className="px-4 py-2 bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-black font-medium rounded-lg transition text-sm"
        >
          {sendingEmail ? 'Sending…' : sendLabel}
        </button>
        <button type="button"
          onClick={onCancel}
          className="px-4 py-2 bg-white/10 hover:bg-white/15 text-white rounded-lg transition text-sm"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

