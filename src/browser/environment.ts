// @ts-expect-error The same validator ships with the standalone browser service.
import { normalizeEnvironment as normalizeBrowserPreferences } from "../../src-tauri/resources/browser/preferences.mjs";

export interface BrowserEnvironment {
  engine: "chromium" | "chrome";
  display: "embedded" | "window";
  storage: "persistent" | "temporary";
  locale: string;
  timezone: string;
  colorScheme: "system" | "light" | "dark";
  reducedMotion: "no-preference" | "reduce";
  serviceWorkers: "allow" | "block";
  doNotTrack: boolean;
  protectWebRTC: boolean;
  reduceAutomationSignals: boolean;
  actionDelayMs: number;
  rememberMicrophone: boolean;
  microphoneSites: string;
}
export const browserEnvironmentDefaults: BrowserEnvironment = {
  engine: "chromium", display: "embedded", storage: "persistent", locale: "", timezone: "",
  colorScheme: "system", reducedMotion: "no-preference", serviceWorkers: "allow",
  doNotTrack: false, protectWebRTC: false, reduceAutomationSignals: true, actionDelayMs: 0,
  rememberMicrophone: true, microphoneSites: "",
};
export function browserEnvironment(value?: Partial<BrowserEnvironment>): BrowserEnvironment {
  return { ...browserEnvironmentDefaults, ...value };
}
export function validateBrowserEnvironment(value: BrowserEnvironment): BrowserEnvironment {
  return normalizeBrowserPreferences(value);
}
