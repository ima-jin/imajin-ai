import { describe, expect, it } from 'vitest';
import { splitEditorFrontmatter, frontmatterError, recipientSaveMessage } from '../editor-frontmatter';

describe('editor-only raw splitting', () => {
  it.each([
    '---\n---\nbody',
    '---\n# comment only\n---\nbody',
    '---\ninvalid: [\n---\nbody',
    '---\r\nz: 1\r\na: 2\r\n---\r\nbody',
    '---\nx: 1\n---',
  ])('round-trips %j exactly, including empty and invalid YAML', (raw) => {
    const { header, body } = splitEditorFrontmatter(raw);
    expect(header).not.toBe('');
    expect(header + body).toBe(raw);
  });

  it.each(['body\n---\nx: 1\n---\n', '---\nx: no closing delimiter', '---not a delimiter\nbody'])('does not split body content %j', (raw) => {
    expect(splitEditorFrontmatter(raw)).toEqual({ header: '', body: raw, yaml: '' });
  });

  it('accepts empty and comment-only YAML', () => {
    expect(frontmatterError('---\n---\n')).toBeNull();
    expect(frontmatterError('---\n# comment\n---\n')).toBeNull();
  });

  it.each([undefined, null, 'unexpected', 3, {}, { invited: Number.NaN }])('ignores absent or invalid outcomes %j', (value) => {
    expect(recipientSaveMessage(value)).toBe('Saved');
  });
});
