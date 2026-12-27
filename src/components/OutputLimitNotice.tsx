import { useState } from 'react';
import type { AssistantMessage, MessagePart } from '../api/types';
import { repetitiveOutput } from '../chat/outputLimit';
import { store, useAppState } from '../state/store';
export default function OutputLimitNotice({sessionId, message, parts}: {sessionId: string; message: AssistantMessage; parts: MessagePart[]}) {
  const s = useAppState(), [busy, setBusy] = useState(false);
  const slot = s.chat.sessions[sessionId];
  const latest = slot?.messageOrder[slot.messageOrder.length - 1] === message.id;
  const current = latest && message.sessionID === sessionId && s.activeSessionId === sessionId
    && !store.isRunning(sessionId) && !s.ui.sending;
  const repeated = repetitiveOutput(message, parts);
  const canCompact = current && repeated && store.conversation().capabilities.compaction;
  const canDraft = current && !repeated && !store.getQueueEdit() && !store.getDraft();
  return <div className="msg-meta finish-note" role="status">
    <span>{repeated
      ? 'Похоже, модель зациклилась на повторении и исчерпала лимит ответа. Сжатие может убрать повтор из истории.'
      : 'Достигнут лимит одного ответа. Работа остановлена. Сжатие истории не увеличит этот лимит. Продолжайте небольшими шагами.'}</span>
    {canDraft && <button className="btn small" onClick={() => {
      const now = store.getSnapshot();
      const order = now.chat.sessions[sessionId]?.messageOrder;
      if (now.activeSessionId === sessionId && order && order[order.length - 1] === message.id
          && !now.ui.sending && !store.getDraft() && !store.getQueueEdit() && !store.isRunning(sessionId))
        store.setDraft('Продолжи с места обрыва, не повторяй уже выданный текст и выполненные действия. Сначала проверь результат последней операции. Если оборвался вызов, не дописывай обрезанный JSON: заново сформируй только невыполненную часть с полными аргументами. Большие файлы меняй небольшими проверяемыми фрагментами.');
    }}>Подготовить продолжение</button>}
    {canCompact && <button className="btn small" disabled={busy} onClick={async () => {
      setBusy(true);
      try { await store.compactSession(sessionId); } finally { setBusy(false); }
    }}>{busy ? 'Сжимаю контекст…' : 'Сжать контекст'}</button>}
  </div>;
}
