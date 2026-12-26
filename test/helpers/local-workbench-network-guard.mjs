// Test-only preload for the real CLI: lifecycle checks must never contact providers.
// Any unexpected fetch is reported even when production code catches the failure.
globalThis.fetch = async () => {
  process.send?.({ type: 'unexpected-network' });
  throw Error('Network is disabled for the offline CLI lifecycle test');
};
