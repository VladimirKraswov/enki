export const inputKey='enki.voice.input.v1';
export function selectedInput() {
  try { return localStorage.getItem(inputKey) || ''; } catch { return ''; }
}
export function microphoneConstraints():MediaStreamConstraints {
  const deviceId=selectedInput();
  // Request unprocessed speech: echo/noise gates can suppress the onset.
  return {audio:{channelCount:{ideal:1},echoCancellation:{ideal:false},
    noiseSuppression:{ideal:false},autoGainControl:{ideal:false},
    ...(deviceId?{deviceId:{exact:deviceId}}:{})},video:false};
}
