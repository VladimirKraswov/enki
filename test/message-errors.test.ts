import { expect, it } from "vitest";
import type { AssistantMessage, UserMessage } from "../src/api/types";
import { describeMessageError, isModelConnectionError, sessionBannerError } from "../src/chat/errors";

const raw = "Cannot connect to API: Unable to connect. Is the computer able to access the url?";
const error = { name: "APIError", data: { message: raw, isRetryable: true,
  metadata: { url: "http://user:secret@127.0.0.1:18021/v1/chat/completions?key=private" } } };
const failed: AssistantMessage = { id: "a", sessionID: "s", role: "assistant", time: { created: 1 }, error };
const user: UserMessage = { id: "u", sessionID: "s", role: "user", time: { created: 2 } };

it('explains a busy credential store without blaming permissions or leaking the underlying detail',()=>{
  const text=describeMessageError({data:{message:'Credential store read failed for kz-codex: CONFIG_AUTHORITY_BUSY: private detail'}});
  expect(text).toContain('kz-codex');expect(text).toContain('занято');expect(text).toContain('повторите запрос');
  expect(text).not.toMatch(/private detail|CONFIG_AUTHORITY|Credential store/);
  expect(describeMessageError('Credential store read failed for kz-codex: CONFIG_VAULT_READ')).toContain('системному хранилищу');
  expect(describeMessageError('CONFIG_AUTHORITY_BUSY: write')).toBe('CONFIG_AUTHORITY_BUSY: write');
});

it("explains a loopback model transport failure without exposing private URL data", () => {
  expect(isModelConnectionError(error)).toBe(true);
  const text = describeMessageError(error);
  expect(text).toContain("API модели"); expect(text).toContain("SSH-туннель");
  expect(text).not.toMatch(/secret|private|user|18021|OpenCode/);
  expect(describeMessageError({ ...error, data: { message: raw } })).toContain("подключение к сервису");
});
it("does not relabel HTTP refusal, engine disconnect, balance or tool errors as model transport", () => {
  for (const value of [
    { ...error, data: { ...error.data, statusCode: 403 } },
    { name: "APIError", data: { message: "Insufficient Balance", isRetryable: true } },
    { name: "ConnectionError", message: "Cannot reach OpenCode server" },
    { name: "ToolError", data: { message: raw } },
  ]) expect(isModelConnectionError(value)).toBe(false);
  for (const value of [null, 42, {}, "failure", { data: null }]) expect(() => describeMessageError(value)).not.toThrow();
  expect(describeMessageError({ name: "MessageAbortedError" })).toBe("Ответ остановлен.");
});
it("deduplicates only the last visible assistant error and accepts legacy raw banners", () => {
  expect(sessionBannerError(describeMessageError(error), [failed])).toBeNull();
  expect(sessionBannerError(raw, [failed])).toBeNull();
  expect(sessionBannerError(describeMessageError({ name: "APIError", data: { message: raw } }), [failed])).toBeNull();
  expect(sessionBannerError("Different error", [failed])).toBe("Different error");
  expect(sessionBannerError(raw, [failed, user])).toBe(raw);
  expect(sessionBannerError(raw, [])).toBe(raw);
  expect(sessionBannerError(null, [failed])).toBeNull();
});
it('distinguishes a model timeout, interrupted stream and unrelated HTTP error',()=>{
 const provider=(message:string,statusCode?:number)=>({name:'ProviderError',data:{message,statusCode}});
 expect(describeMessageError(provider('Request timed out.'))).toBe('API модели не ответило вовремя.');
 expect(describeMessageError(provider('terminated'))).toBe('Поток ответа модели оборвался.');
 const socket = 'Connection error.: other side closed (UND_ERR_SOCKET)';
 expect(describeMessageError(provider(socket))).toBe('Поток ответа модели оборвался.');
 expect(isModelConnectionError(provider(socket,403))).toBe(false);
 expect(isModelConnectionError({name:'ToolError',data:{message:socket}})).toBe(false);
 expect(describeMessageError(provider('504 {"error":{"code":"upstream_timeout"}}',504))).toBe('API модели не ответило вовремя.');
 expect(isModelConnectionError(provider('Request timed out.',403))).toBe(false);
 expect(isModelConnectionError(provider('504 Gateway Timeout',504))).toBe(false);
});
it('recognizes the pinned SDK ProviderError connection failure without masking other failures',()=>{
 const error={name:'ProviderError',message:'Connection error.'};
 expect(isModelConnectionError(error)).toBe(true);
 expect(describeMessageError(error)).toContain('Нет соединения с API модели');
 expect(isModelConnectionError({...error,message:'401 Unauthorized'})).toBe(false);
 expect(isModelConnectionError({...error,data:{statusCode:401}})).toBe(false);
});
