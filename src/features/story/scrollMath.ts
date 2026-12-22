export function clamp(value: number, min = 0, max = 1): number {
  return Math.min(max, Math.max(min, value));
}

export function seg(progress: number, start: number, end: number): number {
  if (end === start) {
    return progress >= end ? 1 : 0;
  }
  return clamp((progress - start) / (end - start));
}

export function easeCubicInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

let activeScrollCancel: (() => void) | null = null;

/**
 * Scrolls smoothly over a fixed duration so intermediate story frames can decode.
 */
export function smoothScrollTo(targetY: number, durationMs = 600): void {
  activeScrollCancel?.();

  const maxScroll = Math.max(
    0,
    document.documentElement.scrollHeight - window.innerHeight
  );
  const clampedTarget = clamp(targetY, 0, maxScroll);
  const startY = window.scrollY;
  const deltaY = clampedTarget - startY;

  if (Math.abs(deltaY) < 1 || durationMs <= 0) {
    window.scrollTo(0, clampedTarget);
    return;
  }

  let rafId = 0;
  const startTime = performance.now();

  const cancel = () => {
    window.cancelAnimationFrame(rafId);
    window.removeEventListener("wheel", cancel);
    window.removeEventListener("touchstart", cancel);
    window.removeEventListener("pointerdown", cancel);
    window.removeEventListener("keydown", cancel);
    if (activeScrollCancel === cancel) {
      activeScrollCancel = null;
    }
  };

  activeScrollCancel = cancel;
  window.addEventListener("wheel", cancel, { passive: true });
  window.addEventListener("touchstart", cancel, { passive: true });
  window.addEventListener("pointerdown", cancel, { passive: true });
  window.addEventListener("keydown", cancel, { passive: true });

  const tick = (now: number) => {
    const progress = clamp((now - startTime) / durationMs);
    const eased = easeCubicInOut(progress);
    window.scrollTo(0, startY + deltaY * eased);

    if (progress < 1) {
      rafId = window.requestAnimationFrame(tick);
    } else {
      cancel();
    }
  };

  rafId = window.requestAnimationFrame(tick);
}
