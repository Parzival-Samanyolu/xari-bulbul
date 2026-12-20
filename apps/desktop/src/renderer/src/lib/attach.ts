// Files other screens hand to the composer ("Use in chat" in the Media tab). The composer may
// not be on screen yet, so they wait here until it takes them.

export interface AttachRequest {
  name: string
  path: string
}

const waiting: AttachRequest[] = []
const listeners = new Set<() => void>()

export function attachToComposer(file: AttachRequest): void {
  waiting.push(file)
  for (const l of listeners) l()
}

/** Calls `take` with waiting files now and whenever more arrive; returns the unsubscribe. */
export function onAttach(take: (files: AttachRequest[]) => void): () => void {
  const drain = () => waiting.length && take(waiting.splice(0))
  listeners.add(drain)
  drain()
  return () => void listeners.delete(drain)
}
