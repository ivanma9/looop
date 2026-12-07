"use client";

import { useEffect, useRef } from "react";

export type WaveTone = "idle" | "user" | "agent";

const BARS = 56;
const TONE_VAR: Record<WaveTone, string> = { idle: "--ink-3", user: "--accent", agent: "--verified" };

/**
 * A scrolling strip of loudness bars. `levelRef` is read every frame instead of passed as a prop, so a
 * 60 Hz level stream never re-renders React. With reduced motion the strip updates a few times a second and does not glide.
 */
export function Waveform({ levelRef, tone }: { levelRef: React.RefObject<number>; tone: WaveTone }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const toneRef = useRef(tone);

  useEffect(() => {
    toneRef.current = tone;
  }, [tone]);

  useEffect(() => {
    const element = canvas.current;
    const context = element?.getContext("2d");
    if (!element || !context) return;

    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    // getComputedStyle every frame forces a style recalculation; the colour only changes with the tone or the theme.
    const colours = new Map<WaveTone, string>();
    const colourOf = (tone: WaveTone) => {
      let colour = colours.get(tone);
      if (colour === undefined) {
        colour = getComputedStyle(element).getPropertyValue(TONE_VAR[tone]).trim() || "currentColor";
        colours.set(tone, colour);
      }
      return colour;
    };
    const theme = window.matchMedia("(prefers-color-scheme: dark)");
    const forgetColours = () => colours.clear();
    theme.addEventListener("change", forgetColours);
    const history = new Float32Array(BARS);
    let width = 0;
    let height = 0;
    let lastPush = 0;
    let frame = 0;

    const resize = () => {
      const ratio = window.devicePixelRatio || 1;
      const box = element.getBoundingClientRect();
      width = box.width;
      height = box.height;
      element.width = Math.round(width * ratio);
      element.height = Math.round(height * ratio);
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
    };
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();

    const draw = (now: number) => {
      if (now - lastPush >= (reducedMotion.matches ? 250 : 45)) {
        lastPush = now;
        history.copyWithin(0, 1);
        // A faint breathing floor keeps the strip alive while nobody is talking.
        const floor = reducedMotion.matches ? 0.04 : 0.04 + 0.02 * Math.sin(now / 600);
        history[BARS - 1] = Math.max(levelRef.current, floor);
      }

      context.clearRect(0, 0, width, height);
      context.fillStyle = colourOf(toneRef.current);
      const slot = width / BARS;
      const barWidth = Math.max(2, slot * 0.56);
      for (let i = 0; i < BARS; i++) {
        const barHeight = Math.max(3, history[i] * (height - 4));
        context.globalAlpha = 0.25 + 0.75 * (i / (BARS - 1));
        context.beginPath();
        context.roundRect(i * slot + (slot - barWidth) / 2, (height - barHeight) / 2, barWidth, barHeight, barWidth / 2);
        context.fill();
      }
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      theme.removeEventListener("change", forgetColours);
    };
  }, [levelRef]);

  return <canvas ref={canvas} aria-hidden="true" className="block h-12 w-full sm:h-16" />;
}
