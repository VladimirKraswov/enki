import type { TypingPrefs } from "../state/prefs";

/** Attributes that tell the WebView what it may do while the owner types.
 *
 * The system offers inline corrections for words it thinks are misspelled ("root" →
 * "Root"). A code workspace must not do that: a command, a path or an identifier
 * has to stay exactly as typed unless the owner asks otherwise. Everything is off
 * by default and each part can be enabled in Settings → «Ввод текста». */
export interface TypingAttributes {
  autoCorrect: "on" | "off";
  autoCapitalize: "off" | "sentences";
  spellCheck: boolean;
}

export function typingAttributes(typing: TypingPrefs | undefined): TypingAttributes {
  return {
    autoCorrect: typing?.autocorrect === true ? "on" : "off",
    autoCapitalize: typing?.autocapitalize === true ? "sentences" : "off",
    spellCheck: typing?.spellcheck === true,
  };
}
