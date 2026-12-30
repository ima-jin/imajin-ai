import type { InstanceLifecyclePayload, InstanceLifecycleType, ReactorHandler } from '../types';

export interface InstanceRuntimeCommand {
  type: InstanceLifecycleType;
  issuer: string;
  subject: string;
  scope: 'instance';
  payload: InstanceLifecyclePayload;
}

export type InstanceRuntimeExecutor = (event: InstanceRuntimeCommand) => Promise<void>;
const KEY = Symbol.for('@imajin/bus:instance-runtime');
type Holder = { [KEY]?: Map<string, InstanceRuntimeExecutor> };

/** Each adapter owns only its target; boot registration survives Next chunking. */
export function registerInstanceRuntime(target: 'imajin-ml' | 'owner-box', executor: InstanceRuntimeExecutor | null): void {
  const holder = globalThis as Holder;
  const executors = holder[KEY] ??= new Map();
  if (executor) executors.set(target, executor);
  else executors.delete(target);
}

/** Authentication, durable ordering and dedupe belong to the registered executor. */
export const instanceRuntimeReactor: ReactorHandler = async event => {
  if (event.scope !== 'instance' || ![
    'instance.created', 'instance.started', 'instance.stopped', 'instance.destroyed',
  ].includes(event.type)) return;
  const target = event.payload?.target;
  if (typeof target !== 'string') return;
  const executor = (globalThis as Holder)[KEY]?.get(target);
  if (!executor) return;
  // Strip bus-added timestamp/correlation fields: they are not in the signed proof.
  await executor({
    type: event.type as InstanceLifecycleType, issuer: event.issuer, subject: event.subject,
    scope: 'instance', payload: event.payload as InstanceLifecyclePayload,
  });
};
