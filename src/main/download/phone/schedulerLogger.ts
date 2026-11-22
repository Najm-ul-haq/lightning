import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'

export type PhoneScheduleEventType =
  | 'job_assigned'
  | 'block_completed'
  | 'block_timeout'
  | 'phone_disconnected'
  | 'requeue_block'
  | 'ineligible'
  | 'limit_reached'
  | 'split'

export interface PhoneScheduleLogEntry {
  id: string
  type: PhoneScheduleEventType
  timestamp: number
  deviceId: string
  blockIndex?: number
  rangeStart?: number
  rangeEnd?: number | null
  bytesReceived?: number
  durationMs?: number
  speedBytesPerSec?: number
  reason?: string
  details?: Record<string, unknown>
}

/**
 * Structured logger recording every phone-related scheduling decision and event
 * in a format that the dashboard and status displays can consume.
 */
export class PhoneSchedulerLogger extends EventEmitter {
  private entries: PhoneScheduleLogEntry[] = []

  log(
    type: PhoneScheduleEventType,
    data: Omit<PhoneScheduleLogEntry, 'id' | 'type' | 'timestamp'>
  ): PhoneScheduleLogEntry {
    const entry: PhoneScheduleLogEntry = {
      id: randomUUID(),
      type,
      timestamp: Date.now(),
      ...data
    }
    this.entries.push(entry)
    this.emit('entry', entry)
    return entry
  }

  getEntries(): readonly PhoneScheduleLogEntry[] {
    return this.entries
  }

  entriesForDevice(deviceId: string): PhoneScheduleLogEntry[] {
    return this.entries.filter((e) => e.deviceId === deviceId)
  }

  entriesForBlock(blockIndex: number): PhoneScheduleLogEntry[] {
    return this.entries.filter((e) => e.blockIndex === blockIndex)
  }

  clear(): void {
    this.entries = []
  }
}
