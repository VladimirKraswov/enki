import {convertFile} from '../helper';
import {withSpeech} from './audio';
import type {FileModule} from './types';

export const video:FileModule = {
  title:'Видео',option:'Распознавать звуковую дорожку видео',
  description:'Если отключить, ASR не вызывается для видео. Потребуются кадры и визуальная модель.',
  async prepare(context,enabled) {
    const {endpoint,file,signal,vision} = context;
    if (!enabled && !vision) throw Error('Для видео без расшифровки нужна модель с поддержкой изображений.');
    let result = await convertFile(endpoint,'video',file.blob,signal);
    signal.throwIfAborted();
    if (!enabled) {
      if (!result.images.length) throw Error('Нет доступных кадров, а распознавание дорожки видео отключено.');
      return {...result,audio:[],text:'',notes:[...result.notes,'Речь не распознавалась по настройке видео.']};
    }
    if (!vision && result.images.length) {
      if (!result.audio.length && !result.text.trim()) throw Error(`Модель не принимает кадры, а в «${file.name}» нет звука для расшифровки.`);
      result = {...result,images:[],notes:[...result.notes,'Кадры не переданы: модель не принимает изображения. Содержание экрана неизвестно.']};
    }
    return withSpeech(context,result);
  },
};
