// @vitest-environment jsdom
/**
 * FileEditor frontmatter disclosure and verbatim editing (#3444).
 *
 * Markdown assets carrying a `---` YAML frontmatter header must never show
 * that raw header in the body editor or preview, and editing the body must never
 * destroy it (or any keys it carries that the structured metadata editor
 * doesn't know about) — the header is split off and reattached verbatim,
 * parsed only for validation, never re-serialized here.
 *
 * The real react-simple-code-editor / prismjs / react-markdown are used
 * (rather than mocked): prismjs's component files rely on a real `require`d
 * `prismjs` having set a global `Prism`, which module mocking of individual
 * files does not preserve, and the editor/markdown libraries are plain,
 * jsdom-safe React components.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type { Asset } from '@/src/db/schemas/media';
import { FileEditor } from '../FileEditor';
import { ArticleMetadata } from '../ArticleMetadata';

const ASSET_ID = 'asset_md_1';
const HEADER = '---\nslug: "hello"\ntitle: "Hello"\nstatus: "DRAFT"\ndate: "2026-01-01"\ncustomKey: "kept"\n---\n';
const BODY = '# Heading\n\nBody text.';
const RAW_FILE = `${HEADER}${BODY}`;

function makeAsset(overrides: Partial<Asset> = {}): Asset {
  return {
    id: ASSET_ID,
    filename: 'hello.md',
    mimeType: 'text/markdown',
    ...overrides,
  } as unknown as Asset;
}

function installContentFetch(raw: string, status = 200, response: unknown = { ok: true }) {
  const spy = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      if (status < 400) raw = JSON.parse(String(init.body)).content;
      return { ok: status < 400, status, json: async () => response } as unknown as Response;
    }
    return { ok: true, status: 200, text: async () => raw } as unknown as Response;
  });
  vi.stubGlobal('fetch', spy);
  return spy;
}

async function findEditorTextarea(container: HTMLElement, expectedContent = BODY): Promise<HTMLTextAreaElement> {
  return waitFor(() => {
    const textarea = container.querySelector('textarea');
    if (!textarea) throw new Error('editor textarea not mounted yet');
    expect(textarea.value).toBe(expectedContent);
    return textarea;
  });
}
beforeEach(async () => {
  vi.useRealTimers();
  localStorage.clear();
  sessionStorage.clear();
  // Await the real lazy dependencies outside findBy/waitFor's UI deadline.
  // The first shuffled case must not pay for cold module loading in that wait.
  await Promise.all([
    import('react-simple-code-editor'),
    import('prismjs'),
    import('react-markdown'),
  ]);
});

afterEach(() => {
  cleanup();
  if (vi.isFakeTimers()) vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});

describe('hiding frontmatter', () => {
  it('never shows the raw --- header in the editor', async () => {
    installContentFetch(RAW_FILE);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);

    const editor = await findEditorTextarea(container);
    expect(editor.value).toBe(BODY);
    expect(editor.value).not.toContain('customKey');
    expect(editor.value).not.toContain('---');
  });

  it('never shows the raw --- header in the preview', async () => {
    installContentFetch(RAW_FILE);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);

    await findEditorTextarea(container);
    fireEvent.click(screen.getByText('Preview'));

    await waitFor(() => expect(screen.getByText('Heading')).toBeDefined());
    expect(container.textContent).not.toContain('customKey');
    expect(container.textContent).not.toContain('---');
    expect(screen.getByText('Body text.')).toBeDefined();
  });

  it('shows a collapsed front matter toggle when a header is present', async () => {
    installContentFetch(RAW_FILE);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);
    await findEditorTextarea(container);
    expect(screen.getByRole('button', { name: 'Front matter detected' }).getAttribute('aria-expanded')).toBe('false');
  });

  it('shows no hint for a plain note with no frontmatter', async () => {
    installContentFetch(BODY);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);
    await findEditorTextarea(container);
    expect(screen.queryByText('Front matter detected')).toBeNull();
  });

  it('leaves non-markdown text files untouched', async () => {
    const jsonRaw = '{"a":1}';
    installContentFetch(jsonRaw);
    const { container } = render(
      <FileEditor asset={makeAsset({ filename: 'data.json', mimeType: 'application/json' })} isOwner />
    );

    const editor = await findEditorTextarea(container, jsonRaw);
    expect(editor.value).toBe(jsonRaw);
    expect(screen.queryByText('Front matter detected')).toBeNull();
  });
});

function savedContent(spy: ReturnType<typeof installContentFetch>) {
  const call = spy.mock.calls.find(([, init]) => init?.method === 'PUT');
  expect(call).toBeDefined();
  return JSON.parse(String(call![1]!.body)).content;
}

async function save() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true })); });
}

describe('front matter editing', () => {
  it('preserves a header ending at EOF and separates a newly added body', async () => {
    const raw = '---\n# only header\ncustom: kept\n---';
    const spy = installContentFetch(raw);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);
    const editor = await findEditorTextarea(container, '');
    await save();
    expect(savedContent(spy)).toBe(raw);
    fireEvent.change(editor, { target: { value: 'New body' } });
    await save();
    const calls = spy.mock.calls.filter(([, init]) => init?.method === 'PUT');
    expect(JSON.parse(String(calls[1][1]!.body)).content).toBe(raw + '\nNew body');
  });

  it('resets expanded header, validation, and feedback when switching assets', async () => {
    installContentFetch(RAW_FILE);
    const view = render(<FileEditor asset={makeAsset()} isOwner />);
    await findEditorTextarea(view.container);
    fireEvent.click(screen.getByText('Front matter detected'));
    fireEvent.change(screen.getByLabelText('Front matter (YAML)'), { target: { value: '---\nbad: [\n---\n' } });
    await save();
    expect(screen.getByRole('alert')).toBeDefined();
    installContentFetch('Other body');
    view.rerender(<FileEditor asset={makeAsset({ id: 'other', filename: 'other.md' })} isOwner />);
    await findEditorTextarea(view.container, 'Other body');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByLabelText('Front matter (YAML)')).toBeNull();
    expect(screen.getByText('Add front matter')).toBeDefined();
  });

  it.each(['did:imajin:person', 'did:imajin:org'])('edits a no-slug header for the effective owner %s and reloads verbatim', async (ownerDid) => {
    const header = '---\n# Keep this comment\nz_unknown: [one, two]\ntype: letter\ntitle: "Letter"\nrecipients: []\n---\n';
    const spy = installContentFetch(header + BODY);
    const asset = makeAsset({ ownerDid, metadata: {} });
    const view = render(<FileEditor asset={asset} isOwner />);
    await findEditorTextarea(view.container);
    const toggle = screen.getByRole('button', { name: 'Front matter detected' });
    expect(screen.queryByLabelText('Front matter (YAML)')).toBeNull();
    fireEvent.click(toggle);
    expect(screen.getByLabelText('Front matter (YAML)')).toHaveProperty('value', header);
    expect(screen.getByText('Front matter (YAML)').tagName).toBe('SPAN');
    const edited = header.replace('recipients: []', 'recipients: [reader@example.test]');
    fireEvent.change(screen.getByLabelText('Front matter (YAML)'), { target: { value: edited } });
    fireEvent.click(toggle);
    expect(screen.queryByLabelText('Front matter (YAML)')).toBeNull();
    await save();
    expect(savedContent(spy)).toBe(edited + BODY);
    view.unmount();
    const reloaded = render(<FileEditor asset={asset} isOwner />);
    await findEditorTextarea(reloaded.container);
    fireEvent.click(screen.getByRole('button', { name: 'Front matter detected' }));
    expect(screen.getByLabelText('Front matter (YAML)')).toHaveProperty('value', edited);
  });

  it('preserves untouched CRLF bytes, comments, order and whitespace', async () => {
    const raw = '---\r\n# comment\r\nz: 1  \r\na: "quoted"\r\n---\r\n\r\nBody\r\n';
    const spy = installContentFetch(raw);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);
    await findEditorTextarea(container, '\nBody\n');
    fireEvent.click(screen.getByText('Front matter detected'));
    await save();
    expect(savedContent(spy)).toBe(raw);
  });

  it('leaves the article structured metadata panel operational alongside the raw toggle', async () => {
    installContentFetch(RAW_FILE);
    const asset = makeAsset({ metadata: { article: { slug: 'hello', title: 'Hello', status: 'DRAFT', date: '2026-01-01' } } });
    const { container } = render(<><ArticleMetadata asset={asset} isOwner /><FileEditor asset={asset} isOwner /></>);
    await findEditorTextarea(container);
    fireEvent.click(screen.getByText('Has metadata'));
    expect(screen.getByText('Hello')).toBeDefined();
    fireEvent.click(screen.getByText('Front matter detected'));
    expect(screen.getByLabelText('Front matter (YAML)')).toHaveProperty('value', HEADER);
    fireEvent.click(screen.getByText('Edit ✏️'));
    expect(screen.getByDisplayValue('hello')).toBeDefined();
  });

  it.each([
    '---\ntitle: [unfinished\n---\n',
    '---\na: 1\na: 2\n---\n',
    'title: missing delimiters',
    '---\ntitle: no closing delimiter\n',
    '',
    '---\na: 1\n---\naccidental body',
  ])('blocks invalid or malformed header %j without writing', async (header) => {
    const spy = installContentFetch(RAW_FILE);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);
    await findEditorTextarea(container);
    fireEvent.click(screen.getByText('Front matter detected'));
    fireEvent.change(screen.getByLabelText('Front matter (YAML)'), { target: { value: header } });
    await save();
    expect(screen.getByRole('alert').textContent).toMatch(/Invalid YAML|must start and end/);
    expect(screen.getByLabelText('Front matter (YAML)').getAttribute('aria-invalid')).toBe('true');
    expect(spy.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });

  it('exposes an already-invalid YAML header for repair and blocks keyboard save', async () => {
    const spy = installContentFetch('---\ntitle: [invalid\n---\n' + BODY);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);
    await findEditorTextarea(container);
    await act(async () => { fireEvent.keyDown(globalThis, { ctrlKey: true, key: 's' }); });
    expect(screen.getByLabelText('Front matter (YAML)')).toBeDefined();
    expect(screen.getByRole('alert').textContent).toContain('Invalid YAML');
    expect(spy.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Front matter (YAML)'), { target: { value: HEADER } });
    await save();
    expect(savedContent(spy)).toBe(RAW_FILE);
  });

  it('adds an empty block and persists it across reloads', async () => {
    const spy = installContentFetch(BODY);
    const asset = makeAsset();
    const view = render(<FileEditor asset={asset} isOwner />);
    await findEditorTextarea(view.container);
    fireEvent.click(screen.getByText('Add front matter'));
    expect(screen.getByLabelText('Front matter (YAML)')).toHaveProperty('value', '---\n---\n');
    await save();
    expect(savedContent(spy)).toBe('---\n---\n' + BODY);
    view.unmount();
    const reloaded = render(<FileEditor asset={asset} isOwner />);
    await findEditorTextarea(reloaded.container);
    expect(screen.getByText('Front matter detected')).toBeDefined();
  });

  it('warns before writing a second header, supports editing instead and explicit confirmation', async () => {
    const spy = installContentFetch(RAW_FILE);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);
    const editor = await findEditorTextarea(container);
    const duplicate = '---\nrecipients: [reader@example.test]\n---\n' + BODY;
    fireEvent.change(editor, { target: { value: duplicate } });
    await save();
    expect(screen.getByRole('alert').textContent).toContain('This looks like a second header. Edit it in front matter instead?');
    expect(spy.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
    fireEvent.click(screen.getByText('Edit front matter'));
    expect(screen.getByLabelText('Front matter (YAML)')).toBeDefined();
    await save();
    await act(async () => { fireEvent.click(screen.getByText('Save anyway')); });
    expect(savedContent(spy)).toBe(HEADER + duplicate);
  });

  it.each(['did:imajin:person', 'did:imajin:org'])('allows non-owner disclosure but no editing or keyboard writes in %s context', async (ownerDid) => {
    const spy = installContentFetch(RAW_FILE);
    render(<FileEditor asset={makeAsset({ ownerDid })} isOwner={false} />);
    fireEvent.click(await screen.findByText('Front matter detected'));
    expect(screen.getByLabelText('Front matter (YAML)')).toHaveProperty('readOnly', true);
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    await act(async () => { fireEvent.keyDown(globalThis, { metaKey: true, key: 's' }); });
    expect(spy.mock.calls.filter(([, init]) => init?.method === 'PUT')).toHaveLength(0);
  });

  it('does not let a non-owner add front matter', async () => {
    installContentFetch(BODY);
    render(<FileEditor asset={makeAsset()} isOwner={false} />);
    await screen.findByText('Read-only');
    expect(screen.queryByText('Add front matter')).toBeNull();
  });

  it.each(['notes.txt', 'data.yaml', 'data.json'])('keeps header-looking non-markdown %s unchanged on save', async (filename) => {
    const spy = installContentFetch(RAW_FILE);
    const { container } = render(<FileEditor asset={makeAsset({ filename })} isOwner />);
    await findEditorTextarea(container, RAW_FILE);
    expect(screen.queryByText('Front matter detected')).toBeNull();
    expect(screen.queryByText('Add front matter')).toBeNull();
    await save();
    expect(savedContent(spy)).toBe(RAW_FILE);
  });
});

describe('save feedback', () => {
  it.each([
    [403, { error: 'This organization no longer owns this file' }, 'This organization no longer owns this file'],
    [422, { message: 'Recipient address is invalid' }, 'Recipient address is invalid'],
    [400, {}, 'Save failed (HTTP 400)'],
    [400, { error: { unexpected: true } }, 'Save failed (HTTP 400)'],
  ])('shows the server message for HTTP %s', async (status, response, expected) => {
    installContentFetch(RAW_FILE, status, response);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);
    await findEditorTextarea(container);
    await save();
    expect(screen.getByRole('alert').textContent).toBe(expected);
  });

  it.each([
    [{}, 'Saved'],
    [{ recipients: { invited: 1, granted: 2, revoked: 3 } }, 'Saved · invited 1 · granted 2 · revoked 3'],
    [{ recipients: { invited: 0, granted: 0, revoked: 0 } }, 'Saved'],
    [{ recipients: { invited: '1', granted: -1, revoked: 0.5 } }, 'Saved'],
  ])('renders optional recipient outcomes %j', async (response, expected) => {
    installContentFetch(RAW_FILE, 200, response);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);
    await findEditorTextarea(container);
    await save();
    const status = screen.getByRole('status');
    expect(status.tagName).toBe('OUTPUT');
    expect(status.textContent).toBe(expected);
  });

  it('surfaces a network error without discarding edits', async () => {
    const spy = installContentFetch(RAW_FILE);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);
    await findEditorTextarea(container);
    spy.mockRejectedValueOnce(new Error('offline'));
    await save();
    expect(screen.getByRole('alert').textContent).toContain('Network error');
    fireEvent.click(screen.getByText('Front matter detected'));
    expect(screen.getByLabelText('Front matter (YAML)')).toHaveProperty('value', HEADER);
  });
});

describe('preserving frontmatter on save', () => {
  it('reattaches the original header verbatim, unchanged, when only the body is edited', async () => {
    const spy = installContentFetch(RAW_FILE);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);

    const editor = await findEditorTextarea(container);
    vi.useFakeTimers();
    fireEvent.change(editor, { target: { value: '# Heading\n\nEdited body.' } });
    await act(async () => { fireEvent.click(screen.getByText('Save')); });
    expect(screen.getByText('Saved')).toBeDefined();

    const putCall = spy.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')!;
    expect(putCall).toBeDefined();
    expect(putCall[0]).toBe(`/media/api/assets/${ASSET_ID}/content`);
    const sent = JSON.parse(String((putCall[1] as RequestInit).body));
    expect(sent.content).toBe(`${HEADER}# Heading\n\nEdited body.`);
    // The header text — including the unknown key — is byte-identical to the original.
    expect(sent.content.startsWith(HEADER)).toBe(true);
    expect(sent.content).toContain('customKey: "kept"');
  });

  it('saves an unmodified-header body as a plain string when there is no frontmatter', async () => {
    const spy = installContentFetch(BODY);
    const { container } = render(<FileEditor asset={makeAsset()} isOwner />);

    const editor = await findEditorTextarea(container);
    vi.useFakeTimers();
    fireEvent.change(editor, { target: { value: 'Edited note.' } });
    await act(async () => { fireEvent.click(screen.getByText('Save')); });
    expect(screen.getByText('Saved')).toBeDefined();
    const putCall = spy.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')!;
    expect(putCall).toBeDefined();
    const sent = JSON.parse(String((putCall[1] as RequestInit).body));
    expect(sent.content).toBe('Edited note.');
  });
});
