// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Orvelia

import type { Config } from "tailwindcss";

/**
 * Orlina Studio — Warm Architectural Paper + Executive Ink Design System.
 *
 * Zurückhaltend warme Papier-Neutrals (nur ein Hauch Beige), tiefes Orlina-Executive-Navy als
 * Navigationsanker, leuchtendes Royal Cobalt als Aktionsfarbe und harmonisierte
 * redaktionelle Semantiktöne (Waldgrün, Ocker, Terrakotta-Karmin).
 *
 * Übergangs-Aliase (slate/green/emerald/amber/red/blue) bilden bestehenden Code
 * direkt auf das neue System ab.
 */
const neutral = {
  0: "#ffffff",
  25: "#fcfcfb",
  50: "#f6f6f3",
  100: "#eeede9",
  150: "#e6e4df",
  200: "#dbd8d2",
  300: "#c6c2bb",
  400: "#999590",
  500: "#64615b",
  600: "#4a4742",
  700: "#35332f",
  800: "#23211e",
  900: "#171614",
  950: "#0d0c0b",
};

const brand = {
  50: "#eef4ff",
  100: "#dbe8fe",
  200: "#bbd3fd",
  300: "#8bb4fa",
  400: "#568bf5",
  500: "#336ae6",
  600: "#204ec4",
  700: "#193da0",
  800: "#162f7a",
  900: "#112257",
  950: "#0a1636",
};

const success = {
  50: "#edf8f3",
  100: "#d4f0e3",
  200: "#a8e0c7",
  300: "#6fc9a4",
  400: "#36ad80",
  500: "#179266",
  600: "#0e7c56",
  700: "#0b6345",
  800: "#0b4f38",
  900: "#09412f",
  950: "#04241a",
};

const warning = {
  50: "#fef9ec",
  100: "#fdefcd",
  200: "#fadc95",
  300: "#f5c259",
  400: "#efa62c",
  500: "#df8a12",
  600: "#c26f0a",
  700: "#9b540a",
  800: "#7e430f",
  900: "#683710",
  950: "#3b1b05",
};

const danger = {
  50: "#fef3f2",
  100: "#fde3e1",
  200: "#fccac7",
  300: "#f8a49f",
  400: "#f07069",
  500: "#e04840",
  600: "#c8322b",
  700: "#a4231d",
  800: "#87201b",
  900: "#701f1b",
  950: "#3d0d0b",
};

// Dauerhaft gesperrt bleibt in Waldgrün (bestätigt, eingefroren) mit Schloss-Icon.
const locked = success;

/**
 * Farbe aus einer CSS-Variablen, auf die Tailwind eine Deckkraft anwenden kann.
 * Als reiner `var(--x)`-Text erzeugten Klassen wie `bg-sunken/50` gar kein CSS.
 */
const token = (name: string) =>
  (({ opacityValue }: { opacityValue?: string } = {}) =>
    opacityValue === undefined || opacityValue === "1" || opacityValue.startsWith("var(")
      ? `var(${name})`
      : `color-mix(in srgb, var(${name}) calc(${opacityValue} * 100%), transparent)`) as unknown as string;

// Tiefes Executive Navy für Navigationsleiste, Login-Fassade und dunkle Akzente.
const chrome = {
  bg: token("--chrome-bg"),
  deep: token("--chrome-bg-deep"),
  elevated: token("--chrome-bg-elevated"),
  hover: token("--chrome-hover"),
  active: token("--chrome-active"),
  border: token("--chrome-border"),
  text: token("--chrome-text"),
  muted: token("--chrome-text-muted"),
  accent: token("--chrome-accent"),
};

const config: Config = {
  content: [
    "./app/**/*.{js,ts,jsx,tsx,mdx}",
    "./components/**/*.{js,ts,jsx,tsx,mdx}",
    "./lib/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      colors: {
        neutral,
        brand,
        success,
        warning,
        danger,
        locked,
        chrome,
        // Übergangs-Aliase für Bestandscode.
        slate: neutral,
        green: success,
        emerald: success,
        amber: warning,
        red: danger,
        blue: brand,
        // Semantische Flächen
        app: token("--bg-app"),
        surface: {
          DEFAULT: token("--bg-surface"),
          hover: token("--bg-surface-hover"),
        },
        sunken: token("--bg-sunken"),
        sidebar: token("--bg-sidebar"),
        selected: token("--bg-selected"),
        overlay: token("--bg-overlay"),
      },
      textColor: {
        primary: token("--text-primary"),
        secondary: token("--text-secondary"),
        muted: token("--text-muted"),
        disabled: token("--text-disabled"),
        inverse: token("--text-inverse"),
        link: token("--text-link"),
        "link-hover": token("--text-link-hover"),
      },
      borderColor: {
        subtle: token("--border-subtle"),
        DEFAULT: token("--border-default"),
        strong: token("--border-strong"),
        focus: token("--border-focus"),
      },
      ringColor: {
        subtle: token("--border-subtle"),
      },
      backgroundColor: {
        subtle: token("--border-subtle"),
      },
      divideColor: {
        subtle: token("--border-subtle"),
        DEFAULT: token("--border-default"),
      },
      fontFamily: {
        sans: ["var(--font-sans)"],
        mono: ["var(--font-mono)"],
      },
      fontSize: {
        "2xs": ["0.6875rem", { lineHeight: "0.9375rem", letterSpacing: "0.02em" }],
        xs: ["0.75rem", { lineHeight: "1.05rem" }],
        small: ["0.8125rem", { lineHeight: "1.1875rem" }],
        sm: ["0.875rem", { lineHeight: "1.4rem" }],
        base: ["1rem", { lineHeight: "1.55rem" }],
        lg: ["1.125rem", { lineHeight: "1.625rem", letterSpacing: "-0.014em" }],
        xl: ["1.25rem", { lineHeight: "1.75rem", letterSpacing: "-0.018em" }],
        "2xl": ["1.625rem", { lineHeight: "2.05rem", letterSpacing: "-0.025em" }],
        "3xl": ["2rem", { lineHeight: "2.35rem", letterSpacing: "-0.03em" }],
      },
      boxShadow: {
        xs: "var(--shadow-xs)",
        sm: "var(--shadow-sm)",
        DEFAULT: "var(--shadow-sm)",
        md: "var(--shadow-md)",
        lg: "var(--shadow-lg)",
        xl: "var(--shadow-xl)",
        focus: "var(--focus-ring)",
        "focus-inset": "var(--focus-ring-inset)",
        "focus-danger": "var(--focus-ring-danger)",
      },
      transitionDuration: {
        fast: "130ms",
        base: "200ms",
        slow: "280ms",
      },
      transitionTimingFunction: {
        out: "cubic-bezier(0.16, 1, 0.3, 1)",
        in: "cubic-bezier(0.4, 0, 1, 1)",
      },
      keyframes: {
        "fade-in": { from: { opacity: "0" }, to: { opacity: "1" } },
        "dialog-in": {
          from: { opacity: "0", transform: "translateY(10px) scale(0.975)" },
          to: { opacity: "1", transform: "translateY(0) scale(1)" },
        },
        "sheet-in": { from: { transform: "translateY(100%)" }, to: { transform: "translateY(0)" } },
        "pop-in": {
          from: { opacity: "0", transform: "translateY(-4px) scale(0.98)" },
          to: { opacity: "1", transform: "translateY(0) scale(1)" },
        },
        "rise-in": { from: { opacity: "0", transform: "translateY(12px)" }, to: { opacity: "1", transform: "translateY(0)" } },
        "skeleton-pulse": { "0%, 100%": { opacity: "1" }, "50%": { opacity: "0.55" } },
        "ring-fade": {
          from: { boxShadow: "0 0 0 3px rgba(86, 139, 245, 0.75)" },
          to: { boxShadow: "0 0 0 3px rgba(86, 139, 245, 0)" },
        },
      },
      animation: {
        "fade-in": "fade-in 180ms cubic-bezier(0.16, 1, 0.3, 1)",
        "dialog-in": "dialog-in 260ms cubic-bezier(0.16, 1, 0.3, 1)",
        "sheet-in": "sheet-in 280ms cubic-bezier(0.16, 1, 0.3, 1)",
        "pop-in": "pop-in 180ms cubic-bezier(0.16, 1, 0.3, 1)",
        "rise-in": "rise-in 260ms cubic-bezier(0.16, 1, 0.3, 1)",
        "skeleton-pulse": "skeleton-pulse 1.4s ease-in-out infinite",
        "ring-fade": "ring-fade 1.2s ease-out forwards",
      },
      maxWidth: {
        form: "40rem",
        public: "46rem",
        settings: "66rem",
        detail: "74rem",
        wide: "92rem",
      },
      zIndex: {
        topbar: "30",
        sidebar: "40",
        popover: "50",
        modal: "60",
        live: "65",
        toast: "70",
      },
    },
  },
  plugins: [],
};

export default config;
