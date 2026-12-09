// MCP SDK handles notifications in a microtask but handles replies inline.
// With coalesced frames the inline reply would erase the progress handler
// before a preceding notification is delivered. Keep ordered reply delivery.
export function preserveProgressOrder(transport) {
  const start = transport.start.bind(transport);
  transport.start = () => {
    const receive = transport.onmessage;
    const close = transport.onclose;
    let open = true;
    transport.onclose = () => { open = false; close?.(); };
    transport.onmessage = (message, extra) => {
      if ('id' in message && ('result' in message || 'error' in message))
        queueMicrotask(() => { if (open) receive?.(message, extra); });
      else if (open) receive?.(message, extra);
    };
    return start();
  };
  return transport;
}
