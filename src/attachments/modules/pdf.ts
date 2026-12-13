import {convertFile} from '../helper';
import {convertPdfLocally} from '../pdfLocal';
import type {FileModule} from './types';

export const pdf: FileModule = {
  title:'PDF', option:'Прикладывать изображения страниц',
  description:'До 12 страниц для визуальной модели. Без изображений нужен текстовый слой.',
  async prepare({file,endpoint,signal,progress,vision}, enabled) {
    const helper = await convertFile(endpoint,'pdf',file.blob,signal).catch(()=>undefined);
    signal.throwIfAborted();
    const images = enabled && vision;
    let result;
    if (helper?.images.length && images) result = helper;
    else if (helper?.images.length && helper.text.trim()) result = helper;
    else if (helper?.images.length && !vision) throw Error(`В «${file.name}» нет доступного текста, а модель не принимает изображения.`);
    else {
      try { result = await convertPdfLocally(file.blob,{signal,images,progress}); }
      catch (error) {
        signal.throwIfAborted();
        if (!helper?.text.trim() || helper.text.length>=400_000) throw error;
        result = {...helper,notes:[...helper.notes,'Доступен только текст локального помощника. Изображения не разобраны.']};
      }
    }
    if (!images && !result.text.trim()) throw Error(!enabled ? 'В PDF нет текста. Включите изображения страниц или выполните OCR.' : `В «${file.name}» нет доступного текста, а модель не принимает изображения. Для скана нужна модель с поддержкой изображений или OCR.`);
    return !images && result.images.length ? {...result,images:[],notes:[...result.notes,'Передан только текст PDF, без иллюстраций.']} : result;
  },
};
