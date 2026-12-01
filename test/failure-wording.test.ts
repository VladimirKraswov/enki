import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  asrRetryFailure,
  failureText,
  imageDownloadFailure,
  imagePollFailure,
  interpretImageFailure,
} from "../src/ui/failure";

// Владелец читает «что-то не удалось» как поломку приложения. Поэтому каждая
// отказная надпись обязана называть причину, говорить, что не потеряно, честно
// описывать, повторит ли приложение само, и оставить действие для человека.

it("нехватка памяти: причина, уже сделанная попытка и действие", () => {
  const failure = interpretImageFailure("generation_failed", "CUDA out of memory. Tried to allocate 2.00 GiB");
  expect(failure.cause).toContain("памяти видеокарты");
  expect(failure.retry).toContain("повторил");
  expect(failure.action).toContain("меньшим размером");
  // Сырой текст движка не выбрасывается — он идёт рядом с человеческой фразой.
  expect(failureText(failure)).toContain("CUDA out of memory");
});

it("генератор на V100 не отвечает: назван конкретный узел", () => {
  const failure = interpretImageFailure("engine_unavailable");
  expect(failure.cause).toContain("V100");
  expect(failure.action).toContain("ComfyUI");
  expect(failureText(failure)).not.toMatch(/неизвестн|что-то пошло не так/i);
});

it("перезапуск Hub не притворяется отменой и обещает явный повтор", () => {
  const failure = interpretImageFailure("interrupted", "Hub перезапущен во время генерации");
  expect(failure.cause).toContain("перезапустился");
  expect(failure.action).toContain("Повтори");
});

it("таймаут говорит, что очередь свободна", () => {
  const failure = interpretImageFailure("generation_failed", "engine timed out");
  expect(failure.cause).toContain("не успела");
  expect(failure.kept).toMatch(/[Оо]чередь/);
});

it("неизвестный отказ сохраняет текст сервиса и всё равно даёт действие", () => {
  const failure = interpretImageFailure("generation_failed", "RuntimeError: shape mismatch");
  expect(failureText(failure)).toContain("RuntimeError: shape mismatch");
  expect(failure.action).toContain("Повтори");
  const empty = interpretImageFailure(undefined, "");
  expect(empty.cause.length).toBeGreaterThan(0);
  expect(empty.action.length).toBeGreaterThan(0);
});

it("опрос и загрузка не обещают автоматического повтора, которого нет", () => {
  const poll = failureText(imagePollFailure("Load failed"));
  expect(poll).toContain("не потерялось");
  expect(poll).toContain("не повторяю");
  expect(poll).toContain("Проверить снова");
  expect(poll).not.toContain("Load failed"); // сырая фраза WebKit ничего не объясняет
  const download = failureText(imageDownloadFailure("HTTP 502"));
  expect(download).toContain("не нужно");
  expect(download).toContain("Повторить загрузку");
  expect(download).toContain("HTTP 502");
});

it("диктовка: звук сохранён, разбор будет сам", () => {
  const kept = failureText(asrRetryFailure(2));
  expect(kept).toContain("Звук сохранён");
  expect(kept).toContain("вернёшься");
  expect(kept).toContain("Восстановить диктовку");
  const nothing = failureText(asrRetryFailure(0));
  expect(nothing).toContain("Надиктуй заново");
  expect(nothing).not.toContain("Звук сохранён");
});

it("пустые части не оставляют лишних пробелов", () => {
  expect(failureText({ cause: "Причина.", action: "Действие." })).toBe("Причина. Действие.");
});

// Общий формат обязан остаться общим: если экран снова начнёт печатать сырое
// сообщение вместо человеческой фразы, падает последняя проверка.
it("отказные экраны собирают текст общим форматом", () => {
  for (const file of [
    "src/components/ImageJobProgress.tsx",
    "src/components/VoiceInput.tsx",
    "src/attachments/helper.ts",
  ]) {
    expect(readFileSync(file, "utf8"), file).toMatch(/failureText\(/);
  }
});
