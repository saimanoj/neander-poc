import { openDB, type IDBPDatabase } from 'idb'
import type { Row } from './store.js'

/**
 * Local-first persistence.
 *
 * Design §Communication layer: "Each client writes to a local store first, then
 * reconciles against the server. The server is the ordering authority; on
 * conflict the server's sequence wins."
 *
 * Two stores, because they have different lifetimes:
 *  - `rows`    acked messages, keyed by [convId, seq]. Server-ordered truth.
 *  - `pending` optimistic inserts, keyed by localId. Cleared once acked, and
 *              surfaced as `failed` if the server never echoes them.
 *
 * Note what this does NOT do: instant local echo comes from React state, not
 * from here. IndexedDB is what makes the transcript survive a refresh and what
 * makes the reconciliation path in ConvStore a real code path rather than an
 * assertion.
 */

const DB_NAME = 'neander'
const DB_VERSION = 2

let dbp: Promise<IDBPDatabase> | null = null

function db(): Promise<IDBPDatabase> {
  if (!dbp) {
    dbp = openDB(DB_NAME, DB_VERSION, {
      upgrade(d) {
        if (!d.objectStoreNames.contains('rows')) {
          d.createObjectStore('rows')           // key: `${convId}:${seq}`
        }
        if (!d.objectStoreNames.contains('pending')) {
          d.createObjectStore('pending')        // key: `${convId}:${localId}`
        }
        if (!d.objectStoreNames.contains('meta')) {
          d.createObjectStore('meta')           // key: `${convId}:headSeq`
        }
      },
    })
  }
  return dbp
}

const rowKey = (convId: string, seq: number) => `${convId}:${String(seq).padStart(10, '0')}`
const pendKey = (convId: string, localId: string) => `${convId}:${localId}`

export class Persist {
  constructor(private readonly convId: string) {}

  /** Optimistic insert, written before the message leaves the client. */
  async putPending(row: Row): Promise<void> {
    if (!row.localId) return
    const d = await db()
    await d.put('pending', row, pendKey(this.convId, row.localId))
  }

  /**
   * An acked row. Writing at the server's seq is what makes "server wins" a
   * real property: a second write at the same key overwrites the first.
   */
  async putRow(row: Row): Promise<void> {
    const d = await db()
    const tx = d.transaction(['rows', 'pending'], 'readwrite')
    await tx.objectStore('rows').put(row, rowKey(this.convId, row.seq))
    if (row.localId) {
      await tx.objectStore('pending').delete(pendKey(this.convId, row.localId))
    }
    await tx.done
  }

  /**
   * Highest seq this client has seen, persisted separately from rows.
   *
   * It cannot be derived from row keys: an agent message is stored under the
   * seq of its FIRST delta, so a 40-chunk reply leaves headSeq 39 short and the
   * client re-requests messages it already has on every reconnect.
   */
  async putHead(seq: number): Promise<void> {
    const d = await db()
    await d.put('meta', seq, `${this.convId}:headSeq`)
  }

  async getHead(): Promise<number> {
    const d = await db()
    return (await d.get('meta', `${this.convId}:headSeq`)) ?? 0
  }

  /** Everything this client has locally, in server order. */
  async load(): Promise<{ rows: Row[]; pending: Row[] }> {
    const d = await db()
    const lo = `${this.convId}:`
    const hi = `${this.convId}:￿`
    const range = IDBKeyRange.bound(lo, hi)
    const [rows, pending] = await Promise.all([
      d.getAll('rows', range),
      d.getAll('pending', range),
    ])
    return { rows: rows as Row[], pending: pending as Row[] }
  }

  async dropPending(localId: string): Promise<void> {
    const d = await db()
    await d.delete('pending', pendKey(this.convId, localId))
  }

  /** Test/debug helper — clears this conversation only. */
  async clear(): Promise<void> {
    const d = await db()
    const range = IDBKeyRange.bound(`${this.convId}:`, `${this.convId}:￿`)
    const tx = d.transaction(['rows', 'pending', 'meta'], 'readwrite')
    await tx.objectStore('rows').delete(range)
    await tx.objectStore('pending').delete(range)
    await tx.objectStore('meta').delete(range)
    await tx.done
  }
}
