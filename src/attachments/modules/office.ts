import type {FileModule} from './types';
export const office:FileModule = {
  title:'Документы Office',option:'Извлекать текст DOCX, PPTX и XLSX',
  description:'Локально, без запуска макросов. Если отключить, документ нельзя отправить напрямую.',
  async prepare({file,signal},enabled) {
    if (!enabled) throw Error('Извлечение текста Office отключено в настройках «Файлы и медиа».');
    return (await import('../containers')).officeText(file.blob,file.name,signal);
  },
};
