import type { GlobalAgentExecution } from '../../types';

export type AgentVisualBucket =
  | 'running'
  | 'pending'
  | 'blocked'
  | 'error'
  | 'completed';

const BUCKET_PRIORITY: Record<AgentVisualBucket, number> = {
  running: 0,
  pending: 1,
  blocked: 2,
  error: 3,
  completed: 4,
};

export function classifyAgentVisualBucket(status: string | undefined): AgentVisualBucket {
  const s = String(status || '').trim().toLowerCase();
  if (
    s === 'working' ||
    s === 'repairing' ||
    s === 'verifying' ||
    s === 'connecting' ||
    s === 'running' ||
    s === 'streaming' ||
    s === 'retrying' ||
    s === 'recovering'
  ) {
    return 'running';
  }
  if (s === 'waiting' || s === 'available' || s === 'pending' || s === 'queued') {
    return 'pending';
  }
  if (s === 'blocked' || s === 'paused' || s === 'waiting_approval' || s === 'disconnected') {
    return 'blocked';
  }
  if (s === 'error' || s === 'failed' || s === 'timeout' || s === 'cancelled' || s === 'warning') {
    return 'error';
  }
  if (s === 'completed' || s === 'done') {
    return 'completed';
  }
  return 'pending';
}

export function sortAgentExecutionsByLiveStatus(
  items: GlobalAgentExecution[]
): GlobalAgentExecution[] {
  return items
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      bucket: classifyAgentVisualBucket(item.status),
    }))
    .sort((a, b) => {
      const pa = BUCKET_PRIORITY[a.bucket];
      const pb = BUCKET_PRIORITY[b.bucket];
      if (pa !== pb) return pa - pb;
      if (a.bucket === 'running') {
        const progDiff = (b.item.progress || 0) - (a.item.progress || 0);
        if (progDiff !== 0) return progDiff;
      }
      const waveA = a.item.waveIndex ?? a.item.round ?? 0;
      const waveB = b.item.waveIndex ?? b.item.round ?? 0;
      if (waveA !== waveB) return waveA - waveB;
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.item);
}
