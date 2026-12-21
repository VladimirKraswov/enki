/* Pure composer action policy. No command is sent from rendering. */
export function composerPresentation({running,hasDraft,online,stale,canQueue,canSteer,blocked,hasModel}) {
  const action=running && !hasDraft ? 'stop' : running ? 'queue' : 'send';
  const label=action==='stop'?'Остановить сессию':action==='queue'?'Добавить в очередь':'Отправить';
  const disabled=!online || blocked || (action!=='stop' && (!hasDraft || !hasModel || stale || (running && !canQueue)));
  return {action,label,icon:action==='stop'?'■':action==='queue'?'+':'↑',disabled,
    correction:running && hasDraft && canSteer,
    correctionDisabled:!online || stale || blocked || !hasModel || !canQueue};
}
export function sameComposerIntent(a,b) {
  return !!a && !!b && a.device===b.device && a.session===b.session && a.action===b.action && a.turn===b.turn;
}
