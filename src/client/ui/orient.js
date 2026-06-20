// Orientation hook. matchMedia handles the snap to portrait/landscape, and
// a resize listener picks up everything else (iframe sizing, dev-tool dock,
// rotate-while-locked).

export function onOrientChange(cb) {
  const mq = window.matchMedia('(orientation: portrait)');

  function fire() {
    const portrait = mq.matches || window.innerHeight > window.innerWidth;
    cb(portrait ? 'portrait' : 'landscape');
  }

  // matchMedia events fire on the actual orientation change; resize fires
  // when the viewport size changes for other reasons. Both call fire().
  if (mq.addEventListener) mq.addEventListener('change', fire);
  else if (mq.addListener) mq.addListener(fire); // Safari < 14

  window.addEventListener('resize', fire);
  window.addEventListener('orientationchange', fire);

  // Initial sync, deferred so callers can finish setup first.
  queueMicrotask(fire);

  return function dispose() {
    if (mq.removeEventListener) mq.removeEventListener('change', fire);
    else if (mq.removeListener) mq.removeListener(fire);
    window.removeEventListener('resize', fire);
    window.removeEventListener('orientationchange', fire);
  };
}
