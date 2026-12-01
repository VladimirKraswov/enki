import type { ModelInfo, ProviderInfo } from "../api/types";

/**
 * «Модель не принимает изображения» — честный, но бесполезный отказ: владелец
 * не помнит, кто из моделей видит. Список берётся из того же каталога, который
 * показывает выбор модели, поэтому названия в сообщении всегда настоящие.
 */
export function seeingModels(providers: ProviderInfo[]): ModelInfo[] {
  const seeing: ModelInfo[] = [];
  for (const provider of providers ?? []) {
    for (const model of Object.values(provider.models ?? {})) {
      if (model?.capabilities?.input?.image) seeing.push(model);
    }
  }
  // Свои модели дешевле и быстрее, поэтому они первыми; дальше — по названию.
  return seeing.sort((a, b) => {
    const local = (a.access?.kind === "local" ? 0 : 1) - (b.access?.kind === "local" ? 0 : 1);
    return local || (a.name ?? a.id).localeCompare(b.name ?? b.id, "ru");
  });
}

function label(model: ModelInfo): string {
  return model.name ?? model.id;
}

/** Хвост отказа: чем смотреть и что сделать. Пустая строка, если альтернатив нет —
 * тогда текст говорит об этом прямо. */
export function seeingAlternativeNote(providers: ProviderInfo[], limit = 3): string {
  const seeing = seeingModels(providers);
  if (!seeing.length) {
    return "Видящих моделей в списке нет — добавь модель с картинками в настройках моделей.";
  }
  const names = seeing.slice(0, limit).map(label).join(", ");
  const more = seeing.length > limit ? ` и ещё ${seeing.length - limit}` : "";
  return `Видят: ${names}${more}. Переключись на любую из них — или отправь сообщение без кадров.`;
}

export function blindModelMessage(model: ModelInfo, providers: ProviderInfo[]): string {
  return `Модель ${label(model)} не видит изображений. ${seeingAlternativeNote(providers)}`;
}
