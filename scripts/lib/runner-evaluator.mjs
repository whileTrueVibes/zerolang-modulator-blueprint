import { fail } from './runner-core.mjs';

// Capabilities are derived from the pinned implementation only, never from
// candidate output, CLI flags, environment variables, or a reference ready flag.
export const publishedCallPaths = Object.freeze([
  'direct-receipt', 'npm-test', 'gate-full', 'gate-compact', 'public-cases', 'audit',
]);

// Isolated evaluator work is deferred to M3. Published verification remains
// closed in M2 with no registered adapter, worker transport, or enablement switch.
export function evaluatorReadiness(profile) {
  return {
    ready: false,
    reason: 'EVALUATOR_UNAVAILABLE',
    scope: profile,
    adapter_id: null,
    required_paths: [...publishedCallPaths],
    supported_paths: [],
  };
}

export function requireEvaluator(profile) {
  const readiness = evaluatorReadiness(profile);
  if (!readiness.ready) fail(readiness.reason);
  return readiness;
}
