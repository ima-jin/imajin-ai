'use client';

// Every export in this file is a component or hook. themeInitScript,
// buildServiceMetadata, getServiceRuntimeEnv, BRAND, and the acting-as
// helpers live in ./server.ts instead — see that file for why.
export { NavBar } from './nav-bar';
export type { NavBarProps, NavIdentity, ServiceUrls } from './nav-bar';
export { AppLauncher } from './app-launcher';
export type { AppLauncherProps, LauncherService } from './app-launcher';
export { Button } from './button';
export { SummaryCard, SummaryList } from './summary-card';
export type { SummaryCardProps } from './summary-card';
export { BalanceBadge } from './balance-badge';
export type { BalanceBadgeProps } from './balance-badge';
export { ImajinFooter } from './footer';
export { BuildInfo } from './BuildInfo';
export { MarkdownEditor } from './MarkdownEditor';
export type { MarkdownEditorProps } from './MarkdownEditor';
export { MarkdownContent } from './MarkdownContent';
export type { MarkdownContentProps } from './MarkdownContent';
export { ConnectionPicker } from './connection-picker';
export type { ConnectionPickerProps } from './connection-picker';

export { ToastProvider, useToast } from './toast';
export type { ToastType } from './toast';

export { NotificationProvider, useNotifications } from './notification-provider';
export type { Notification, NotificationContextValue } from './notification-provider';
export { NotificationBell } from './notification-bell';

export { ActionSheet } from './action-sheet';
export { AppShell } from './app-shell';
export { DidShareListEditor } from './DidShareListEditor';
export { MoneyInput } from './MoneyInput';
export type {
  AppShellProps,
  AppShellHeaderProps,
  AppShellBodyProps,
  AppShellFooterProps,
  AppShellSplitProps,
  AppShellPaneProps,
} from './app-shell';

export { useIdentities } from './use-identities';
export type { GroupIdentity } from './use-identities';
