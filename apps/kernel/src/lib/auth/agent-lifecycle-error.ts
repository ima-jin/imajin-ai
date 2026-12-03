export class AgentLifecycleError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
    this.name = 'AgentLifecycleError';
  }
}
