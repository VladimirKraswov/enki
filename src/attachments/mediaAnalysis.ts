export function mediaName(path: string): string { return path.split(/[\\/]/).pop() ?? ""; }
export function supportedMedia(path: string): boolean {
  return /\.(mov|mp4|m4v|webm|mkv|m4a|mp3|wav|ogg|opus|flac|aac|avi)$/i.test(mediaName(path));
}
