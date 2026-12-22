import { useCallback, useEffect, useRef } from "react";

const DESKTOP_FPS = 24;
const DESKTOP_GRAB_WIDTH = 1600;
const DESKTOP_GRAB_HEIGHT = 900;

const CONSTRAINED_FPS = 15;
const CONSTRAINED_GRAB_WIDTH = 960;
const CONSTRAINED_GRAB_HEIGHT = 540;

const MAX_CACHED_FRAMES = 240;

interface VideoFrameMetadata {
  mediaTime: number;
}

type VideoWithFrameCallback = HTMLVideoElement & {
  requestVideoFrameCallback?: (
    callback: (now: number, metadata: VideoFrameMetadata) => void
  ) => number;
};

type NavigatorWithDeviceMemory = Navigator & {
  deviceMemory?: number;
};

export interface VideoFrameCacheController {
  setWantedProgress: (videoProgress: number) => void;
  getShownFrameIndex: () => number;
  resizeCanvas: () => void;
}

function getCaptureConfig(): {
  fps: number;
  width: number;
  height: number;
} {
  const deviceMemory = (navigator as NavigatorWithDeviceMemory).deviceMemory;
  const isConstrained =
    window.innerWidth <= 820 ||
    (typeof deviceMemory === "number" && deviceMemory <= 4);

  if (isConstrained) {
    return {
      fps: CONSTRAINED_FPS,
      width: CONSTRAINED_GRAB_WIDTH,
      height: CONSTRAINED_GRAB_HEIGHT,
    };
  }

  return {
    fps: DESKTOP_FPS,
    width: DESKTOP_GRAB_WIDTH,
    height: DESKTOP_GRAB_HEIGHT,
  };
}

function getFrameTime(index: number, totalFrames: number, duration: number): number {
  if (totalFrames <= 1) {
    return 0;
  }
  return (index / (totalFrames - 1)) * Math.max(0, duration - 0.01);
}

function drawCoverBitmap(canvas: HTMLCanvasElement, bitmap: ImageBitmap): boolean {
  const ctx = canvas.getContext("2d");
  if (!ctx || canvas.width <= 0 || canvas.height <= 0) {
    return false;
  }
  const cw = canvas.width;
  const ch = canvas.height;
  const bw = bitmap.width;
  const bh = bitmap.height;
  const scale = Math.max(cw / bw, ch / bh);
  const drawWidth = bw * scale;
  const drawHeight = bh * scale;
  const drawX = (cw - drawWidth) / 2;
  const drawY = (ch - drawHeight) / 2;
  ctx.drawImage(bitmap, drawX, drawY, drawWidth, drawHeight);
  return true;
}

export function useVideoFrameCache(
  videoRef: React.RefObject<HTMLVideoElement | null>,
  canvasRef: React.RefObject<HTMLCanvasElement | null>
): VideoFrameCacheController {
  const frameCountRef = useRef<number>(121);
  const framesRef = useRef<(Blob | null)[]>([]);
  const wantFrameRef = useRef<number>(0);
  const shownFrameRef = useRef<number>(-1);
  const isBusyRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);
  const lastBitmapRef = useRef<ImageBitmap | null>(null);
  const activeBitmapsRef = useRef<Set<ImageBitmap>>(new Set());
  const prioritizeSeekRef = useRef<(() => void) | null>(null);

  const releaseBitmap = useCallback((bitmap: ImageBitmap | null) => {
    if (!bitmap) {
      return;
    }
    activeBitmapsRef.current.delete(bitmap);
    bitmap.close();
  }, []);

  const findNearestFrame = useCallback((target: number): number => {
    const frames = framesRef.current;
    const total = frames.length;
    if (total === 0) {
      return -1;
    }
    const clampedTarget = Math.max(0, Math.min(total - 1, target));
    if (frames[clampedTarget]) {
      return clampedTarget;
    }
    for (let offset = 1; offset < total; offset++) {
      const lower = clampedTarget - offset;
      if (lower >= 0 && frames[lower]) {
        return lower;
      }
      const upper = clampedTarget + offset;
      if (upper < total && frames[upper]) {
        return upper;
      }
    }
    return -1;
  }, []);

  const drawWantedFrame = useCallback(() => {
    if (isBusyRef.current || !isMountedRef.current) {
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    const nearestIndex = findNearestFrame(wantFrameRef.current);
    if (nearestIndex < 0 || nearestIndex === shownFrameRef.current) {
      return;
    }
    const blob = framesRef.current[nearestIndex];
    if (!blob) {
      return;
    }

    isBusyRef.current = true;
    createImageBitmap(blob)
      .then((bitmap) => {
        activeBitmapsRef.current.add(bitmap);

        if (!isMountedRef.current) {
          releaseBitmap(bitmap);
          return;
        }

        if (drawCoverBitmap(canvas, bitmap)) {
          const previous = lastBitmapRef.current;
          lastBitmapRef.current = bitmap;
          if (previous && previous !== bitmap) {
            releaseBitmap(previous);
          }
          shownFrameRef.current = nearestIndex;
        } else {
          releaseBitmap(bitmap);
        }
      })
      .catch(() => {
        // Keep the last valid frame on screen if a single decode fails.
      })
      .finally(() => {
        isBusyRef.current = false;
        if (!isMountedRef.current) {
          return;
        }
        const updatedNearest = findNearestFrame(wantFrameRef.current);
        if (updatedNearest >= 0 && updatedNearest !== shownFrameRef.current) {
          drawWantedFrame();
        }
      });
  }, [canvasRef, findNearestFrame, releaseBitmap]);

  const resizeCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const nextWidth = Math.max(1, Math.round(canvas.clientWidth * dpr));
    const nextHeight = Math.max(1, Math.round(canvas.clientHeight * dpr));
    if (canvas.width !== nextWidth || canvas.height !== nextHeight) {
      canvas.width = nextWidth;
      canvas.height = nextHeight;

      // Resizing clears the canvas; repaint immediately so no blank frame flashes.
      if (lastBitmapRef.current) {
        drawCoverBitmap(canvas, lastBitmapRef.current);
      } else {
        shownFrameRef.current = -1;
        drawWantedFrame();
      }
    }
  }, [canvasRef, drawWantedFrame]);

  useEffect(() => {
    isMountedRef.current = true;
    const video = videoRef.current as VideoWithFrameCallback | null;
    if (!video) {
      return;
    }

    const { fps: baseFps, width: grabWidth, height: grabHeight } = getCaptureConfig();
    let isDisposed = false;
    let isInitialized = false;
    let isSeekMode = false;
    let isSeeking = false;
    let totalFrames = 121;
    let videoDuration = 5.04;
    let lastCapturedFrame = 0;

    const grabCanvas = document.createElement("canvas");
    grabCanvas.width = grabWidth;
    grabCanvas.height = grabHeight;
    const grabCtx = grabCanvas.getContext("2d");

    const findNearestUncached = (target: number): number => {
      const frames = framesRef.current;
      const total = frames.length;
      if (total === 0) {
        return -1;
      }
      const clampedTarget = Math.max(0, Math.min(total - 1, target));
      if (!frames[clampedTarget]) {
        return clampedTarget;
      }
      for (let offset = 1; offset < total; offset++) {
        const lower = clampedTarget - offset;
        if (lower >= 0 && !frames[lower]) {
          return lower;
        }
        const upper = clampedTarget + offset;
        if (upper < total && !frames[upper]) {
          return upper;
        }
      }
      return -1;
    };

    const captureFrame = (index: number, quality: number, onCaptured?: () => void) => {
      if (!grabCtx || isDisposed || framesRef.current[index]) {
        onCaptured?.();
        return;
      }
      try {
        grabCtx.drawImage(video, 0, 0, grabWidth, grabHeight);
        grabCanvas.toBlob(
          (blob) => {
            if (isDisposed || !blob) {
              onCaptured?.();
              return;
            }
            framesRef.current[index] = blob;
            lastCapturedFrame = index;
            if (
              index === wantFrameRef.current ||
              shownFrameRef.current < 0 ||
              index === 0 ||
              Math.abs(index - wantFrameRef.current) <
                Math.abs(shownFrameRef.current - wantFrameRef.current)
            ) {
              drawWantedFrame();
            }
            onCaptured?.();
          },
          "image/jpeg",
          quality
        );
      } catch {
        onCaptured?.();
      }
    };

    let activeSeekTarget = -1;
    const handleSeeked = () => {
      isSeeking = false;
      if (isDisposed) {
        return;
      }
      const index =
        activeSeekTarget >= 0
          ? activeSeekTarget
          : findNearestUncached(wantFrameRef.current);
      activeSeekTarget = -1;
      if (index < 0) {
        video.removeEventListener("seeked", handleSeeked);
        return;
      }
      captureFrame(index, index === 0 ? 0.9 : 0.86, () => {
        if (!isDisposed) {
          scheduleNextSeek();
        }
      });
    };

    const scheduleNextSeek = () => {
      if (isDisposed || isSeeking || !isInitialized) {
        return;
      }
      const nextIndex = findNearestUncached(wantFrameRef.current);
      if (nextIndex < 0) {
        video.removeEventListener("seeked", handleSeeked);
        return;
      }
      activeSeekTarget = nextIndex;
      isSeeking = true;
      const targetTime = getFrameTime(nextIndex, totalFrames, videoDuration);
      if (Math.abs(video.currentTime - targetTime) < 0.002) {
        activeSeekTarget = -1;
        isSeeking = false;
        captureFrame(nextIndex, nextIndex === 0 ? 0.9 : 0.86, scheduleNextSeek);
        return;
      }
      video.currentTime = targetTime;
    };

    const enterSeekMode = () => {
      if (isSeekMode || isDisposed || !isInitialized) {
        return;
      }
      isSeekMode = true;
      video.pause();
      video.addEventListener("seeked", handleSeeked);
      scheduleNextSeek();
    };

    prioritizeSeekRef.current = () => {
      if (!isInitialized || isDisposed) {
        return;
      }
      const wanted = wantFrameRef.current;
      if (framesRef.current[wanted]) {
        return;
      }
      if (!isSeekMode && Math.abs(wanted - lastCapturedFrame) > 8) {
        enterSeekMode();
      } else if (isSeekMode && !isSeeking) {
        scheduleNextSeek();
      }
    };

    const startCaching = () => {
      if (isInitialized || isDisposed || !Number.isFinite(video.duration)) {
        return;
      }
      isInitialized = true;
      videoDuration = video.duration;
      const rawFrameCount = Math.max(2, Math.round(videoDuration * baseFps));
      totalFrames = Math.min(MAX_CACHED_FRAMES, rawFrameCount);
      frameCountRef.current = totalFrames;
      framesRef.current = new Array<Blob | null>(totalFrames).fill(null);

      // Capture frame 0 immediately when starting at the hero, otherwise seek near the current scroll position first.
      if (wantFrameRef.current <= 2) {
        captureFrame(0, 0.9);
      }

      if (
        wantFrameRef.current > 2 ||
        typeof video.requestVideoFrameCallback !== "function"
      ) {
        enterSeekMode();
        return;
      }

      const effectiveFps = (totalFrames - 1) / Math.max(0.01, videoDuration - 0.01);
      const handleVideoFrame = (_now: number, metadata: VideoFrameMetadata) => {
        if (isDisposed || isSeekMode) {
          return;
        }
        const frameIndex = Math.min(
          totalFrames - 1,
          Math.round(metadata.mediaTime * effectiveFps)
        );
        if (frameIndex > 0 && !framesRef.current[frameIndex]) {
          captureFrame(frameIndex, 0.86);
        }
        if (!video.ended && !isSeekMode) {
          video.requestVideoFrameCallback?.(handleVideoFrame);
        }
      };

      video.requestVideoFrameCallback(handleVideoFrame);
      video.play().catch(() => {
        if (!isDisposed) {
          enterSeekMode();
        }
      });
    };

    resizeCanvas();
    if (video.readyState >= 2) {
      startCaching();
    } else {
      video.addEventListener("loadeddata", startCaching);
    }

    return () => {
      isDisposed = true;
      isMountedRef.current = false;
      prioritizeSeekRef.current = null;
      video.removeEventListener("loadeddata", startCaching);
      video.removeEventListener("seeked", handleSeeked);
      activeBitmapsRef.current.forEach((bitmap) => bitmap.close());
      activeBitmapsRef.current.clear();
      lastBitmapRef.current = null;
    };
  }, [drawWantedFrame, releaseBitmap, resizeCanvas, videoRef]);

  const setWantedProgress = useCallback(
    (videoProgress: number) => {
      const nextWant = Math.round(videoProgress * (frameCountRef.current - 1));
      if (nextWant !== wantFrameRef.current) {
        wantFrameRef.current = nextWant;
        prioritizeSeekRef.current?.();
      }
      drawWantedFrame();
    },
    [drawWantedFrame]
  );

  const getShownFrameIndex = useCallback(() => {
    return shownFrameRef.current;
  }, []);

  return {
    setWantedProgress,
    getShownFrameIndex,
    resizeCanvas,
  };
}
