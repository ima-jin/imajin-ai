import { describe, expect, it } from 'vitest';
import { githubGrantPinError } from '../grant-pin';

const audience = (prefix = 'github-connection', slot = 'primary') => ({
  type: 'dids', values: [`did:imajin:${prefix}:${slot}`],
});

describe('audience-authoritative GitHub pin', () => {
  it.each(['github-connection', 'github-installation', 'github-pat'])('accepts only the exact %s slot', prefix => {
    expect(githubGrantPinError(audience(prefix), { github: 'primary' })).toBeNull();
    expect(githubGrantPinError(audience(prefix), { github: 'artifactads' })).toContain('disagrees with audience slot primary');
  });
  it.each([null, undefined, {}, { warp: 'work' }])('leaves other providers and unpinned grants unchanged: %j', pins => {
    expect(githubGrantPinError({ type: 'all' }, pins)).toBeNull();
  });
  it.each([null, { type: 'all' }, { type: 'dids', values: [] },
    { type: 'dids', values: ['did:imajin:github-connection:primary', 'did:imajin:github-connection:artifactads'] },
    audience('other'), audience('github-connection', 'BAD'),
  ])('refuses ambiguous or non-GitHub audience %j without inventing authority', value => {
    expect(githubGrantPinError(value, { github: 'primary' })).toContain('requires one exact GitHub credential audience');
  });
});
