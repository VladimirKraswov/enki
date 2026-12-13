import {archivePart} from '../archive';
import type {FileModule} from './types';

export const archive:FileModule = {
  title:'Архивы ZIP',option:'Добавлять оглавление ZIP',
  description:'До 40 имён в запросе. Оригинал сохраняется на компьютере агента. Упаковать или распаковать файлы можно в черновике.',
  async prepare({file,signal,stage,progress},enabled) {
    if (!stage) throw Error('Для передачи ZIP откройте установленное приложение.');
    const listing = enabled ? await (await import('../containers')).inventory(file.blob,signal) : undefined;
    signal.throwIfAborted();
    progress(`Сохранение ZIP: ${file.name}`);
    return archivePart(await stage(file,signal),listing);
  },
};
