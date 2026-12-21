/* Read-only presentation of Runtime evidence. No inferred completion and no model calls. */
export function previewMessages(detail, stale) {
  const messages = [...(detail.messages || [])];
  if (stale || !detail.preview) return messages;
  const preview = detail.preview;
  if (preview.text) messages.push({ info:{ id:'preview',role:'assistant' },parts:[{type:'text',text:preview.text}] });
  const tools = preview.toolDetails || [];
  // Update the matching durable tool in-place in a projected copy, never mutate the snapshot.
  for (const tool of tools) {
    const existing = messages.findIndex(message => message.parts?.some(part => part.type === 'tool' && (part.callID || part.id) === (tool.callID || tool.id)));
    if (existing >= 0) messages[existing] = { ...messages[existing], parts:messages[existing].parts.map(part => part.type === 'tool' && (part.callID || part.id) === (tool.callID || tool.id) ? tool : part) };
    else messages.push({info:{id:'remote-tool-' + (tool.callID || tool.id),role:'assistant'},parts:[tool]});
  }
  return messages;
}
export function activityPresentation({ status, preview, active, attention, stale }) {
  if (!active || attention) return { title:'', detail:'' };
  if (stale) return { title:'Состояние не подтверждено',detail:'Нет свежего снимка компьютера' };
  const tools = (preview?.toolDetails || []).filter(part => ['running','pending'].includes(part.state?.status));
  const tool = tools.at(-1);
  if (tool) {
    const input = tool.state?.input;
    const description = typeof input === 'object' ? input?.description || input?.command || input?.path : input;
    const lastOutput = tool.state?.time?.output || tool.state?.time?.start;
    const silence = lastOutput ? Math.max(0, Math.floor((Date.now() - lastOutput) / 1000)) : 0;
    return { title:tool.tool === 'bash' ? 'Команда в терминале' : 'Выполняется ' + (tool.tool || 'инструмент'),
      detail:String(description || tool.state?.title || '').slice(0, 240) + (silence >= 30 ? ` · без нового вывода ${silence} с` : ''), time:tool.state?.time };
  }
  if (preview?.tools?.length) return { title:'В работе: ' + preview.tools.join(' · '),detail:'Подробности появятся после обновления Enki на компьютере' };
  if (status?.inference?.task === 'compaction') return { title:'Сжимает историю',detail:'' };
  if (status?.type === 'retry') return { title:'Повтор подключения к модели',detail:status.message || '' };
  if (preview?.phase === 'thinking') return { title:'Модель обдумывает ответ',detail:'' };
  if (preview?.phase === 'answering' || preview?.text) return { title:'Модель формирует ответ',detail:'' };
  return { title:status?.message || 'Ожидаю ответ модели',detail:'' };
}
