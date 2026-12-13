import {transcribeAudio} from '../../voice/asr';
import {convertFile, type Conversion} from '../helper';
import type {FileContext,FileModule} from './types';

export async function withSpeech({asr,signal,progress,file}:FileContext, converted:Conversion) {
  const lines:string[] = [];
  for (const chunk of converted.audio) {
    signal.throwIfAborted();
    progress(`Распознавание речи · ${lines.length+1} из ${converted.audio.length} · ${chunk.label}`);
    const bytes = Uint8Array.from(atob(chunk.data), character => character.charCodeAt(0));
    const spoken = await transcribeAudio(new Blob([bytes], {type:chunk.mime}),asr,signal).catch(error=>{
      signal.throwIfAborted();
      throw Error(`Не удалось распознать фрагмент ${chunk.label}. ${error instanceof Error ? error.message : String(error)}`);
    });
    if (spoken.trim()) lines.push(`[${chunk.label}] ${spoken}`);
  }
  const text = [converted.text,lines.join('\n')].filter(Boolean).join('\n\n');
  if (!text.trim() && !converted.images.length) throw Error(`В «${file.name}» не обнаружено речи или доступных кадров.`);
  return {...converted,text};
}
export const audio:FileModule = {
  title:'Аудио',option:'Распознавать аудиовложения',
  description:'Звук передаётся настроенному ASR. Если отключить, для аудиофайлов останется отдельный локальный разбор. Диктовка не меняется.',
  async prepare(context,enabled) {
    if (!enabled) throw Error('Распознавание аудиовложений отключено. Используйте локальный разбор аудио и видео.');
    const {endpoint,file,signal} = context;
    return withSpeech(context,await convertFile(endpoint,'audio',file.blob,signal));
  },
};
