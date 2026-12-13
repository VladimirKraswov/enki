export type ReviewMode='standard'|'guided'|'strict';
const books={
  release:['Сверь версию и коммит','Проверь сборку и тесты','Проверь квитанцию и подпись','Отличай публикацию от установки'],
  ui:['Воспроизведи на нужном размере','Проверь состояние и управление','Проверь итог в браузере и переполнение'],
  infra:['Сверь точную цель и доступ','До изменений проверь резервирование и откат','После изменений проверь состояние и доступность'],
  fix:['Воспроизведи ошибку','Внеси минимальную правку','Проверь исправление и соседний сценарий'],
};
export type Playbook=keyof typeof books;
export function selectPlaybook(input:string):Playbook|undefined {
  const text=input.slice(0,3000).replace(/^\/finish\s+/i,'');
  if(/[?]|(?:только (?:анализ|план|ответ|ревью)|не (?:выпускай|трогай|меняй|запускай|делай|исправляй|продолжай)|без (?:изменений|правок|действий)|после подтверждения|остановись|^объясни|^расскажи|(?:^|\s)стоп(?:[\s,.!]|$))/iu.test(text))return;
  if(!/(?:^|\s)(?:исправь|почини|обнови|проверь|измени|переделай|реализуй|настрой|выпусти|опубликуй|собери|устрани|разверни|добавь|сделай|fix|repair|deploy|publish|release|update|redesign)(?:[\s,.!]|$)/iu.test(text))return;
  if(/выпусти|опубликуй|релиз|\brelease\b|\bpublish\b/iu.test(text))return 'release';
  if(/сервер|инфраструктур|маршрутизатор|кластер|прокс[и]|сетев|\b(?:deploy|nginx|docker|systemd|server|router|proxmox)\b/iu.test(text))return 'infra';
  if(/интерфейс|кнопк|вёрстк|верстк|экран|адаптив|\b(?:ui|css|layout|button|viewport)\b/iu.test(text))return 'ui';
  if(/исправь|почини|устрани|регресси|ошибк|\b(?:fix|bug|repair)\b/iu.test(text))return 'fix';
}
export function instructions(book:Playbook){
  return `Сценарий ${book}: ${books[book].join(' → ')}. Только в пределах поручения, без новых разрешений. Не выдавай предположение за проверку.`;
}
export interface ReviewFacts {changed:boolean; tested:boolean; built:boolean; published:boolean; visual:boolean; risk:boolean; pending:boolean; contradiction:boolean}
export function reviewGap(book:Playbook,f:ReviewFacts){
  if(f.pending)return 'Нет подтверждения операции. Не повторяй действие.';
  if(f.contradiction)return 'Проверь противоречие с журналом результатов.';
  if(book==='release'&&f.published&&(!f.tested||!f.built))return 'Не подтверждены тесты или сборка этой версии. Не повторяй публикацию.';
  if(book==='ui'&&f.changed&&!f.visual)return 'Нет снимка интерфейса после изменения. Визуальная проверка не подтверждена.';
  if(book==='infra'&&f.risk)return 'Сверь цель, возможность отката и доступность после изменения.';
  if(book==='fix'&&f.changed&&!f.tested)return 'Нет успешного теста после последней правки.';
}
export function reviewMessage(gap:string){
  return `Контроль результата: ${gap} Один раз перечитай последнее требование и имеющиеся подтверждения. Дай исправленный итог с ограничениями. Никаких инструментов, новых действий или повторной отправки.`;
}
