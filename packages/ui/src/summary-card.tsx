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

/** Render actionable rows first; retain the rest behind a single counted disclosure. */
export function SummaryList<T>({
  items, needsAction, renderItem, collapseHealthy = true,
}: Readonly<{
  items: readonly T[];
  needsAction: (item: T) => boolean;
  renderItem: (item: T) => ReactNode;
  collapseHealthy?: boolean;
}>) {
  const actionable = items.filter(needsAction);
  const healthy = items.filter(item => !needsAction(item));
  if (!collapseHealthy) return <>{actionable.map(renderItem)}{healthy.map(renderItem)}</>;
  return (
    <>
      {actionable.map(renderItem)}
      {healthy.length > 0 && <SummaryCard title={`+${healthy.length} healthy`} status="Show details">
        {healthy.map(renderItem)}
      </SummaryCard>}
    </>
  );
}
