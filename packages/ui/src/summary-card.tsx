'use client';

import { useEffect, useRef, type HTMLAttributes, type ReactNode } from 'react';

export interface SummaryCardProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  title: string;
  status?: ReactNode;
  count?: number;
  needsAction?: boolean;
  action?: ReactNode;
  children: ReactNode;
}

/** Keeps children mounted so polling, form values and authorization stay panel-owned. */
export function SummaryCard({
  title, status, count, needsAction = false, action, children, className = '', ...props
}: Readonly<SummaryCardProps>) {
  const disclosure = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (disclosure.current) disclosure.current.open = needsAction;
  }, [needsAction]);

  return (
    <section {...props} aria-label={props['aria-label'] ?? title} data-needs-action={needsAction}
      className={`min-w-0 border border-gray-700 bg-[#12121a] ${className}`}>
      <div className="flex flex-wrap min-w-0 items-start gap-3">
        <details ref={disclosure} className="min-w-0 flex-1">
          <summary className="min-h-11 cursor-pointer px-3 py-3 font-mono text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-400">
            <h2 className="inline font-semibold text-gray-100">{title}</h2>
            {count !== undefined && <span className="ml-2 text-gray-400">({count})</span>}
            <span className={`ml-3 text-xs ${needsAction ? 'text-amber-300' : 'text-gray-400'}`}>
              {status ?? (needsAction ? 'Needs action' : 'No action needed')}
            </span>
          </summary>
          <div className="min-w-0 border-t border-gray-700 p-3">{children}</div>
        </details>
        {action && <div className="shrink-0 py-2 pr-3">{action}</div>}
      </div>
    </section>
  );
}

/** Render actionable rows first. With listLabel, renderItem must return a native li. */
export function SummaryList<T>({
  items, needsAction, renderItem, collapseHealthy = true, listLabel,
}: Readonly<{
  items: readonly T[];
  needsAction: (item: T) => boolean;
  renderItem: (item: T) => ReactNode;
  collapseHealthy?: boolean;
  listLabel?: string;
}>) {
  const asList = listLabel !== undefined;
  const actionable = items.filter(needsAction);
  const healthy = items.filter(item => !needsAction(item));
  let remainder: ReactNode = healthy.map(renderItem);
  if (collapseHealthy && healthy.length > 0) {
    const body = asList ? <ul className="space-y-2">{remainder}</ul> : remainder;
    const card = <SummaryCard title={`+${healthy.length} healthy`} status="Show details">{body}</SummaryCard>;
    remainder = asList ? <li>{card}</li> : card;
  }
  const content = <>{actionable.map(renderItem)}{remainder}</>;
  return asList ? <ul aria-label={listLabel} className="space-y-2">{content}</ul> : content;
}
