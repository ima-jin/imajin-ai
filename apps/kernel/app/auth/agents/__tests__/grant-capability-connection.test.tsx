// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import GrantCapabilityConnection from '../grant-capability-connection';

afterEach(cleanup);
const primary = { provider: 'github', slot: 'primary', label: 'Personal' };
const artifact = { provider: 'github', slot: 'artifact', label: 'Artifact' };
const props = {
  capability: 'github:read', grantId: 'grant_1', connections: [primary, artifact],
  disabled: false, onChange: vi.fn(),
};
const label = 'Connection for github:read on grant grant_1';

describe('capability connection control', () => {
  it('does not count duplicate purpose rows as multiple slots', () => {
    render(<GrantCapabilityConnection {...props} connections={[primary, primary]} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByText('Connection: Personal (primary)')).toBeDefined();
  });
  it('renders nothing when there are no connections or pin', () => {
    const { container } = render(<GrantCapabilityConnection {...props} connections={[]} />);
    expect(container.textContent).toBe('');
  });
  it('does not misrepresent an unpinned non-primary slot as the connection in use', () => {
    render(<GrantCapabilityConnection {...props} connections={[artifact]} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByText('Connection: default primary (not connected); available: Artifact (artifact)')).toBeDefined();
  });
  it('shows a single pinned non-primary connection by label', () => {
    render(<GrantCapabilityConnection {...props} connections={[artifact]} connectionPins={{ github: 'artifact' }} />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByText('Connection: Artifact (artifact)')).toBeDefined();
  });
  it('shows an unavailable pin without silently selecting a live fallback', () => {
    const onChange = vi.fn();
    render(<GrantCapabilityConnection {...props} connectionPins={{ github: 'gone' }} onChange={onChange} />);
    const select = screen.getByLabelText(label) as HTMLSelectElement;
    expect(select.value).toBe('gone');
    expect(screen.getByText('gone (unavailable)')).toBeDefined();
    fireEvent.change(select, { target: { value: 'artifact' } });
    expect(onChange).toHaveBeenCalledWith({ github: 'artifact' });
  });
  it('disables changes for revoked or pending capability rows', () => {
    render(<GrantCapabilityConnection {...props} disabled />);
    expect((screen.getByLabelText(label) as HTMLSelectElement).disabled).toBe(true);
  });
});
