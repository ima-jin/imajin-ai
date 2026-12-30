// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import FirstGrantForm from '../first-grant-form';

afterEach(cleanup);

const human = { did: 'did:imajin:employee', name: 'Employee' };
const org = { did: 'did:imajin:org', name: 'Organization' };
const credential = (kind: string, slot = 'primary') => ({
  provider: 'github', slot, label: slot,
  credentialKind: kind, audienceDid: `did:imajin:${kind}:${slot}`,
});
const pickScopes = (scopes: string[]) => {
  const picker = screen.getByLabelText('Capabilities to grant agent') as HTMLSelectElement;
  for (const option of picker.options) option.selected = scopes.includes(option.value);
  fireEvent.change(picker);
  return picker.closest('form')!;
};

describe('credential audience issuance', () => {
  it.each([human, org])('refuses inconsistent credential metadata for $name', grantor => {
    const onIssue = vi.fn();
    render(<FirstGrantForm agentLabel="agent" grantor={grantor} submitting={false}
      connections={[{ ...credential('github-connection'), slot: 'artifactads' }]} onIssue={onIssue} />);
    const form = pickScopes(['github:read']);
    fireEvent.change(screen.getByLabelText('GitHub credential audience for agent'), {
      target: { value: 'did:imajin:github-connection:primary' },
    });
    fireEvent.submit(form);
    expect(onIssue).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('disagrees with audience slot primary');
  });
  it('lists sealed PAT labels without asking the owner to type an audience DID', () => {
    const onIssue = vi.fn();
    const connections = ['repo-writer', 'workflow-writer'].map(slot => ({
      ...credential('github-pat', slot), label: slot,
    }));
    render(<FirstGrantForm agentLabel="agent" grantor={human} submitting={false} connections={connections} onIssue={onIssue} />);
    const form = pickScopes(['github:write']);
    const picker = screen.getByLabelText('GitHub credential audience for agent') as HTMLSelectElement;
    expect([...picker.options].map(option => option.textContent)).toEqual([
      'Select a credential (required)', 'repo-writer (repo-writer) — github-pat',
      'workflow-writer (workflow-writer) — github-pat',
    ]);
    fireEvent.change(picker, { target: { value: connections[1].audienceDid } });
    fireEvent.submit(form);
    expect(onIssue).toHaveBeenCalledWith(['github:write'], { github: 'workflow-writer' }, {
      type: 'dids', values: ['did:imajin:github-pat:workflow-writer'],
    });
  });
  it.each([human, org])('requires explicit single-slot choice and emits each credential contract for $name', grantor => {
    for (const kind of ['github-installation', 'github-connection', 'github-pat']) {
      const onIssue = vi.fn();
      const choice = credential(kind);
      render(<FirstGrantForm agentLabel="agent" grantor={grantor} submitting={false} connections={[choice]} onIssue={onIssue} />);
      const form = pickScopes(['github:write']);
      expect(screen.getByText(`Granting as ${grantor.name} · ${grantor.did}`)).toBeDefined();
      const picker = screen.getByLabelText('GitHub credential audience for agent') as HTMLSelectElement;
      expect(picker.value).toBe('');
      expect(picker.checkValidity()).toBe(false);
      fireEvent.submit(form);
      expect(onIssue).not.toHaveBeenCalled();
      expect(screen.getByRole('alert').textContent).toContain('No default credential');
      fireEvent.change(picker, { target: { value: choice.audienceDid } });
      fireEvent.submit(form);
      expect(onIssue).toHaveBeenCalledWith(['github:write'], { github: 'primary' }, { type: 'dids', values: [choice.audienceDid] });
      cleanup();
    }
  });

  it('never chooses between multiple slots or accepts an injected audience', () => {
    const onIssue = vi.fn();
    const connections = [credential('github-installation', 'one'), credential('github-installation', 'two')];
    render(<FirstGrantForm agentLabel="agent" grantor={org} submitting={false} connections={connections} onIssue={onIssue} />);
    const form = pickScopes(['github:read']);
    const picker = screen.getByLabelText('GitHub credential audience for agent') as HTMLSelectElement;
    expect(picker.options).toHaveLength(3);
    fireEvent.submit(form);
    expect(onIssue).not.toHaveBeenCalled();
    picker.add(new Option('foreign', 'did:imajin:github-installation:foreign'));
    fireEvent.change(picker, { target: { value: 'did:imajin:github-installation:foreign' } });
    fireEvent.submit(form);
    expect(onIssue).not.toHaveBeenCalled();
    fireEvent.change(picker, { target: { value: connections[1].audienceDid } });
    fireEvent.submit(form);
    expect(onIssue).toHaveBeenCalledWith(['github:read'], { github: 'two' }, { type: 'dids', values: [connections[1].audienceDid] });
  });

  it.each([{ connections: [] }, { connections: [{ provider: 'github', slot: 'primary', label: 'No credential metadata' }] }])('omits unavailable options and blocks widening for %j', ({ connections }) => {
    const onIssue = vi.fn();
    render(<FirstGrantForm agentLabel="agent" grantor={human} submitting={false} connections={connections} onIssue={onIssue} />);
    const form = pickScopes(['github:read']);
    expect(screen.queryByLabelText('GitHub credential audience for agent')).toBeNull();
    expect(screen.getByRole('button')).toHaveProperty('disabled', true);
    fireEvent.submit(form);
    expect(onIssue).not.toHaveBeenCalled();
  });

  it('drops a deselected GitHub audience and preserves another provider pin', () => {
    const onIssue = vi.fn();
    const choice = credential('github-pat');
    const connections = [choice, ...['one', 'two'].map(slot => ({ provider: 'warp', slot, label: slot }))];
    render(<FirstGrantForm agentLabel="agent" grantor={human} submitting={false} connections={connections} onIssue={onIssue} />);
    const form = pickScopes(['github:read', 'warp:dispatch']);
    fireEvent.change(screen.getByLabelText('GitHub credential audience for agent'), { target: { value: choice.audienceDid } });
    fireEvent.change(screen.getByLabelText('warp connection'), { target: { value: 'two' } });
    fireEvent.submit(form);
    expect(onIssue).toHaveBeenLastCalledWith(['github:read', 'warp:dispatch'], { warp: 'two', github: 'primary' }, {
      type: 'dids', values: [choice.audienceDid],
    });
    pickScopes(['messages:read']);
    fireEvent.submit(form);
    expect(onIssue).toHaveBeenLastCalledWith(['messages:read'], undefined, { type: 'all' });
    pickScopes(['github:read']);
    expect(screen.getByLabelText('GitHub credential audience for agent')).toHaveProperty('value', '');
  });

  it.each([{ grantor: null, submitting: false }, { grantor: org, submitting: true }, { grantor: org, submitting: false, disabled: true }])('cannot submit when identity or form is blocked: %j', props => {
    const onIssue = vi.fn();
    render(<FirstGrantForm agentLabel="agent" {...props} onIssue={onIssue} />);
    fireEvent.submit(pickScopes(['messages:read']));
    expect(onIssue).not.toHaveBeenCalled();
  });
});
