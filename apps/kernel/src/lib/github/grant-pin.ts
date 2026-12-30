import { githubConnectionBinding } from './connection-binding';

/** The audience is authority; a pin may agree with it, never retarget it. */
export function githubGrantPinError(audience: unknown, pins?: Record<string, string> | null): string | null {
  if (!pins || !Object.hasOwn(pins, 'github')) return null;
  const binding = githubConnectionBinding(audience);
  if (!binding) {
    return 'GitHub connection pin requires one exact GitHub credential audience. Issue a credential-bound grant instead.';
  }
  if (pins.github !== binding.label) {
    return `GitHub connection pin ${pins.github} disagrees with audience slot ${binding.label}. Use ${binding.label}, or issue a new grant for the desired credential; the audience will not be changed.`;
  }
  return null;
}
