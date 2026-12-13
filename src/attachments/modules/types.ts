import type { AsrSettings } from '../../voice/asr';
import type { DraftAttachment } from '../drafts';
import type { ArchiveStager } from '../archive';
import type { Conversion } from '../helper';
import type { TextPartInput } from '../../api/types';

export interface FileContext {
  file: DraftAttachment;
  signal: AbortSignal;
  progress: (label:string)=>void;
  endpoint: string;
  asr: AsrSettings;
  vision: boolean;
  stage?: ArchiveStager;
}
export interface FileModule {
  title: string;
  option: string;
  description: string;
  prepare: (context:FileContext, enabled:boolean)=>Promise<Conversion | string | TextPartInput>;
}
