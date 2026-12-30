// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import GithubGrantPin from '../github-grant-pin';

afterEach(cleanup);
const props = {
  audience: { type: 'dids', values: ['did:imajin:github-connection:primary'] },
  connectionPins: { github: 'artifactads', warp: 'work' },
  capability: 'github:read',
  connections: [{ provider: 'github', slot: 'primary', label: 'Personal' }],
  disabled: false, onRepair: vi.fn(),
};

describe('existing GitHub pin mismatch', () => {
  it('shows the conflicting slots and repairs only the pin in one click even with one available slot', () => {
    const onRepair = vi.fn();
    render(<GithubGrantPin {...props} onRepair={onRepair} />);
    expect(screen.getByRole('alert').textContent).toContain('artifactads disagrees with audience slot primary');
    fireEvent.click(screen.getByRole('button', { name: 'Use audience slot primary' }));
    expect(onRepair).toHaveBeenCalledTimes(1);
    expect(onRepair).toHaveBeenCalledWith({ github: 'primary' });
  });
  it.each([
    { disabled: true }, { capability: undefined }, { connections: [] },
    { connections: [{ provider: 'warp', slot: 'primary', label: 'Wrong provider' }] },
    { connections: [{ provider: 'github', slot: 'artifactads', label: 'Wrong slot' }] },
  ])('does not repair revoked, pending, capability-less or unavailable grants: %j', change => {
    const onRepair = vi.fn();
    render(<GithubGrantPin {...props} {...change} onRepair={onRepair} />);
    expect(screen.getByRole('button')).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByRole('button'));
    expect(onRepair).not.toHaveBeenCalled();
  });
  it.each([undefined, null, { github: 'primary' }, { warp: 'work' }])('does not report a consistent or unpinned grant: %j', connectionPins => {
    const { container } = render(<GithubGrantPin {...props} connectionPins={connectionPins} />);
    expect(container.textContent).toBe('');
  });
  it('reports an unbound legacy audience without choosing a credential kind for the owner', () => {
    render(<GithubGrantPin {...props} audience={{ type: 'all' }} />);
    expect(screen.getByRole('alert').textContent).toContain('Issue a credential-bound grant instead');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
