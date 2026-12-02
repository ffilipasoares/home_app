import { useSyncExternalStore } from "react";

/**
 * "Hide amounts": every amount shows as €••• (lib/format.ts), share
 * quantities as •••, and amount boxes as dots, for showing the app to
 * someone. Remembered on this device only (localStorage), until turned off.
 */
const KEY = "hideAmounts";
const listeners = new Set<() => void>();

function readStored(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false;
  }
}

let hidden = readStored();
applyClass();

function applyClass() {
  // styles.css masks what's typed in amount boxes while this class is on.
  if (typeof document !== "undefined") document.documentElement.classList.toggle("hide-amounts", hidden);
}

export function amountsHidden(): boolean {
  return hidden;
}

export function setAmountsHidden(value: boolean): void {
  hidden = value;
  try {
    if (value) localStorage.setItem(KEY, "1");
    else localStorage.removeItem(KEY);
  } catch {
    // Private browsing: still works until the app is closed.
  }
  applyClass();
  listeners.forEach((l) => l());
}

export function useAmountsHidden(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    () => hidden,
  );
}
