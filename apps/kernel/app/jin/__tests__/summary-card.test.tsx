// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { createElement as h } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SummaryCard, SummaryList } from '@imajin/ui';

afterEach(cleanup);

describe('SummaryCard', () => {
  it('defaults closed, shows a count and retains its body for one-click disclosure', () => {
    const { container } = render(h(SummaryCard, { title: 'Grants', count: 14, children: 'All grant details' }));
    const details = container.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(screen.getByText('(14)')).toBeDefined();
    expect(screen.getByText('No action needed')).toBeDefined();
    expect(details.textContent).toContain('All grant details');
    fireEvent.click(container.querySelector('summary')!);
    expect(details.open).toBe(true);
  });

  it('opens for action, follows new attention, and respects manual disclosure between polls', () => {
    const props = { title: 'Inbox', children: 'Approve', needsAction: true };
    const { container, rerender } = render(h(SummaryCard, props));
    const details = container.querySelector('details')!;
    expect(details.open).toBe(true);
    fireEvent.click(container.querySelector('summary')!);
    expect(details.open).toBe(false);
    rerender(h(SummaryCard, { ...props, count: 2 }));
    expect(details.open).toBe(false);
    rerender(h(SummaryCard, { ...props, needsAction: false }));
    expect(details.open).toBe(false);
    rerender(h(SummaryCard, props));
    expect(details.open).toBe(true);
  });

  it('keeps its primary action outside the disclosure control', () => {
    const { container } = render(h(SummaryCard, {
      title: 'Connector', action: h('a', { href: '/configure' }, 'Configure'), children: 'Configuration',
    }));
    expect(screen.getByRole('link', { name: 'Configure' }).closest('summary')).toBeNull();
    expect(container.querySelector('details')!.open).toBe(false);
  });
});

it('avoids nested disclosure when an owning card already collapses a fully healthy list', () => {
  const { container } = render(h(SummaryList<string>, {
    items: ['Healthy'], collapseHealthy: false, needsAction: () => false,
    renderItem: item => h('p', { key: item }, item),
  }));
  expect(container.querySelector('details')).toBeNull();
  expect(screen.getByText('Healthy')).toBeDefined();
});

it('puts actionable rows first and counts every healthy row without removing any', () => {
  const { container } = render(h(SummaryList<{ id: string; action: boolean }>, {
    items: [{ id: 'Healthy A', action: false }, { id: 'Failure', action: true }, { id: 'Healthy B', action: false }],
    needsAction: item => item.action,
    renderItem: item => h('p', { key: item.id }, item.id),
  }));
  expect(container.firstElementChild?.textContent).toBe('Failure');
  expect(screen.getByText('+2 healthy')).toBeDefined();
  expect(container.querySelector('details')!.open).toBe(false);
  fireEvent.click(container.querySelector('summary')!);
  expect(container.querySelector('details')!.open).toBe(true);
  expect(screen.getByText('Healthy A')).toBeDefined();
  expect(screen.getByText('Healthy B')).toBeDefined();
});

it('does not render an empty healthy disclosure', () => {
  const { container } = render(h(SummaryList<string>, {
    items: ['Action'], needsAction: () => true, renderItem: item => h('p', { key: item }, item),
  }));
  expect(container.querySelector('details')).toBeNull();
});

it.each([true, false])('uses native ul/li structure without ARIA list substitutes (collapseHealthy: %s)', collapseHealthy => {
  const { container } = render(h(SummaryList<{ id: string; action: boolean }>, {
    items: [{ id: 'Healthy', action: false }, { id: 'Failure', action: true }],
    listLabel: 'Threads', collapseHealthy, needsAction: item => item.action,
    renderItem: item => h('li', { key: item.id }, item.id),
  }));
  const list = screen.getByRole('list', { name: 'Threads' });
  expect(list.tagName).toBe('UL');
  expect(list.firstElementChild?.textContent).toBe('Failure');
  for (const ul of container.querySelectorAll('ul')) {
    expect([...ul.children].every(child => child.tagName === 'LI')).toBe(true);
  }
  expect(container.querySelector('[role="list"], [role="listitem"]')).toBeNull();
});
