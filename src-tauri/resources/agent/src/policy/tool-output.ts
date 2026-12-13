// Tool output discipline for small local models. The SDK already truncates bash
// output to its tail; a tail-only cut loses early compiler/test errors and can
// still send ~50KB per call. Keep the beginning, tail and distinct diagnostic
// lines from the middle. Reuse the SDK's log pointer; never read it implicitly.

export const LOCAL_TOOL_TEXT_LIMIT = 12_000;
const HEAD_CHARS = 4_000;
const TAIL_CHARS = 6_000;
const DIAGNOSTIC_CHARS = 1600;
// Common test/compiler formats, including Node, pytest, Rust and TypeScript.
// Preserve each line verbatim (paths, test names and symbols are evidence).
const DIAGNOSTIC = /(?:^\s*(?:FAIL(?:ED|URES?)?\b|[×✗✖]\s|(?:error|fatal)(?:\[[\w-]+\])?\s*:|(?:E\s+)?\w*AssertionError\b|Command exited with code\b|exit(?: code)?\s*[=:]\s*\d|test result:|Tests?\s+\d+\s+failed)|\s(?:error TS\d+|FAILED\b|panicked at\b)|::[^\s]+\s+FAILED\b)/i;
const ANSI_SGR = /\x1b\[[0-9;]*m/g;

// The built-in SDK exposes up to 1 MiB in structuredContent even when the
// visible text is tail-only. Never dereference a tool-supplied filename.
export function checkOutput(command:unknown, raw:unknown, log?:string):string|undefined {
  if(typeof command!=='string'||!raw||typeof raw!=='object'||Array.isArray(raw))return;
  const match=/^(?:(?:npm (?:run )?|pnpm (?:run )?|yarn |cargo |go |node --)(test|build|check)(?=[:\s]|$)|(?:npx |node_modules\/\.bin\/|python3? -m )?(vitest|pytest|tsc|unittest)(?=\s|$))/.exec(command.trim());
  if(!match||/[;&|`$<>\n]/.test(command))return;
  const {output,exit_code,truncated,wall_time_seconds}=raw as Record<string,unknown>;
  if(typeof output!=='string'||!Number.isSafeInteger(exit_code)||typeof truncated!=='boolean')return;
  const issues=new Set<string>();let total=0;
  for(const line of output.slice(0,1048576).split('\n')){
    const plain=line.replace(ANSI_SGR,'').trim();
    if(!DIAGNOSTIC.test(plain))continue;
    total++;if(issues.size<6)issues.add(plain.slice(0,300));
  }
  const header=JSON.stringify({check:match[1]??match[2],exit:exit_code,seconds:wall_time_seconds,log:log??null,partial:truncated,diagnosticLines:total,first:[...issues]});
  const compact=compactToolText(output,log);
  const body=compact.length<=9000?compact:compact.slice(0,1500)+'\n…[сокращено; см. диагностику выше]…\n'+compact.slice(-7400);
  // The SDK does not persist a full log below its own truncation limit.
  // Do not discard unbacked diagnostics just to meet the display budget.
  const retained=!log&&output.length>9000?output:body;
  return header+'\n'+retained+(exit_code!==0?`\nCommand exited with code ${exit_code}`:'');
}

export function compactToolText(text: string, fullOutputPath?: string): string {
  if (text.length <= LOCAL_TOOL_TEXT_LIMIT) return text;
  const hasDiagnostic = fullOutputPath && text.split("\n").some(line => DIAGNOSTIC.test(line.replace(ANSI_SGR, "")));
  // With recoverable output and a recognizable failure, prioritize evidence
  // over progress noise. Without a log keep the existing larger windows.
  const headLimit = hasDiagnostic ? 1400 : HEAD_CHARS;
  const tailLimit = hasDiagnostic ? 2400 : TAIL_CHARS;
  let head = text.slice(0, headLimit);
  let tail = text.slice(-tailLimit);
  // Cut on line boundaries: half a line reads as corrupted output.
  const headBreak = head.lastIndexOf("\n");
  if (headBreak >= headLimit / 2) head = head.slice(0, headBreak);
  const tailBreak = tail.indexOf("\n");
  if (tailBreak >= 0 && tailBreak <= tailLimit / 2) tail = tail.slice(tailBreak + 1);
  // The end slices may cut a huge line; scan whole original lines touching the
  // gap so an error straddling either boundary still survives intact.
  const start = text.lastIndexOf("\n", head.length - 1) + 1;
  const end = text.indexOf("\n", text.length - tail.length);
  const seen = new Set<string>();
  const diagnostics: string[] = [];
  let retained = 0, overflow = false;
  for (const line of text.slice(start, end < 0 ? undefined : end).split("\n")) {
    const plain = line.replace(ANSI_SGR, "");
    if (!DIAGNOSTIC.test(plain) || seen.has(plain) || head.includes(line) || tail.includes(line)) continue;
    seen.add(plain);
    if (retained + line.length + 1 > DIAGNOSTIC_CHARS) { overflow = true; continue; }
    diagnostics.push(line);
    retained += line.length + 1;
  }
  // Prefer the original to a tidy but incomplete recognized failure report.
  // SDK-level truncation is outside this function.
  if (overflow) return text;
  const omitted = Math.max(0, text.length - head.length - tail.length - retained);
  const note = `\n…[пропущено ${omitted} символов из середины${fullOutputPath ? `; полный вывод: ${fullOutputPath}` : ""}]…\n`;
  const evidence = diagnostics.length ? `Ключевые строки из середины:\n${diagnostics.join("\n")}\n` : "";
  return head + note + evidence + tail;
}
