/**
 * Один формат отказа для всего интерфейса.
 *
 * «Что-то не удалось» владелец читает как поломку приложения, поэтому каждая
 * отказная надпись обязана называть: кто виноват (`cause`), что не потеряно
 * (`kept`), что приложение сделает само (`retry` — или честное «не делаю») и что
 * может сделать владелец (`action`). Технический текст сервиса остаётся рядом в
 * `detail`, но не вместо человеческой фразы.
 */
export type Failure = {
  cause: string;
  kept?: string;
  retry?: string;
  action: string;
  detail?: string;
};

export function failureText(failure: Failure): string {
  return [failure.cause, failure.kept, failure.retry, failure.action, failure.detail]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join(" ");
}

/** Ошибка генерации изображения: код ставит Hub, сообщение приходит от ComfyUI. */
export function interpretImageFailure(code?: string, message?: string): Failure {
  const detail = (message ?? "").trim();
  const raw = detail.toLowerCase();
  if (code === "interrupted") {
    return {
      cause: "Hub перезапустился, пока шла генерация.",
      kept: "Рисунка ещё нет, черновик запроса сохранён.",
      retry: "Само задание не продолжится.",
      action: "Повтори генерацию.",
    };
  }
  if (code === "engine_unavailable") {
    return {
      cause: "Генератор на V100 не отвечает.",
      retry: "Hub не отдавал кадр и снял задание.",
      action: "Проверьте ComfyUI на V100 в настройках генерации, потом повтори.",
      detail: detail || undefined,
    };
  }
  if (/out of memory|cuda error|allocation on device/.test(raw)) {
    return {
      cause: "Не хватило памяти видеокарты.",
      retry: "Hub уже повторил тот же запрос один раз.",
      action: "Повтори с меньшим размером кадра.",
      detail: detail,
    };
  }
  if (/timed out|timeout|истекло/.test(raw)) {
    return {
      cause: "Генерация не успела завершиться за отведённое время.",
      kept: "Очередь Hub свободна.",
      action: "Повтори — в этот раз кадра в очереди нет.",
      detail: detail,
    };
  }
  return {
    cause: "Сервис генерации отказался рисовать.",
    action: "Повтори; если отказ повторится с этим же запросом — измени формулировку или проверьте ComfyUI на V100.",
    detail: detail || undefined,
  };
}

/** Карточка задания не смогла узнать состояние: само задание на Hub живёт дальше. */
/** Транспортный шум («Load failed», «fetch failed», обрыв) ничего не объясняет:
 * человеческая причина уже названа выше, поэтому деталь не показываем. */
function meaningfulDetail(detail?: string): string | undefined {
  const text = (detail ?? "").trim();
  if (!text || /load failed|failed to fetch|networkerror|timed out|aborterror|abort/i.test(text)) return undefined;
  return text;
}

export function imagePollFailure(detail?: string): Failure {
  return {
    cause: "Hub не ответил на вопрос о состоянии задания.",
    kept: "Задание на Hub не потерялось — оно может быть уже готово.",
    retry: "Сам я опрос больше не повторяю.",
    action: "Нажми «Проверить снова».",
    detail: detail && detail !== "Load failed" ? detail : undefined,
  };
}

/** Загрузка готового PNG (или PDF/архива) не прошла. */
export function imageDownloadFailure(detail?: string): Failure {
  return {
    cause: "Рисунок готов на Hub, но скачать его не удалось.",
    kept: "Рисунок остаётся на Hub, генерировать заново не нужно.",
    retry: "Сам я загрузку больше не повторяю.",
    action: "Нажми «Повторить загрузку».",
    detail: detail || undefined,
  };
}

/** Распознавание диктовки: звук всегда остаётся в журнале. */
export function generatorUnreachable(endpoint: string, detail?: string): Failure {
  return {
    cause: `Сервис генерации не отвечает по адресу ${endpoint}.`,
    kept: "Настройки и ключ сохранены, рисование не запускалось.",
    retry: "Проверяю автоматически, когда открываешь эти настройки.",
    action: "Проверьте Enki Hub (CT206) и сеть до него, затем «Проверить соединение».",
    detail: meaningfulDetail(detail),
  };
}

export function generatorDegraded(queue = 0): Failure {
  return {
    cause: "Hub отвечает, но генератор на V100 (ComfyUI) не отвечает.",
    kept: queue ? `Задания не потеряны: в очереди ${queue}.` : "Ранее нарисованное не потеряно.",
    retry: "Проверяю автоматически, когда открываешь эти настройки.",
    action: "До подъёма ComfyUI на V100 (VM 5400) генерация на паузе: новые задания просто встанут в очередь. Подними его и нажми «Проверить соединение».",
  };
}

/** Распознавание диктовки: звук всегда остаётся в журнале. */
export function asrRetryFailure(pendingSegments: number): Failure {
  return pendingSegments > 0
    ? {
        cause: "Распознавание не приняло этот кусок звука.",
        kept: `Звук сохранён (кусков: ${pendingSegments}).`,
        retry: "Разберу его сам, когда ты вернёшься в эту сессию.",
        action: "Можно не пересказывать; кнопка «Восстановить диктовку» — запасной путь.",
      }
    : {
        cause: "Распознавание не приняло этот кусок звука.",
        kept: "Сохранённого звука не осталось.",
        action: "Надиктуй заново или проверьте сервис распознавания в настройках.",
      };
}
