import {pdf} from './pdf';
import {video} from './video';
import {audio} from './audio';
import {archive} from './archive';
import {office} from './office';

// Built-ins only: persisted preferences select behavior, never executable code.
export const fileModules = {pdf,video,audio,archive,office};
export type ModuleId = keyof typeof fileModules;
export type FileOptions = Partial<Record<ModuleId,boolean>>;
export const moduleIds = Object.keys(fileModules) as ModuleId[];
export function enabled(options:FileOptions | undefined, id:ModuleId) {
  return options?.[id] === undefined || options[id] === true;
}
