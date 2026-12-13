import type { SdkAssistantMessage } from '../sdk/adapter.ts';

// A narrow recovery for an announcement instead of work, not implicit /finish.
const REQUEST = /^(?:пожалуйста[, ]+)?(?:проверь|исправь|почини|сделай|доработай|реализуй|добавь|обнови|продолжи|продолжай|запусти|протестируй|найди|собери)(?:[\s,.!]|$)/iu;
const PROMISE = /^(?:(?:сейчас|теперь|затем|далее|дальше|сначала|следом|после этого)\s+)?(?:я\s+)?(?:проверю|посмотрю|исправлю|продолжу|сделаю|запущу|изучу|сверю|перейду к|приступлю к|разберусь|протестирую|добавлю|соберу)(?:\s|[.!…]|$)/iu;
const BLOCK = /[?`«»]|(?:^|[^а-яё])(?:стоп|остановись|остановлюсь|жду|дождусь|нужно|нужен|нужна|нужны|если|после|когда|подтверждение|разрешения|разрешите|согласия|одобрения|согласования|пауза|отмена|по запросу|не могу|не удалось|ожидаю|требуется|позже|завтра|через \d|блокер|без доступа)(?![а-яё])/iu;

export class WorkProgress {
  private readonly seen = new Set<string>();
  error?: string;
  static forRequest(text: string, state?:{restored:boolean;pending:number;readOnly:boolean;changed:boolean}) {
    if(state?.pending||state?.readOnly)return;
    const normalized=text.trim().replace(/^(?:(?:ну|да|давай|так|теперь|пожалуйста|тогда|хорошо|окей)[,!.\s]+)+/iu,'');
    const assignment=REQUEST.test(normalized)||/^(?:выпусти|переходим к реализации|(?:я )?хотел(?:а)? бы,? чтобы ты (?:исправил|сделал|проверил|добавил)|прошу (?:проверить|исправить|сделать|реализовать))(?:[\s,.!]|$)/iu.test(normalized);
    const ongoing=state?.restored||state?.changed;
    return (assignment||ongoing) && !/(?:^|\s)(?:стоп|отмена|не надо|позже|завтра|если|пока не|не сейчас)(?:[\s,.!]|$)/iu.test(text) && !/[?]|(?:только (?:ответ|анализ|план|ревью|расскажи)|без (?:действий|изменений|правок)|после (?:согласования|подтверждения)|не продолжай|не выполняй|не запускай|не делай|остановись|сначала спроси|без продолжения)/iu.test(text)
      ? new WorkProgress() : undefined;
  }
  next(message: SdkAssistantMessage, version=0) {
    if (message.stopReason !== 'stop' || message.content.some(c => c.type === 'toolCall')) return false;
    const text = message.content.filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
    if (text.length > 600 || BLOCK.test(text)) return false;
    const last = text.split(/\n|[.!]\s+/).at(-1)?.trim() ?? '';
    if (!PROMISE.test(last)) return false;
    const key = version+':'+last.toLowerCase().replace(/[.!…\s]+$/u, '');
    if (this.seen.size >= 3 || this.seen.has(key)) {
      this.error = 'Агент остановился на обещании следующего шага без итога. Дальнейшие автопродолжения ограничены.';
      return false;
    }
    this.seen.add(key);
    return true;
  }
}

export const WORK_REMINDER = 'Промежуточное сообщение не завершает поручение. Сверь последнюю просьбу и ограничения. Выполни оставшуюся разрешённую работу сейчас и проверь результат, не повторяя уже сделанного. При неизвестном исходе проверь состояние без повторного запуска. Если нужен человек, задай конкретный вопрос и остановись. Не расширяй задачу.';
