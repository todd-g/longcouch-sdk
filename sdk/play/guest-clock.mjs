// An ordered guest cannot advance without its next host row. Wake on delivery
// and continue a backlog one task at a time. Recursively nesting zero-delay
// timers adds a browser minimum delay even when the emulator is already late.
export function guestClock(tick, scope = globalThis) {
  const channel = typeof scope.MessageChannel === 'function' ? new scope.MessageChannel() : null;
  let timer,
    pending = false,
    closed = false;
  function run() {
    pending = false;
    timer = undefined;
    if (!closed) tick();
  }
  if (channel) channel.port1.onmessage = run;
  function wake() {
    if (pending || closed) return;
    if (timer !== undefined) {
      scope.clearTimeout(timer);
      timer = undefined;
    }
    pending = true;
    if (channel) channel.port2.postMessage('guest-tick');
    else timer = scope.setTimeout(run, 0);
  }
  return {
    wake,
    schedule(backlog, paused) {
      if (pending || closed) return;
      if (backlog && !paused) return wake();
      if (timer !== undefined) scope.clearTimeout(timer);
      // Continue publishing controls and frame acknowledgements if no rows arrive.
      timer = scope.setTimeout(run, paused ? 40 : 8);
    },
    close() {
      if (closed) return;
      closed = true;
      if (timer !== undefined) {
        scope.clearTimeout(timer);
        timer = undefined;
      }
      channel?.port1.close();
      channel?.port2.close();
    },
  };
}
